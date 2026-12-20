import { currentCompletionOwnerId } from "../../shared/completion-owner.ts";
import type { AsyncJobState, AsyncStatus, SubagentState } from "../../shared/types.ts";
import { inheritedSessionIds, sessionReplacedAt } from "../../shared/session-succession.ts";

/** A checkout coordinator owns the batch but is not itself a pane. */
export function isTabWorkflow(run: AsyncStatus): boolean {
	return run.mode === "workflow" && (!!run.herdrParentSessionId || !!run.steps?.some(step => step.herdrLaunchRunId));
}

export function isTabJob(job: AsyncJobState | undefined): boolean {
	return !!(job?.herdrTab || job?.herdrWorkflow);
}

/** Ordinary jobs can transfer. A Tab stays with its exact session; a restoring manager also supplies the Pi UUID. */
export function matchesTabParent(run: AsyncStatus, runId: string, session: string | null | undefined, uuid?: string | null): boolean {
	if (!run.herdrTab && !isTabWorkflow(run)) return !run.herdrParentSessionId && !run.herdrBridgeRunId;
	return run.runId === runId && !!session && run.sessionId === session
		&& (uuid === undefined || (!!uuid && uuid === run.herdrParentSessionId));
}

export type TabController = Pick<SubagentState, "currentSessionId" | "supervisorOwnerSessionId" | "completionOwnerId">;

/** Extra gate for Windows Tab inputs. Reopening a session can recover results, not the launching process's control. */
export function tabControlDenied(status: AsyncStatus | null | undefined, runId: string, controller?: TabController): boolean {
	if (!status || (!status.herdrTab && !status.herdrParentSessionId && !status.herdrBridgeRunId && !isTabWorkflow(status))) return false;
	return !controller || !matchesTabParent(status, runId, controller.currentSessionId, controller.supervisorOwnerSessionId ?? null)
		|| !status.completionOwnerId || status.completionOwnerId !== controller.completionOwnerId
		|| status.completionOwnerId !== currentCompletionOwnerId();
}

/** The sessions whose runs sessionId owns: itself and the sessions this process replaced on the way to it. */
export function ownerSessionIds(sessionId: string): ReadonlySet<string | undefined> {
	return new Set<string | undefined>([sessionId, ...inheritedSessionIds(sessionId)]);
}

export function ownsRun(currentSessionId: string | null | undefined, runSessionId: string | undefined): boolean {
	return currentSessionId ? ownerSessionIds(currentSessionId).has(runSessionId) : false;
}

/**
 * Like ownsRun, but a replaced session's run started after this process replaced it is not inherited:
 * another Pi process has that session open again and launched it. A run launched in this process
 * was launched before the switch, even when its runner recorded a later start.
 */
export function ownsRunStartedBeforeReplacement(
	currentSessionId: string | null | undefined,
	run: { sessionId?: string; startedAt?: number; completionOwnerId?: string } | null | undefined,
): boolean {
	if (!run || !ownsRun(currentSessionId, run.sessionId)) return false;
	if (run.sessionId === currentSessionId || run.completionOwnerId === currentCompletionOwnerId()) return true;
	const replacedAt = run.sessionId === undefined ? undefined : sessionReplacedAt(run.sessionId);
	return typeof run.startedAt !== "number" || replacedAt === undefined || run.startedAt <= replacedAt;
}
