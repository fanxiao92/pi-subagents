import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tryLease } from "../../shared/file-lease.ts";
import { getAgentDir, readStatus } from "../../shared/utils.ts";
import { DEFAULT_MAX_CHILDREN_PER_NODE } from "../shared/async-status-projection.ts";
import { recordedPlacedRunPanes } from "../shared/placed-run-panes.ts";
import { herdrPiRunDir, publicHerdrTab } from "../shared/herdr-pi-protocol.ts";
import { readWindowsRecord } from "../shared/windows-herdr.ts";
import { isTabWorkflow, matchesTabParent, ownsRun } from "../shared/run-ownership.ts";
import { inheritedSessionIds } from "../../shared/session-succession.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import type { AsyncJobState, AsyncStatus, HerdrRequestReceipt, SubagentState } from "../../shared/types.ts";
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
	deliveryOwnerId(sessionId: string | undefined, completionOwnerId: string | null | undefined, ownerProcess: unknown, parentWorkflowRunId: unknown): string | null | undefined;
	claimedSessionIds(): readonly string[];
}

/** A session file can be inherited. A Windows Tab receipt also requires the original Pi UUID. */
export function matchesTabReceipt(result: CompletionNotification, parentId: string | null | undefined): boolean {
	if (result.mode === "workflow" && result.results?.some(child => child?.nativeMachine?.receipt)) {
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
	const receipt = result.results?.length === 1 ? result.results[0]?.nativeMachine?.receipt : undefined;
	if (!receipt) return !result.results?.some(child => child?.nativeMachine?.receipt);
	return !!parentId && receipt.parentSessionId === parentId
		&& !!receipt.runId && receipt.runId === (result.id ?? result.runId) && (result.runId == null || receipt.runId === result.runId)
		&& !!receipt.nativeSessionId && receipt.nativeSessionId !== parentId && !!receipt.requestId
		&& (!result.success || (receipt.state === "settled" && receipt.acceptanceObserved === true));
}

/** Join a persisted result to the runner's own private launch and latest request, never to a live Pane. */
export function checkTabDelivery(result: CompletionNotification, fileRunId: string, state: SubagentState, asyncDirRoot?: string): "ordinary" | "verified" | "unknown" {
	const receipt = result.results?.find(child => child?.nativeMachine?.receipt)?.nativeMachine?.receipt;
	const tracked = state.asyncJobs.get(fileRunId);
	if (!asyncDirRoot) return receipt ? "verified" : "ordinary";
	try {
		// A cold start has no in-memory job and a partial payload may omit both its path and receipt.
		const status = readStatus(path.join(asyncDirRoot, fileRunId));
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
			const record = verifiedForegroundLaunch(receipt, session);
			if (!record || record.launch.launcherId !== status.completionOwnerId
				|| !isDeepStrictEqual(record.launch.launcherProcess, status.completionOwnerProcess)) return false;
			if (observations && record.tab) job = completedTab(root, status, record.launch, receipt, record.tab);
		} else {
			const stored = readStatus(path.join(root, child.runId));
			if (step.async !== true || !stored?.herdrTab || stored.parentWorkflowRunId !== status.runId || stored.workflowKey !== child.workflowKey
				|| stored.sessionId !== session || stored.completionOwnerId !== status.completionOwnerId
				|| !isDeepStrictEqual(stored.completionOwnerProcess, status.completionOwnerProcess)) return false;
			const launch = recordedLaunch(stored, receipt);
			if (!launch) return false;
			if (observations && stored.mode === "single") job = completedTab(root, stored, launch, receipt);
		}
		if (job && (step.status === "completed" || step.status === "complete")) {
			observations?.push({ ...job, parentWorkflowRunId: status.runId, workflowKey: step.workflowKey });
		}
		return true;
	});
}

function recordedLaunch(status: AsyncStatus, receipt: HerdrRequestReceipt) {
	if (!status.herdrBridgeRunId || status.runId !== receipt.runId || status.herdrParentSessionId !== receipt.parentSessionId) return;
	return verifiedLaunch(status.herdrBridgeRunId, receipt);
}

function verifiedLaunch(bridgeId: string, receipt: HerdrRequestReceipt) {
	const dir = herdrPiRunDir(getAgentDir(), bridgeId);
	const launch = readWindowsRecord(dir, "launch.json"), manifest = readWindowsRecord(dir, "manifest.json");
	return launch.runId === bridgeId && manifest.runId === launch.runId
		&& launch.sourceRunId === receipt.runId && launch.parentSessionId === receipt.parentSessionId
		&& manifest.nativeSessionId === receipt.nativeSessionId && isDeepStrictEqual(readWindowsRecord(dir, "receipt.json"), receipt) ? launch : undefined;
}

/** Foreground writers retain their original journal, not an async status.json. */
function verifiedForegroundLaunch(receipt: HerdrRequestReceipt, session: string) {
	const records = recordedPlacedRunPanes({ sourceRunId: receipt.runId });
	const record = records.length === 1 ? records[0] : undefined;
	if (!record || record.machine.provider !== "herdr" || !("windowsParent" in record.machine)) return;
	const parent = record.machine.windowsParent;
	if (!parent || parent.sessionId !== receipt.parentSessionId || (parent.sessionFile ?? parent.sessionId) !== session
		|| record.identity.parentSessionId !== parent.sessionId || record.identity.nativeSessionId !== receipt.nativeSessionId) return;
	const launch = verifiedLaunch(record.identity.runId, receipt);
	if (!launch) return;
	const tab = record.state === "ready" ? publicHerdrTab({ ...record.identity, state: "attached" }) : undefined;
	return { launch, dir: herdrPiRunDir(getAgentDir(), record.identity.runId), tab };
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
			const release = tryLease(path.join(dir, "notice.lock"));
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
		if (!receipt || receipt.runId !== run.runId || receipt.parentSessionId !== parentId) return;
		if (run.source === "foreground") {
			const record = verifiedForegroundLaunch(receipt, state.currentSessionId);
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
		deliveryOwnerId(sessionId, completionOwnerId, ownerProcess, parentWorkflowRunId) {
			const owner = currentOwner();
			// A workflow child is reported by its workflow, which has its own owner-exited notice.
			if (!owner || typeof completionOwnerId !== "string" || completionOwnerId === owner
				|| completionOwnerId === OWNING_SESSION_COMPLETION_OWNER || parentWorkflowRunId
				|| !ownsRun(state.currentSessionId, sessionId)) return completionOwnerId;
			if (!deadCompletionOwnerIds.has(completionOwnerId)) {
				if (!isRecordedPid(ownerProcess) || checkRecordedPidLiveness(ownerProcess) !== "dead") return completionOwnerId;
				deadCompletionOwnerIds.add(completionOwnerId);
			}
			return OWNING_SESSION_COMPLETION_OWNER;
		},
		claimedSessionIds() {
			if (!currentOwner() || !state.currentSessionId) return [];
			return inheritedSessionIds(state.currentSessionId);
		},
	};
}
