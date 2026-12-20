import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tryLease } from "../../shared/file-lease.ts";
import { getAgentDir, readStatus } from "../../shared/utils.ts";
import { DEFAULT_MAX_CHILDREN_PER_NODE } from "../shared/async-status-projection.ts";
import { recordedHerdrPane, recordedPlacedRunPanes } from "../shared/placed-run-panes.ts";
import { herdrPiRunDir, isHerdrManualRequestId, publicHerdrTab } from "../shared/herdr-pi-protocol.ts";
import { readWindowsRecord, windowsBridgePath } from "../shared/windows-herdr.ts";
import { isTabWorkflow, matchesTabParent, ownsRun } from "../shared/run-ownership.ts";
import { inheritedSessionIds } from "../../shared/session-succession.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import { DIRS, type AsyncJobState, type AsyncStatus, type HerdrRequestReceipt, type SubagentState } from "../../shared/types.ts";
import type { CompletionNotification, SubagentNotifyDetails } from "./notify.ts";
import { checkRecordedPidLiveness, isRecordedPid } from "./stale-run-reconciler.ts";

type ResultDeliveryState = Pick<SubagentState, "currentSessionId" | "completionOwnerId">;

export interface ResultDeliveryOwnership {
	owns(sessionId: string, completionOwnerId: unknown): boolean;
	/**
	 * The completion owner a result is delivered under: `owning-session` when its own owner is another Pi
	 * process that is confirmed dead and this session owns the run, so nothing else can ever deliver it;
	 * otherwise `completionOwnerId`.
	 */
	deliveryOwnerId(sessionId: string | undefined, completionOwnerId: string | null | undefined, ownerProcess: unknown, parentWorkflowRunId: unknown, runId?: string): string | null | undefined;
	claimedSessionIds(): readonly string[];
}

/** A session file can be inherited. A Windows Tab receipt also requires the original Pi UUID. */
export function matchesTabReceipt(result: CompletionNotification, parentId: string | null | undefined): boolean {
	const handback = isHerdrManualRequestId(result.id) || isHerdrManualRequestId(result.runId);
	if (!handback && result.mode === "workflow" && result.results?.some(child => child?.nativeMachine?.receipt)) {
		// The coordinator is not a Tab. Its children are addressed by key and run, never by array order.
		const ids = new Set<string>(), sessions = new Set<string>(), keys = new Set<string>();
		return result.results.every(child => {
			const receipt = child?.nativeMachine?.receipt;
			if (!receipt) return true;
			if (!child.workflowKey || keys.has(child.workflowKey) || !child.runId || child.runId === result.runId
				|| ids.has(child.runId) || sessions.has(receipt.nativeSessionId)) return false;
			keys.add(child.workflowKey);
			ids.add(child.runId);
			sessions.add(receipt.nativeSessionId);
			return matchesTabReceipt({ runId: child.runId, success: result.success || child.success, results: [child] }, parentId);
		});
	}
	const child = result.results?.length === 1 ? result.results[0] : undefined;
	const machine = child?.nativeMachine, receipt = machine?.receipt;
	if (!receipt) return !handback && !result.results?.some(item => item?.nativeMachine?.receipt);
	if (!parentId || receipt.parentSessionId !== parentId || !receipt.runId || !receipt.requestId
		|| !receipt.nativeSessionId || receipt.nativeSessionId === parentId
		|| (result.success && (receipt.state !== "settled" || receipt.acceptanceObserved !== true))) return false;
	// A retained Pi publishes a separate indexed result per manual turn. Both delivery ids
	// identify that request; the child and its receipt still identify the original task.
	if (handback) return result.id === receipt.requestId && result.runId === receipt.requestId
		&& child?.runId === receipt.runId && receipt.runId !== receipt.requestId
		&& machine.provider === "herdr" && machine.machineId === "local" && result.source !== "foreground"
		&& result.mode === "single" && result.state === "complete" && result.success === true && child.success === true;
	// This also covers a manual turn settled by a still-attached runner, not a second wake.
	return receipt.runId === (result.id ?? result.runId) && (result.runId == null || receipt.runId === result.runId);
}

/** Join a persisted result to the runner's own private launch and latest request, never to a live Pane. */
export function checkTabDelivery(result: CompletionNotification, fileRunId: string, state: SubagentState, asyncDirRoot?: string): "ordinary" | "verified" | "unknown" {
	const receipt = result.results?.find(child => child?.nativeMachine?.receipt)?.nativeMachine?.receipt;
	const tracked = state.asyncJobs.get(fileRunId);
	if (!asyncDirRoot) return receipt ? "verified" : "ordinary";
	try {
		// A cold start has no in-memory job and a partial payload may omit both its path and receipt.
		const status = readStatus(path.join(asyncDirRoot, fileRunId));
		if (isHerdrManualRequestId(fileRunId) || isHerdrManualRequestId(result.id) || isHerdrManualRequestId(result.runId)) {
			if (status || tracked || !receipt || !isHerdrManualRequestId(fileRunId) || fileRunId !== result.id
				|| !state.currentSessionId || result.sessionId !== state.currentSessionId || !matchesTabReceipt(result, state.supervisorOwnerSessionId)) return "unknown";
			const handback = verifiedHandback(asyncDirRoot, receipt, state.currentSessionId);
			return handback && result.completionOwnerId === handback.owner && isDeepStrictEqual(result.completionOwnerProcess, handback.process)
				? "verified" : "unknown";
		}
		if (status && isTabWorkflow(status)) {
			if (tracked?.herdrTab || status.herdrTab || result.runId !== fileRunId || result.id !== fileRunId
				|| !matchesTabParent(status, fileRunId, state.currentSessionId, state.supervisorOwnerSessionId ?? null)
				|| result.sessionId !== status.sessionId || status.completionOwnerId !== result.completionOwnerId
				|| !isRecordedPid(status.completionOwnerProcess) || !isDeepStrictEqual(status.completionOwnerProcess, result.completionOwnerProcess)) return "unknown";
			return matchesWorkflowRequests(asyncDirRoot, status, result) ? "verified" : "unknown";
		}
		if (tracked?.herdrWorkflow) return "unknown";
		if (!status?.herdrTab && !status?.herdrParentSessionId && !status?.herdrBridgeRunId && !receipt && !tracked?.herdrTab) return "ordinary";
		if (!status?.herdrTab || status.runId !== fileRunId || (result.id ?? result.runId) !== fileRunId
			|| !status.herdrParentSessionId || status.herdrParentSessionId !== state.supervisorOwnerSessionId
			|| status.sessionId !== state.currentSessionId || result.sessionId !== status.sessionId
			|| status.completionOwnerId !== result.completionOwnerId || !isDeepStrictEqual(status.completionOwnerProcess, result.completionOwnerProcess)) return "unknown";
		// An unconfirmed launch can report failure, never success or a fabricated request.
		if (!receipt) return result.success === false && !status.herdrBridgeRunId ? "verified" : "unknown";
		return result.results?.length === 1 && recordedLaunch(status, receipt) ? "verified" : "unknown";
	} catch { return "unknown"; }
}

function matchesWorkflowRequests(root: string, status: AsyncStatus, result: CompletionNotification, observations?: AsyncJobState[]): boolean {
	const session = status.sessionId;
	if (result.mode !== "workflow" || !status.herdrParentSessionId || !session) return false;
	if (!result.results?.length) return result.success === false && !status.steps?.some(step => step.runId);
	// A reservation is not a dispatch. A successful batch must account for every reserved writer.
	if (result.success && status.steps?.some(step => step.herdrLaunchRunId && !result.results?.some(child =>
		child.workflowKey === step.workflowKey && child.runId === step.herdrLaunchRunId && child.nativeMachine?.receipt))) return false;
	return result.results.every(child => {
		const receipt = child.nativeMachine?.receipt;
		const step = status.steps?.find(candidate => candidate.workflowKey === child.workflowKey);
		if (!receipt) return result.success === false && child.success !== true && child.status !== "completed";
		if (!step || !child.runId || step.runId !== child.runId || step.herdrLaunchRunId !== child.runId
			|| status.herdrParentSessionId !== receipt.parentSessionId || !/^[a-zA-Z0-9_-]+$/u.test(child.runId)) return false;
		let job: AsyncJobState | undefined;
		if (step.async === false) {
			const record = verifiedJournalLaunch(receipt, session);
			if (!record || record.launch.launcherId !== status.completionOwnerId
				|| !isDeepStrictEqual(record.launch.launcherProcess, status.completionOwnerProcess)) return false;
			if (observations && record.tab) job = completedTab(root, status, record.launch, receipt, record.tab);
		} else {
			const stored = readStatus(path.join(root, child.runId));
			if (step.async !== true || !stored?.herdrTab || stored.parentWorkflowRunId !== status.runId || stored.workflowKey !== child.workflowKey
				|| stored.sessionId !== session || stored.completionOwnerId !== status.completionOwnerId
				|| !isDeepStrictEqual(stored.completionOwnerProcess, status.completionOwnerProcess)) return false;
			const launch = recordedLaunch(stored, receipt, status.runId);
			if (!launch) return false;
			if (observations && stored.mode === "single") job = completedTab(root, stored, launch, receipt);
		}
		if (job && (step.status === "completed" || step.status === "complete")) {
			observations?.push({ ...job, parentWorkflowRunId: status.runId, workflowKey: step.workflowKey });
		}
		return true;
	});
}

function recordedLaunch(status: AsyncStatus, receipt: HerdrRequestReceipt, coordinatorId?: string) {
	// An awaited writer settles its own request, not a second top-level delivery.
	if (isHerdrManualRequestId(receipt.requestId) && status.parentWorkflowRunId && status.parentWorkflowRunId !== coordinatorId) return;
	if (!status.herdrBridgeRunId || status.runId !== receipt.runId || status.herdrParentSessionId !== receipt.parentSessionId) return;
	return verifiedLaunch(status.herdrBridgeRunId, receipt);
}

function verifiedLaunch(bridgeId: string, receipt: HerdrRequestReceipt, deliveryId = receipt.runId) {
	const dir = herdrPiRunDir(getAgentDir(), bridgeId);
	const launch = readWindowsRecord(dir, "launch.json"), manifest = readWindowsRecord(dir, "manifest.json");
	// A manual success becomes deliverable only after explicit release. The file
	// may arrive first; leave it indexed until the matching private write is visible.
	if (isHerdrManualRequestId(receipt.requestId) && receipt.state === "settled") {
		const control = readWindowsRecord(dir, "control.json");
		if (control.ok !== true || control.state !== "automatic" || control.deliveryId !== deliveryId || control.runId !== receipt.runId
			|| control.requestId !== receipt.requestId || control.parentSessionId !== receipt.parentSessionId
			|| control.nativeSessionId !== receipt.nativeSessionId) return;
	}
	if (deliveryId !== receipt.runId && (!isRecordedPid(manifest) || manifest.socketPath !== windowsBridgePath(dir, bridgeId))) return;
	return launch.runId === bridgeId && manifest.runId === launch.runId
		&& launch.sourceRunId === receipt.runId && launch.parentSessionId === receipt.parentSessionId
		&& manifest.nativeSessionId === receipt.nativeSessionId && isDeepStrictEqual(readWindowsRecord(dir, "receipt.json"), receipt) ? launch : undefined;
}

/** Foreground writers only have a journal; a background status also pins the exact bridge. */
function verifiedJournalLaunch(receipt: HerdrRequestReceipt, session: string, bridgeId?: string, deliveryId = receipt.runId) {
	const records = bridgeId ? [recordedHerdrPane(bridgeId)] : recordedPlacedRunPanes({ sourceRunId: receipt.runId });
	const record = records.length === 1 ? records[0] : undefined;
	if (!record || record.sourceRunId !== receipt.runId || (bridgeId && record.identity.runId !== bridgeId)
		|| record.machine.provider !== "herdr" || !("windowsParent" in record.machine)) return;
	// A scan locates a foreground candidate but cannot substitute for its named, private journal.
	if (!bridgeId && isHerdrManualRequestId(receipt.requestId) && !isDeepStrictEqual(recordedHerdrPane(record.identity.runId), record)) return;
	const parent = record.machine.windowsParent;
	if (!parent || parent.sessionId !== receipt.parentSessionId || (parent.sessionFile ?? parent.sessionId) !== session
		|| record.identity.parentSessionId !== parent.sessionId || record.identity.nativeSessionId !== receipt.nativeSessionId) return;
	const launch = verifiedLaunch(record.identity.runId, receipt, deliveryId);
	if (!launch || (deliveryId !== receipt.runId && (record.machine.id !== "local" || "target" in record.machine
		|| !record.machine.socket || record.machine.socket !== launch.socket))) return;
	const tab = record.state === "ready" ? publicHerdrTab({ ...record.identity, state: "attached" }) : undefined;
	return { launch, dir: herdrPiRunDir(getAgentDir(), record.identity.runId), tab, parent, identity: record.identity };
}

/** Resolve a retained child's delivery through the original task, never the public result's path. */
function verifiedHandback(root: string, receipt: HerdrRequestReceipt, session: string) {
	if (!isHerdrManualRequestId(receipt.requestId) || receipt.state !== "settled" || receipt.acceptanceObserved !== true
		|| !/^[a-zA-Z0-9_-]+$/u.test(receipt.runId) || isHerdrManualRequestId(receipt.runId)) return;
	const status = readStatus(path.join(root, receipt.runId));
	if (status && (status.mode !== "single" || status.state !== "complete" || !status.herdrTab || !status.herdrBridgeRunId
		|| !matchesTabParent(status, receipt.runId, session, receipt.parentSessionId))) return;
	const record = verifiedJournalLaunch(receipt, session, status?.herdrBridgeRunId, receipt.requestId);
	if (!record) return;
	const { launch, dir, parent, identity } = record, delivery = parent.delivery;
	// Production async and results directories are siblings in one private scope.
	if (!delivery || delivery.resultsDir !== path.join(path.dirname(root), path.basename(DIRS.results))
		|| path.basename(root) !== path.basename(DIRS.async) || !delivery.completionOwnerId?.trim()
		|| delivery.completionOwnerId === OWNING_SESSION_COMPLETION_OWNER || !Number.isSafeInteger(delivery.observedAt) || delivery.observedAt < 1
		|| typeof launch.launcherId !== "string" || !launch.launcherId.trim() || !isDeepStrictEqual(launch.parent, parent) || launch.marker !== parent.marker || identity.runtimeDir !== dir
		|| identity.workspaceId !== launch.workspaceId || identity.tabId !== launch.tabId || identity.paneId !== launch.paneId
		|| identity.terminalId !== launch.terminalId || !isRecordedPid(launch.launcherProcess)) return;
	// A detached runner launches the bridge, but the original parent owns its result.
	const owner = status ? status.completionOwnerId : launch.launcherId;
	const ownerProcess = status ? status.completionOwnerProcess : launch.launcherProcess;
	if (owner !== delivery.completionOwnerId || !isRecordedPid(ownerProcess) || !isDeepStrictEqual(ownerProcess, { pid: delivery.pid })) return;
	const job = status && completedTab(root, status, launch, receipt);
	if (status && (status.pid !== launch.launcherProcess.pid || !job)) return;
	return { dir, owner: delivery.completionOwnerId, process: ownerProcess, job: record.tab && !status?.parentWorkflowRunId ? job : undefined };
}

export interface TabNoticeClaim {
	release: () => void;
	observations?: AsyncJobState[];
}

// The launch joins the public handle to the exact receipt. Never project a handle from the message.
function completedTab(root: string, status: AsyncStatus, launch: Record<string, unknown>, receipt: HerdrRequestReceipt, tab = publicHerdrTab(status.herdrTab)): AsyncJobState | undefined {
	if (status.state !== "complete" || !isRecordedPid(status.completionOwnerProcess)
		|| receipt.state !== "settled" || receipt.acceptanceObserved !== true
		|| tab?.state !== "attached" || tab.workspaceId !== launch.workspaceId || tab.tabId !== launch.tabId
		|| tab.paneId !== launch.paneId || tab.terminalId !== launch.terminalId) return;
	return { asyncId: receipt.runId, asyncDir: path.join(root, receipt.runId), sessionId: status.sessionId,
		mode: "single", status: "complete", updatedAt: status.lastUpdate, herdrTab: tab };
}

/** Multiple managers can have the same branch loaded. Serialize the wake, not ownership of the pane. */
export function claimTabNotice(root: string, state: ResultDeliveryState, run: Pick<SubagentNotifyDetails, "runId" | "workflowRunId" | "status" | "nativeMachine" | "childRuns" | "source">, parentId: string): TabNoticeClaim | undefined {
	if (!state.currentSessionId || !state.completionOwnerId || !run.runId || !/^[a-zA-Z0-9_-]+$/u.test(run.runId)) return;
	try {
		const claim = (dir: string, owner: unknown, launcher: unknown) => {
			if (typeof owner !== "string" || !owner || (owner !== state.completionOwnerId && (!isRecordedPid(launcher) || checkRecordedPidLiveness(launcher) !== "dead"))) return;
			// An earlier notice can remain leased for this entire parent session. Serialize
			// each retained request separately, not all future turns on the same bridge.
			const lock = isHerdrManualRequestId(run.runId) ? `notice-${run.runId}.lock` : "notice.lock";
			const release = tryLease(path.join(dir, lock));
			return release && { release };
		};
		if (run.workflowRunId) {
			// One coordinator wake, never one wake or partial claim per child.
			const dir = path.join(root, run.runId), status = readStatus(dir);
			const result = { mode: "workflow", runId: run.runId, results: run.childRuns, success: run.status === "completed" };
			if (status?.mode !== "workflow" || status.herdrTab || status.herdrParentSessionId !== parentId || run.workflowRunId !== run.runId
				|| !matchesTabParent(status, run.runId, state.currentSessionId, parentId) || !isRecordedPid(status.completionOwnerProcess)
				|| !matchesTabReceipt(result, parentId)) return;
			// Reuse the receipt checks, not a second directory scan. Keep a whole group or none.
			const steps = status.steps ?? [];
			const children: AsyncJobState[] | undefined = result.success && status.state === "complete" && steps.length > 0
				&& steps.length === result.results?.length && steps.length <= DEFAULT_MAX_CHILDREN_PER_NODE ? [] : undefined;
			if (!matchesWorkflowRequests(root, status, result, children)) return;
			const lease = claim(dir, status.completionOwnerId, status.completionOwnerProcess);
			if (!lease || !children || children.length !== steps.length) return lease;
			const tabs = children.flatMap(child => child.herdrTab?.state === "attached" ? [child.herdrTab] : []);
			if (new Set(tabs.map(tab => tab.workspaceId)).size !== 1
				|| (["tabId", "paneId", "terminalId"] as const).some(key => new Set(tabs.map(tab => tab[key])).size !== steps.length)) return lease;
			const coordinator: AsyncJobState = { asyncId: run.runId, asyncDir: dir, sessionId: status.sessionId,
				mode: "workflow", status: "complete", updatedAt: status.lastUpdate, herdrWorkflow: true,
				steps: steps.map(({ agent, workflowKey, runId }) => ({ agent, workflowKey, runId, status: "completed" })) };
			return { ...lease, observations: [coordinator, ...children] };
		}
		const receipt = run.nativeMachine?.receipt;
		if (!receipt || receipt.parentSessionId !== parentId) return;
		if (isHerdrManualRequestId(run.runId)) {
			if (receipt.requestId !== run.runId || run.status !== "completed" || run.source === "foreground" || readStatus(path.join(root, run.runId))
				|| run.nativeMachine?.provider !== "herdr" || run.nativeMachine.machineId !== "local"
				|| run.childRuns?.length !== 1 || run.childRuns[0]?.runId !== receipt.runId) return;
			const handback = verifiedHandback(root, receipt, state.currentSessionId);
			if (!handback) return;
			const lease = claim(handback.dir, handback.owner, handback.process);
			return lease && handback.job ? { ...lease, observations: [handback.job] } : lease;
		}
		if (receipt.runId !== run.runId) return;
		if (run.source === "foreground") {
			const record = verifiedJournalLaunch(receipt, state.currentSessionId);
			return record && claim(record.dir, record.launch.launcherId, record.launch.launcherProcess);
		}
		const status = readStatus(path.join(root, receipt.runId));
		if (!status?.herdrTab || !status.herdrBridgeRunId || status.sessionId !== state.currentSessionId) return;
		const launch = recordedLaunch(status, receipt);
		if (!launch) return;
		const lease = claim(herdrPiRunDir(getAgentDir(), status.herdrBridgeRunId), status.completionOwnerId, status.completionOwnerProcess);
		if (!lease) return;
		const job = run.status === "completed" && status.mode === "single" && !status.parentWorkflowRunId && completedTab(root, status, launch, receipt);
		return job ? { ...lease, observations: [job] } : lease;
	} catch { return; }
}

// A dead process cannot come back, so only that verdict is kept.
const deadCompletionOwnerIds = new Set<string>();

export function createResultDeliveryOwnership(state: ResultDeliveryState): ResultDeliveryOwnership {
	const currentOwner = (): string | undefined => typeof state.completionOwnerId === "string" && state.completionOwnerId
		? state.completionOwnerId
		: undefined;

	return {
		owns(sessionId, completionOwnerId) {
			const owner = currentOwner();
			if (!owner || (completionOwnerId !== owner && completionOwnerId !== OWNING_SESSION_COMPLETION_OWNER)) return false;
			return ownsRun(state.currentSessionId, sessionId);
		},
		deliveryOwnerId(sessionId, completionOwnerId, ownerProcess, parentWorkflowRunId, runId) {
			const owner = currentOwner();
			const handback = isHerdrManualRequestId(runId);
			// A retained Tab addresses the exact original session. The owning-session sentinel
			// is a watcher verdict, never a manager id supplied by a handback file.
			if (handback && (sessionId !== state.currentSessionId || typeof completionOwnerId !== "string"
				|| !completionOwnerId.trim() || completionOwnerId === OWNING_SESSION_COMPLETION_OWNER)) return undefined;
			// A workflow child is reported by its workflow, which has its own owner-exited notice.
			if (!owner || typeof completionOwnerId !== "string" || completionOwnerId === owner
				|| completionOwnerId === OWNING_SESSION_COMPLETION_OWNER || parentWorkflowRunId
				|| !ownsRun(state.currentSessionId, sessionId)) return completionOwnerId;
			// A retained Tab publishes independent requests. Never borrow an exit verdict from
			// another result, or seed the ordinary job cache from a manual delivery.
			if (handback || !deadCompletionOwnerIds.has(completionOwnerId)) {
				if (!isRecordedPid(ownerProcess) || checkRecordedPidLiveness(ownerProcess) !== "dead") return completionOwnerId;
				if (!handback) deadCompletionOwnerIds.add(completionOwnerId);
			}
			return OWNING_SESSION_COMPLETION_OWNER;
		},
		claimedSessionIds() {
			if (!currentOwner() || !state.currentSessionId) return [];
			return inheritedSessionIds(state.currentSessionId);
		},
	};
}
