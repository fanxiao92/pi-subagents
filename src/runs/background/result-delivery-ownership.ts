import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tryLease } from "../../shared/file-lease.ts";
import { getAgentDir, readStatus } from "../../shared/utils.ts";
import { recordedPlacedRunPanes } from "../shared/placed-run-panes.ts";
import { herdrPiRunDir } from "../shared/herdr-pi-protocol.ts";
import { readWindowsRecord } from "../shared/windows-herdr.ts";
import { ownsRun } from "../shared/run-ownership.ts";
import { inheritedSessionIds } from "../../shared/session-succession.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import type { AsyncStatus, HerdrRequestReceipt, SubagentState } from "../../shared/types.ts";
import type { CompletionNotification } from "./notify.ts";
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
	const receipt = result.results?.length === 1 ? result.results[0]?.nativeMachine?.receipt : undefined;
	if (!receipt) return !result.results?.some(child => child?.nativeMachine?.receipt);
	return !!parentId && receipt.parentSessionId === parentId
		&& !!receipt.runId && receipt.runId === (result.id ?? result.runId) && (result.runId == null || receipt.runId === result.runId)
		&& !!receipt.nativeSessionId && receipt.nativeSessionId !== parentId && !!receipt.requestId
		&& (!result.success || (receipt.state === "settled" && receipt.acceptanceObserved === true));
}

/** Join a persisted result to the runner's own private launch and latest request, never to a live Pane. */
export function checkTabDelivery(result: CompletionNotification, fileRunId: string, state: SubagentState, asyncDirRoot?: string): "ordinary" | "verified" | "unknown" {
	const receipt = result.results?.[0]?.nativeMachine?.receipt;
	const tracked = state.asyncJobs.get(fileRunId)?.herdrTab;
	if (!asyncDirRoot) return receipt ? "verified" : "ordinary";
	try {
		// A cold start has no in-memory job and a partial payload may omit both its path and receipt.
		const status = readStatus(path.join(asyncDirRoot, fileRunId));
		if (!status?.herdrTab && !status?.herdrParentSessionId && !status?.herdrBridgeRunId && !receipt && !tracked) return "ordinary";
		if (!status?.herdrTab || status.runId !== fileRunId || (result.id ?? result.runId) !== fileRunId
			|| !status.herdrParentSessionId || status.herdrParentSessionId !== state.supervisorOwnerSessionId
			|| status.sessionId !== state.currentSessionId || result.sessionId !== status.sessionId
			|| status.completionOwnerId !== result.completionOwnerId || !isDeepStrictEqual(status.completionOwnerProcess, result.completionOwnerProcess)) return "unknown";
		// An unconfirmed launch can report failure, never success or a fabricated request.
		if (!receipt) return result.success === false && !status.herdrBridgeRunId ? "verified" : "unknown";
		return result.results?.length === 1 && matchesRecordedRequest(status, receipt) ? "verified" : "unknown";
	} catch { return "unknown"; }
}

function matchesRecordedRequest(status: AsyncStatus, receipt: HerdrRequestReceipt): boolean {
	if (!status.herdrBridgeRunId || status.runId !== receipt.runId || status.herdrParentSessionId !== receipt.parentSessionId) return false;
	return !!verifiedLaunch(status.herdrBridgeRunId, receipt);
}

function verifiedLaunch(bridgeId: string, receipt: HerdrRequestReceipt) {
	const dir = herdrPiRunDir(getAgentDir(), bridgeId);
	const launch = readWindowsRecord(dir, "launch.json"), manifest = readWindowsRecord(dir, "manifest.json");
	return launch.runId === bridgeId && manifest.runId === launch.runId
		&& launch.sourceRunId === receipt.runId && launch.parentSessionId === receipt.parentSessionId
		&& manifest.nativeSessionId === receipt.nativeSessionId && isDeepStrictEqual(readWindowsRecord(dir, "receipt.json"), receipt) ? launch : undefined;
}

/** Multiple managers can have the same branch loaded. Serialize the wake, not ownership of the pane. */
export function claimTabNotice(root: string, state: ResultDeliveryState, receipt: HerdrRequestReceipt, foreground: boolean): (() => void) | undefined {
	if (!state.currentSessionId || !state.completionOwnerId || !/^[a-zA-Z0-9_-]+$/u.test(receipt.runId)) return;
	try {
		const claim = (bridgeId: string, owner: unknown, launcher: unknown) => {
			if (typeof owner !== "string" || !owner || (owner !== state.completionOwnerId && (!isRecordedPid(launcher) || checkRecordedPidLiveness(launcher) !== "dead"))) return;
			return tryLease(path.join(herdrPiRunDir(getAgentDir(), bridgeId), "notice.lock"));
		};
		if (foreground) {
			// A detached foreground question retains its original journal, not an async status.json.
			const records = recordedPlacedRunPanes({ sourceRunId: receipt.runId });
			const record = records.length === 1 ? records[0] : undefined;
			if (!record || record.machine.provider !== "herdr" || !("windowsParent" in record.machine)) return;
			const parent = record.machine.windowsParent;
			if (!parent || parent.sessionId !== receipt.parentSessionId || (parent.sessionFile ?? parent.sessionId) !== state.currentSessionId
				|| record.identity.parentSessionId !== parent.sessionId || record.identity.nativeSessionId !== receipt.nativeSessionId) return;
			const launch = verifiedLaunch(record.identity.runId, receipt);
			return claim(record.identity.runId, launch?.launcherId, launch?.launcherProcess);
		}
		const status = readStatus(path.join(root, receipt.runId));
		if (!status?.herdrTab || !status.herdrBridgeRunId || status.sessionId !== state.currentSessionId || !matchesRecordedRequest(status, receipt)) return;
		return claim(status.herdrBridgeRunId, status.completionOwnerId, status.completionOwnerProcess);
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
