import {
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_ASYNC_STARTED_EVENT,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_FOREGROUND_COMPLETE_EVENT,
} from "../shared/types.ts";
import { previewDisplayText, sanitizeDisplayText } from "../shared/display-text.ts";

export const HERDR_FOREGROUND_CONTROL_CHANGED_EVENT = "pi-subagents:herdr:foreground-control-changed";
const DEFAULT_SOURCE = "pi-subagents:herdr";
const DEFAULT_TTL_MS = 120_000;
const DEFAULT_REFRESH_MS = 45_000;
const MAX_TASK_LABEL_CHARS = 80;
const MAX_WORKFLOW_LABEL_NODES = 128;
const MAX_WORKFLOW_LABEL_DEPTH = 8;

let metadataReportSeq = Date.now() * 1000;

function nextMetadataReportSeq(): number {
	metadataReportSeq = Math.max(metadataReportSeq + 1, Date.now() * 1000);
	return metadataReportSeq;
}

export interface HerdrStatusBridgeEvents {
	on(event: string, handler: (data: unknown) => void): (() => void) | void;
	emit(event: string, data: unknown): void;
}

export interface HerdrStatusRun {
	id: string;
	agent?: string;
	agents?: string[];
	/** A workflow owns busy state but is not itself a child agent. */
	coordinator?: true;
	/** Explicit launch/workflow label only; raw prompts never enter pane metadata. */
	taskLabel?: string;
	needsAttention?: boolean;
}

export interface HerdrStatusBridgeOptions {
	events: HerdrStatusBridgeEvents;
	env?: Record<string, string | undefined>;
	/** Current authoritative active-run projection, used before TTL refresh. */
	getRuns?: () => Iterable<HerdrStatusRun>;
	/** A completion observation must not settle a tracked Tab ahead of its runner. */
	canFinishRun?: (id: string) => boolean;
	/** A finished child can still owe the parent a notice, queued turn or decision. */
	hasPendingWork?: () => boolean;
	/** Native asks only. Live foreground children aren't represented in the async run map. */
	getPendingDecisions?: () => Iterable<{ runId: string; foreground?: boolean }>;
	/** Current project panes opened by this Pi session. Views are excluded. */
	getProjectPaneCount?: () => number;
	runHerdr: (args: readonly string[]) => void | Promise<void>;
	ttlMs?: number;
	refreshMs?: number;
	timers?: {
		setInterval: typeof setInterval;
		clearInterval: typeof clearInterval;
	};
}

export interface HerdrStatusBridge {
	/**
	 * Binds the pane owner. Only the root interactive session may publish pane
	 * metadata: headless parents (print/json), non-UI harnesses, and child
	 * runtimes must never fight the pane's lifecycle authority over display
	 * state. Also re-syncs runs that survived a reload/resume.
	 */
	sessionStarted(input: { hasUI: boolean; runs: Iterable<HerdrStatusRun> }): void;
	syncRuns(): void;
	agentStarted(): void;
	agentSettled(): void;
	flush(): Promise<void>;
	dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedTaskLabel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = sanitizeDisplayText(value).trim();
	if (!normalized) return undefined;
	return previewDisplayText(normalized, MAX_TASK_LABEL_CHARS);
}

function workflowTaskLabel(data: Record<string, unknown>): string | undefined {
	const explicit = boundedTaskLabel(data.taskLabel);
	if (explicit) return explicit;
	if (!isRecord(data.workflowGraph) || !Array.isArray(data.workflowGraph.nodes)) return undefined;
	const currentNodeId = typeof data.workflowGraph.currentNodeId === "string" ? data.workflowGraph.currentNodeId : undefined;
	const nodes: Record<string, unknown>[] = [];
	const collect = (values: unknown[], depth: number): void => {
		if (depth > MAX_WORKFLOW_LABEL_DEPTH || nodes.length >= MAX_WORKFLOW_LABEL_NODES) return;
		for (const value of values) {
			if (nodes.length >= MAX_WORKFLOW_LABEL_NODES) return;
			if (!isRecord(value)) continue;
			nodes.push(value);
			if (Array.isArray(value.children)) collect(value.children, depth + 1);
		}
	};
	collect(data.workflowGraph.nodes, 0);
	const current = currentNodeId ? nodes.find((node) => node.id === currentNodeId) : undefined;
	const active = current ?? nodes.find((node) => node.status === "running") ?? nodes.find((node) => node.status === "pending");
	return boundedTaskLabel(active?.label);
}

function startedRun(data: unknown): HerdrStatusRun | undefined {
	if (!isRecord(data) || typeof data.id !== "string" || !data.id) return undefined;
	const taskLabel = workflowTaskLabel(data);
	// The workflow coordinator itself is not a running leaf: it starts with its
	// own `agent: "workflow"` identity, but its actual leaves each publish their
	// own start event separately. Counting the coordinator here would double it.
	const isWorkflowCoordinator = data.mode === "workflow";
	return {
		id: data.id,
		...(isWorkflowCoordinator ? { coordinator: true as const } : {}),
		...(!isWorkflowCoordinator && typeof data.agent === "string" ? { agent: data.agent } : {}),
		...(isWorkflowCoordinator
			? { agents: [] }
			: Array.isArray(data.agents) && data.agents.every((agent) => typeof agent === "string") ? { agents: data.agents as string[] } : {}),
		...(taskLabel ? { taskLabel } : {}),
	};
}

function completedRunId(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	const id = typeof data.runId === "string" ? data.runId : data.id;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function attentionRunId(data: unknown): string | undefined {
	if (!isRecord(data) || data.source !== "async" || !isRecord(data.event)) return undefined;
	if (data.event.type !== "needs_attention" || typeof data.event.runId !== "string" || !data.event.runId) return undefined;
	return data.event.runId;
}

export function registerHerdrStatusBridge(options: HerdrStatusBridgeOptions): HerdrStatusBridge {
	const env = options.env ?? process.env;
	const paneId = env.HERDR_PANE_ID;
	const enabled = env.HERDR_ENV === "1" && typeof paneId === "string" && paneId.length > 0;
	const runHerdr = options.runHerdr;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
	const timers = options.timers ?? { setInterval, clearInterval };
	const runs = new Map<string, HerdrStatusRun>();
	// Child attention is for the parent. Only an unanswered decision at settlement
	// is waiting on the user, as in the Program Status projection.
	const attentionRuns = new Set<string>();
	const acknowledgedAttention = new Set<string>();
	const subscriptions: Array<() => void> = [];
	let rootSession = false;
	let published = false;
	let busyRaised = false;
	let blockedRaised = false;
	let busyLabel: string | undefined;
	let disposed = false;
	let pendingReport: readonly string[] | undefined;
	let draining = false;
	let drainPromise = Promise.resolve();
	let refreshTimer: ReturnType<typeof setInterval> | undefined;

	const activeAgentNames = (): string[] => [...new Set([...runs.values()].flatMap((run) => run.agents?.length ? run.agents : run.agent ? [run.agent] : []))];
	// Preserve the minimum count for ordinary runs with incomplete status;
	// only an empty workflow coordinator contributes zero child agents.
	const activeSubagentCount = (): number => [...runs.values()].reduce((total, run) =>
		total + (run.coordinator && !run.agents?.length ? 0 : Math.max(1, run.agents?.length ?? (run.agent ? 1 : 0))), 0);
	const activeTaskLabel = (): string | undefined => [...runs.values()].reverse().find((run) => run.taskLabel)?.taskLabel;

	const label = (includeAttention = false): string => {
		if (runs.size === 0) return "⏳ Parent follow-up pending";
		const agents = activeAgentNames();
		const activeCount = activeSubagentCount();
		const who = agents.length > 0
			? ` (${agents.slice(0, 3).join(", ")}${agents.length > 3 ? ", …" : ""})`
			: "";
		const panes = Math.max(0, options.getProjectPaneCount?.() ?? 0);
		const paneText = panes > 0 ? ` · ${panes} pane${panes === 1 ? "" : "s"}` : "";
		const task = activeTaskLabel();
		const taskText = task ? ` · ${task}` : "";
		const attention = includeAttention && attentionRuns.size > 0 ? " ⚠" : "";
		return `⏳ ${activeCount} subagent${activeCount === 1 ? "" : "s"}${who}${paneText}${taskText}${attention}`;
	};

	const titleSuffix = (): string | undefined => {
		if (runs.size === 0) return "⏳";
		return `⏳${activeSubagentCount()}${attentionRuns.size > 0 ? "⚠" : ""}`;
	};

	const enqueue = (args: readonly string[]): void => {
		pendingReport = args;
		if (draining) return;
		draining = true;
		drainPromise = (async () => {
			while (pendingReport) {
				const next = pendingReport;
				pendingReport = undefined;
				try {
					await runHerdr(next);
				} catch {
					// Herdr integration is best effort; a later state transition or TTL
					// refresh retries with the newest desired snapshot.
				}
			}
		})().finally(() => {
			draining = false;
		});
	};

	const publish = (): void => {
		if (!enabled || !rootSession || disposed || !paneId) return;
		if (!busyRaised && !published) return;
		const seq = String(nextMetadataReportSeq());
		if (!busyRaised) {
			published = false;
			enqueue([
				"pane", "report-metadata", paneId,
				"--source", DEFAULT_SOURCE,
				"--agent", "pi",
				"--applies-to-source", "herdr:pi",
				"--clear-state-labels",
				"--clear-token", "summary",
				"--clear-token", "title-suffix",
				"--seq", seq,
			]);
			return;
		}
		const text = label(true);
		const suffix = titleSuffix();
		published = true;
		enqueue([
			"pane", "report-metadata", paneId,
			"--source", DEFAULT_SOURCE,
			"--agent", "pi",
			"--applies-to-source", "herdr:pi",
			"--state-label", `idle=${text}`,
			"--state-label", `done=${text}`,
			"--state-label", `working=${text}`,
			"--token", `summary=${text}`,
			...(suffix ? ["--token", `title-suffix=${suffix}`] : []),
			"--ttl-ms", String(ttlMs),
			"--seq", seq,
		]);
	};

	const syncRefreshTimer = (): void => {
		if (busyRaised && refreshMs > 0 && !refreshTimer) {
			refreshTimer = timers.setInterval(() => refresh(), refreshMs);
			refreshTimer.unref?.();
		} else if ((!busyRaised || refreshMs <= 0) && refreshTimer) {
			timers.clearInterval(refreshTimer);
			refreshTimer = undefined;
		}
	};

	const hasDecision = () => {
		for (const request of options.getPendingDecisions?.() ?? []) if (request.foreground || runs.has(request.runId)) return true;
		return false;
	};
	const setBlocked = (active: boolean) => {
		if (active === blockedRaised) return;
		blockedRaised = active;
		options.events.emit("herdr:blocked", active ? { active, label: "Waiting for a reply" } : { active });
	};
	const syncBusy = (releasing = false): void => {
		if (!enabled || !rootSession || disposed) return;
		if (blockedRaised && (releasing || !hasDecision())) setBlocked(false);
		if (!releasing && (runs.size > 0 || options.hasPendingWork?.())) {
			const text = label();
			if (busyRaised && busyLabel === text) return;
			if (busyRaised) options.events.emit("herdr:busy", { active: false });
			busyRaised = true;
			busyLabel = text;
			options.events.emit("herdr:busy", { active: true, label: text });
			return;
		}
		if (busyRaised) {
			busyRaised = false;
			busyLabel = undefined;
			options.events.emit("herdr:busy", { active: false });
		}
	};

	const clearAttention = (): void => {
		attentionRuns.clear();
		publish();
	};

	const raiseAttention = (runId: string): void => {
		if (!rootSession || attentionRuns.has(runId)) return;
		acknowledgedAttention.delete(runId);
		attentionRuns.add(runId);
		publish();
	};

	const replaceRuns = (nextRuns: Iterable<HerdrStatusRun>): void => {
		const activeIds = new Set<string>();
		runs.clear();
		attentionRuns.clear();
		for (const run of nextRuns) {
			if (!run || typeof run.id !== "string" || !run.id) continue;
			activeIds.add(run.id);
			const taskLabel = boundedTaskLabel(run.taskLabel);
			const { taskLabel: _rawTaskLabel, ...sanitizedRun } = run;
			runs.set(run.id, { ...sanitizedRun, ...(taskLabel ? { taskLabel } : {}) });
			if (!run.needsAttention) {
				acknowledgedAttention.delete(run.id);
			} else if (!acknowledgedAttention.has(run.id)) {
				attentionRuns.add(run.id);
			}
		}
		for (const id of acknowledgedAttention) {
			if (!activeIds.has(id)) acknowledgedAttention.delete(id);
		}
		syncBusy();
		syncRefreshTimer();
		publish();
	};

	const refresh = (): void => {
		if (!options.getRuns) {
			publish();
			return;
		}
		try {
			replaceRuns(options.getRuns());
		} catch {
			// Keep the last known active projection and retry on the next refresh.
			publish();
		}
	};

	const subscribe = (event: string, handler: (data: unknown) => void): void => {
		const unsubscribe = options.events.on(event, handler);
		if (typeof unsubscribe === "function") subscriptions.push(unsubscribe);
	};

	if (enabled) {
		subscribe(HERDR_FOREGROUND_CONTROL_CHANGED_EVENT, () => {
			if (rootSession && options.getRuns) refresh();
		});
		subscribe(SUBAGENT_ASYNC_STARTED_EVENT, (data) => {
			if (!rootSession) return;
			const run = startedRun(data);
			if (!run) return;
			acknowledgedAttention.delete(run.id);
			runs.set(run.id, run);
			syncBusy();
			syncRefreshTimer();
			publish();
		});
		subscribe(SUBAGENT_ASYNC_COMPLETE_EVENT, (data) => {
			if (!rootSession) return;
			const id = completedRunId(data);
			if (!id || options.canFinishRun?.(id) === false || !runs.delete(id)) return;
			acknowledgedAttention.delete(id);
			attentionRuns.delete(id);
			syncBusy();
			syncRefreshTimer();
			publish();
		});
		subscribe(SUBAGENT_FOREGROUND_COMPLETE_EVENT, () => {
			// A held wake may never start a parent turn. Recheck all asks, not just the exiting child.
			if (blockedRaised && !hasDecision()) setBlocked(false);
		});
		subscribe(SUBAGENT_CONTROL_EVENT, (data) => {
			if (!rootSession) return;
			const runId = attentionRunId(data);
			if (!runId || !runs.has(runId)) return;
			raiseAttention(runId);
		});
	}

	return {
		agentStarted() {
			setBlocked(false);
			for (const id of attentionRuns) acknowledgedAttention.add(id);
			clearAttention();
		},
		agentSettled() {
			if (!enabled || !rootSession || disposed) return;
			setBlocked(hasDecision());
			if (!busyRaised || runs.size) return;
			syncBusy();
			syncRefreshTimer();
			if (!busyRaised) publish();
		},
		sessionStarted({ hasUI, runs: restoredRuns }) {
			if (!enabled || disposed || hasUI !== true) return;
			rootSession = true;
			replaceRuns(restoredRuns);
		},
		syncRuns() {
			if (!enabled || !rootSession || disposed) return;
			refresh();
		},
		async flush() {
			while (draining || pendingReport) await drainPromise;
		},
		dispose() {
			if (disposed) return;
			clearAttention();
			acknowledgedAttention.clear();
			runs.clear();
			syncBusy(true);
			syncRefreshTimer();
			publish();
			for (const unsubscribe of subscriptions) unsubscribe();
			disposed = true;
		},
	};
}
