import { isHerdrManualRequestId } from "../shared/herdr-pi-protocol.ts";
import { ownsRun } from "../shared/run-ownership.ts";
import { inheritedSessionIds } from "../../shared/session-succession.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import type { SubagentState } from "../../shared/types.ts";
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
	deliveryOwnerId(sessionId: string | undefined, completionOwnerId: string | null | undefined, ownerProcess: unknown, parentWorkflowRunId: unknown, runId?: string): string | null | undefined;
	claimedSessionIds(): readonly string[];
}

/** A session file can be inherited. A Windows Tab receipt also requires the original Pi UUID. */
export function matchesTabReceipt(result: CompletionNotification, parentId: string | null | undefined): boolean {
	const child = result.results?.length === 1 ? result.results[0] : undefined;
	const machine = child?.nativeMachine, receipt = machine?.receipt;
	const handback = isHerdrManualRequestId(result.id) || isHerdrManualRequestId(result.runId);
	if (!receipt) return !handback;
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
