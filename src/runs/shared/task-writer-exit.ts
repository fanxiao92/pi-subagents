import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stableJsonDigest } from "../../shared/launch-contract.ts";
import { getAgentDir } from "../../shared/utils.ts";
import { herdrPaneHost, parseHerdrSessionSnapshot } from "./herdr-pane-host.ts";
import { herdrPiRunDir } from "./herdr-pi-protocol.ts";
import { placedRunRecords } from "./placed-run-panes.ts";
import { acquireSessionLease, inspectSessionLease } from "./session-lease.ts";
import { readWindowsRecord, taskRecoveryDigest, windowsBridgePath, windowsHerdrMarker, windowsPiMatches } from "./windows-herdr.ts";
import { samePath } from "./worktree-cleanup-plan.ts";
import { isComparablePathInside } from "./worktree.ts";

interface TaskWriter {
	spec: string; task: string; runId: string; requestId: string; parentSessionId: string;
	worktree: string; branch: string; baseCommit: string; commit: string;
	writerId: string; checkoutId: string;
	currentParent: () => { id: string | undefined; file: string | null };
}

// Neither an absent grant nor a disconnected pipe is a process observation. A reused
// PID or a permission failure keeps the checkout, even if the original Tab is gone.
function exited(pid: number | undefined): boolean {
	if (!pid || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
	try { process.kill(pid, 0); return false; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

// Only fixed diagnostics may cross the tool boundary. OS and JSON errors can
// contain private run paths, transcript fragments or channel names.
class ExitBlocker extends Error {}

function nativeEvidence(task: TaskWriter) {
	try { return readEvidence(task); }
	catch (error) {
		if (error instanceof ExitBlocker) throw error;
		throw new ExitBlocker("Missing evidence or unreadable private recovery transcript; preserved.");
	}
}

function readEvidence(task: TaskWriter) {
	const records = placedRunRecords();
	const matches = records.filter(record => record.sourceRunId === task.runId);
	const record = matches[0];
	if (!record || matches.length !== 1 || process.platform !== "win32") throw new ExitBlocker("Missing evidence or ambiguous native task writer; preserved.");
	const { identity, machine, sessionFile, file } = record;
	const { runId, nativeSessionId, runtimeDir, writerPid, runnerPid } = identity;
	const current = task.currentParent();
	if (machine.provider !== "herdr" || "target" in machine || machine.id !== "local" || !machine.windowsParent
		|| machine.socket !== process.env.HERDR_SOCKET_PATH || machine.windowsParent.sessionId !== task.parentSessionId
		|| machine.windowsParent.sessionFile !== current.file || current.id !== task.parentSessionId || identity.parentSessionId !== current.id
		|| machine.windowsParent.workspaceId !== identity.workspaceId || machine.cwd !== identity.cwd || !isComparablePathInside(task.worktree, identity.cwd)
		|| machine.taskCheckout?.grant?.writerId !== task.writerId || machine.taskCheckout.grant.checkoutId !== task.checkoutId
		|| machine.taskCheckout.grant.spec !== task.spec || machine.taskCheckout.grant.task !== task.task
		|| machine.taskCheckout.branch !== task.branch || machine.taskCheckout.baseCommit !== task.baseCommit
		|| !sessionFile || sessionFile !== identity.sessionFile || !path.isAbsolute(sessionFile) || isComparablePathInside(task.worktree, sessionFile)
		|| !writerPid || runnerPid === undefined || !nativeSessionId || nativeSessionId === current.id || !identity.terminalId
		|| runtimeDir !== herdrPiRunDir(getAgentDir(), runId) || path.basename(file) !== `${runId}.json` || !fs.lstatSync(file).isFile()
		|| isComparablePathInside(task.worktree, file) || isComparablePathInside(task.worktree, runtimeDir)) {
		throw new ExitBlocker("Native task ownership or recovery location changed; preserved.");
	}
	if (records.some(other => other !== record && (other.identity.nativeSessionId === nativeSessionId
		|| (other.sessionFile && isComparablePathInside(sessionFile, other.sessionFile))
		|| (other.identity.cwd && path.isAbsolute(other.identity.cwd) && isComparablePathInside(task.worktree, other.identity.cwd))))) {
		throw new ExitBlocker("Another placed writer may own this checkout or session; preserved.");
	}
	const launch = readWindowsRecord(runtimeDir, "launch.json"), manifest = readWindowsRecord(runtimeDir, "manifest.json");
	const receipt = readWindowsRecord(runtimeDir, "receipt.json"), recovery = readWindowsRecord(runtimeDir, "task-recovery.json");
	const control = fs.lstatSync(path.join(runtimeDir, "control.json"), { throwIfNoEntry: false }) ? readWindowsRecord(runtimeDir, "control.json") : undefined;
	if (control ? control.ok !== true || control.state !== "automatic" || control.runId !== task.runId || control.requestId !== task.requestId
		|| control.parentSessionId !== current.id || control.nativeSessionId !== nativeSessionId : task.requestId.startsWith("manual_")) {
		throw new ExitBlocker("Manual control or handback changed; preserved.");
	}
	const git = { branch: task.branch, head: task.commit, dirty: false };
	if (launch.sourceRunId !== task.runId || launch.parentSessionId !== current.id || launch.socket !== machine.socket
		|| launch.marker !== machine.windowsParent.marker || launch.marker !== windowsHerdrMarker(machine.socket)
		|| !(["runId", "tabId", "paneId", "workspaceId", "terminalId"] as const).every(key => identity[key] && launch[key] === identity[key])
		|| manifest.runId !== runId || manifest.nativeSessionId !== nativeSessionId || manifest.pid !== writerPid
		|| manifest.socketPath !== windowsBridgePath(runtimeDir, runId) || receipt.runId !== task.runId || receipt.parentSessionId !== current.id
		|| receipt.nativeSessionId !== nativeSessionId || receipt.requestId !== task.requestId || receipt.state !== "settled" || receipt.acceptanceObserved !== true
		|| !isDeepStrictEqual(recovery, { version: 1, digest: taskRecoveryDigest(identity, machine, receipt, git, launch) })) {
		throw new ExitBlocker("Missing evidence or changed request, commit, session or recovery transcript; preserved.");
	}
	// Only the attached writer can seal a manual turn for this checkout. Its ACK
	// routes delivery through the original task, never a retained child's new inbox id.
	if (task.requestId.startsWith("manual_") && control?.deliveryId !== task.runId) {
		throw new ExitBlocker("Missing or changed task handback acknowledgement; preserved.");
	}
	return { machine, parent: machine.windowsParent, identity, sessionFile, writerPid, runnerPid, digest: stableJsonDigest({ record, launch, manifest, receipt, recovery, control }) };
}

/** No calls to close or steer. Check the original host and all its indexes, including moved terminals. */
export async function withExitedTask(task: TaskWriter, apply: (proof: {
	writerPid: number; nativeSessionId: string; checkHost: () => Promise<void>; recheck: () => void;
}) => Promise<string>) {
	const { machine, parent, identity, sessionFile, writerPid, runnerPid, digest } = nativeEvidence(task);
	const { nativeSessionId, tabId, terminalId, paneId } = identity;
	const writerActive = () => !exited(writerPid) || (runnerPid !== null && !exited(runnerPid));
	let lease: ReturnType<typeof acquireSessionLease>;
	try {
		if (inspectSessionLease(sessionFile).state !== "free") throw new Error();
		lease = acquireSessionLease({ sessionFile, runId: `release-${task.runId}`, sourceRunId: task.runId, parentSessionId: task.parentSessionId });
	} catch { throw new ExitBlocker("Session has an active or unknown writer; preserved."); }
	function recheck() {
		try {
			const current = inspectSessionLease(sessionFile);
			if (current.state === "owned" && current.owner.token === lease.owner.token && !writerActive() && nativeEvidence(task).digest === digest) return;
		} catch { /* Never forward private lease or run diagnostics. */ }
		throw new ExitBlocker("Writer, session lease or recovery evidence changed during release; preserved.");
	}
	const unknown = () => new ExitBlocker("Window exit unknown; the original parent and host cannot be verified.");
	try {
		const connection = await herdrPaneHost.connect(machine).catch(() => { throw unknown(); });
		async function checkHost() {
			let snapshot;
			try { snapshot = parseHerdrSessionSnapshot(await connection.client.call("session.snapshot")); }
			catch { throw unknown(); }
			if (snapshot.version !== "0.9.5" || snapshot.protocol !== 22 || !windowsPiMatches(snapshot, parent)) throw unknown();
			const windowActive = [snapshot.tabs, snapshot.panes, snapshot.agents].some(entries => !Array.isArray(entries) || entries.some(entry =>
				!entry?.tab_id || (entries !== snapshot.tabs && (!entry.pane_id || !entry.terminal_id))
				|| entry.tab_id === tabId || entry.terminal_id === terminalId || entry.pane_id === paneId
				|| entry.agent_session?.value === nativeSessionId
				|| (typeof entry.agent_session?.value === "string" && path.isAbsolute(entry.agent_session.value) && samePath(entry.agent_session.value, sessionFile))
				|| [entry.cwd, entry.foreground_cwd].some(cwd => typeof cwd === "string" && path.isAbsolute(cwd) && isComparablePathInside(task.worktree, cwd))));
			const reasons = [writerActive() && "writer active or unknown", windowActive && "window active or unknown"].filter(Boolean);
			if (reasons.length) throw new ExitBlocker(`${reasons.join("; ")}; checkout preserved.`);
		}
		try {
			await checkHost();
			return await apply({ writerPid, nativeSessionId, checkHost, recheck });
		} finally { await connection.close(); }
	} finally { lease.release(); }
}
