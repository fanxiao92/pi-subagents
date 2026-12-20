import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import packageJson from "../../../package.json" with { type: "json" };
import type { HerdrRemoteGitStatus, HerdrRequestReceipt, PlacementMachineReference } from "../../shared/types.ts";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { currentCompletionOwnerId } from "../../shared/completion-owner.ts";
import { currentRecordedPid } from "../background/boot-id.ts";
import type { ChildSession, ChildSessionEvent, ChildSessionFactory, ChildSessionLaunch } from "./child-session.ts";
import { SUBAGENT_RUNNER_PID_ENV, type ChildRuntimeConfig } from "./child-runtime-config.ts";
import { herdrPaneHost, HerdrPlacedRunOwner, retainedWindowsTab } from "./herdr-pane-host.ts";
import { encodeHerdrPiFrame, HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES, HERDR_PI_MODE_ENV, HERDR_PI_PROTOCOL, HERDR_PI_RUN_ENV, HERDR_PI_RUNTIME_DIR_ENV, HerdrPiFrameDecoder, isHerdrManualRequestId, publicHerdrTab, validateHerdrPiRunId, windowsSettlement, type HerdrPiFrame } from "./herdr-pi-protocol.ts";
import { discoverPlacedBridgeManifest, type PlacedBridgeManifest, type PlacedRunOwner } from "./placed-run-owner.ts";
import type { PlacementBridgeIdentity, PlacementPaneHost, PlacementReconnectCheck, PlacementRunState, PlacementSockets } from "./placement-host.ts";
import { RexPlacedRunOwner } from "./rex-pane-host.ts";
import { ensureSupervisorChannelDir, extendedSupervisorDeadline } from "../../intercom/native-supervisor-channel.ts";
import { editsLocalDisk } from "./rex-machine.ts";
import { readWindowsRecord, taskRecoveryDigest, windowsBridgeProof, windowsBridgeSecret } from "./windows-herdr.ts";
import { HerdrTransportError } from "./herdr-connection.ts";
import { PLACED_FORK_UNSUPPORTED, PLACED_RESTORE_UNSUPPORTED } from "./herdr-machine.ts";
import { assertPlacedChildThinkingApplied } from "../../shared/child-strict-thinking.ts";

export interface HerdrRunIdentity { writerPid?: number; runnerPid?: number | null; parentSessionId?: string; sessionFile?: string; runId: string; machineId: string; target: string; session: string | null; workspaceId: string; tabId: string; paneId: string; terminalId: string; agentName: string; nativeSessionId: string; cwd: string; runtimeDir: string }
export interface HerdrRunSnapshot { connection: "connected" | "unknown" | "closed"; state: PlacementRunState; identity?: HerdrRunIdentity; revision: number }

/** The pane half comes from the host; the bridge half (run, package, protocol, native session, evidence cursor) is host-neutral. */
export function reconcileHerdrReconnect(identity: HerdrRunIdentity, candidate: { bridge: PlacementBridgeIdentity }, lastEvidenceCursor: number, host: Pick<PlacementPaneHost, "reconcile"> = herdrPaneHost): PlacementReconnectCheck {
	return host.reconcile(identity, candidate, () => { const bridge = candidate.bridge; if (bridge.runId !== identity.runId || bridge.nativeSessionId !== identity.nativeSessionId || bridge.packageVersion !== packageJson.version || bridge.protocol !== HERDR_PI_PROTOCOL) return { ok: false, reason: "Bridge run, package, protocol, or native session identity changed." }; if (typeof bridge.evidenceCursor !== "number" || typeof bridge.evidenceFloor !== "number" || bridge.evidenceCursor < lastEvidenceCursor || bridge.evidenceFloor > lastEvidenceCursor + 1) return { ok: false, reason: "Bridge evidence has a gap after reconnect." }; return { ok: true, cursor: bridge.evidenceCursor }; });
}

export async function boundedHerdrReconnect(identity: HerdrRunIdentity, lastEvidenceCursor: number, attempt: (number: number) => Promise<{ bridge: PlacementBridgeIdentity }>, options: { attempts?: number; deadlineMs?: number; disposed?: () => boolean; host?: Pick<PlacementPaneHost, "reconcile"> } = {}) {
	const deadline = Date.now() + (options.deadlineMs ?? 15_000); let last = "Reconnect did not run.";
	for (let number = 1; number <= (options.attempts ?? 3) && Date.now() < deadline; number++) {
		if (options.disposed?.()) return { ok: false as const, reason: "Reconnect was disposed." };
		try { const result = reconcileHerdrReconnect(identity, await attempt(number), lastEvidenceCursor, options.host); if (result.ok) return result; last = result.reason; } catch (error) { last = error instanceof Error ? error.message : String(error); }
		await new Promise((resolve) => setTimeout(resolve, Math.min(number * 100, Math.max(0, deadline - Date.now()))));
	}
	return { ok: false as const, reason: last };
}

function safeRunId(value: string | undefined): string { const prefix = value?.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 48) ?? "run"; return validateHerdrPiRunId(`${prefix}_${randomBytes(8).toString("hex")}`); }

/** Pi's `--exclude-tools` matching: an entry with `*` is a wildcard pattern, any other entry an exact tool name. */
function excludedToolMatcher(entries: readonly string[]): (name: string) => boolean {
	const names = new Set(entries.filter((entry) => !entry.includes("*")));
	// Names are validated to letters, digits, `_`, `-` and `*`, so only `*` needs translating.
	const patterns = entries.filter((entry) => entry.includes("*")).map((entry) => new RegExp(`^${entry.replaceAll("*", ".*")}$`, "u"));
	return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

export function serializeHerdrPiLaunch(launch: ChildSessionLaunch): { args: string[]; resources: NonNullable<ChildSessionLaunch["remoteResources"]>; sessionFile?: string } {
	// Every child is handed a local session file path. A pane on this machine saves its transcript
	// there (`pi --session <file>`), so a resume or revival restores it in a new pane. A file that already
	// exists is reopened only when it is the child's own saved session (restoresOwnSession); otherwise it
	// is a fork's branched transcript, which a placed child does not support. A pane on another machine
	// cannot reach the file, so restoring there is refused.
	const sessionFile = launch.storage.kind === "file" && editsLocalDisk(launch.machine) ? launch.storage.sessionFile : undefined;
	if (launch.storage.kind === "file" && !(sessionFile && launch.restoresOwnSession) && fs.existsSync(launch.storage.sessionFile)) throw new Error(sessionFile ? PLACED_FORK_UNSUPPORTED : PLACED_RESTORE_UNSUPPORTED);
	if (launch.extensionPaths.length || launch.requiredExtensions?.length) throw new Error("Pane-native remote Pi cannot transfer local extension paths; install/configure pi-subagents on the remote machine.");
	if (launch.processEnv && Object.values(launch.processEnv).some((value) => value !== undefined && value !== "__none__")) throw new Error("Pane-native remote Pi cannot transfer local bindings, MCP selections, or process environment.");
	if (launch.runtime.fast) throw new Error("Pane-native remote Pi cannot forward fast mode; remove machine placement or set fast: false.");
	if (launch.runtime.nestedRoute || launch.runtime.fanoutChild || launch.runtime.depth > 1) throw new Error("Nested delegation from a pane-native remote Pi is not supported.");
	if (launch.runtime.permissions || launch.runtime.toolBudget || launch.runtime.requiredExtensions || launch.runtime.mcpDirectTools?.length || launch.runtime.structuredOutput) throw new Error("Pane-native remote Pi cannot yet represent permission rules, tool budgets, MCP direct tools, required-extension contracts, or outputSchema; remove machine placement.");
	// Exclusions go on the pane's argv as Pi's own `--exclude-tools`, so each name is bounded first.
	if (launch.excludeTools && (launch.excludeTools.length > 64 || launch.excludeTools.some((name) => !/^[A-Za-z0-9_*-]{1,128}$/u.test(name)))) throw new Error("Pane-native remote Pi requires bounded tool exclusion names: letters, digits, _, - and * patterns.");
	const resources = launch.remoteResources;
	if (!resources || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(resources.agent) || resources.skills?.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name)) || resources.toolCeiling?.some((name) => !/^[A-Za-z0-9_-]{1,64}$/u.test(name)) || (resources.reads !== undefined && resources.reads !== false && resources.reads.some((read) => typeof read !== "string" || Buffer.byteLength(read) > 4096))) throw new Error("Pane-native remote resources require bounded logical agent, skill, tool, and read names.");
	if (resources.acceptancePrompt !== undefined && Buffer.byteLength(resources.acceptancePrompt) > HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES) throw new Error(`A placed Pi child's acceptance instructions exceed ${HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES} bytes; shorten the acceptance criteria or remove machine placement.`);
	const args: string[] = [];
	if (launch.noSkills) args.push("--no-skills", "--no-prompt-templates");
	if (launch.noContextFiles) args.push("--no-context-files");
	if (launch.model) args.push("--model", launch.model);
	if (launch.excludeTools?.length) args.push("--exclude-tools", launch.excludeTools.join(","));
	if (sessionFile) args.push("--session", sessionFile);
	return { ...(sessionFile ? { sessionFile } : {}), args, resources: { agent: resources.agent, ...(resources.skills ? { skills: [...resources.skills] } : {}), ...(resources.toolCeiling ? { toolCeiling: [...resources.toolCeiling] } : {}), ...(resources.reads !== undefined ? { reads: resources.reads === false ? false : [...resources.reads] } : {}), ...(resources.acceptancePrompt ? { acceptancePrompt: resources.acceptancePrompt } : {}) } };
}

export class BridgeChannel {
	readonly socket: net.Socket; readonly decoder = new HerdrPiFrameDecoder(); readonly listeners = new Set<(frame: HerdrPiFrame) => void>(); readonly waiters = new Map<string, { resolve(frame: HerdrPiFrame): void; reject(error: Error): void }>(); readonly runId: string; readonly frames: HerdrPiFrame[] = [];
	readonly failure: Promise<never>; #rejectFailure!: (error: Error) => void; #failed = false; #adopted = false;
	#verifyPeer?: (frame: HerdrPiFrame) => void;
	constructor(socketPath: string, runId: string) { this.runId = runId; this.failure = new Promise<never>((_resolve, reject) => { this.#rejectFailure = reject; }); this.failure.catch(() => {}); this.socket = net.createConnection(socketPath); this.socket.on("data", (chunk: Buffer) => { try { for (const frame of this.decoder.push(chunk)) { if (frame.runId !== runId) throw new Error("Bridge run identity mismatch."); if (this.#verifyPeer) { this.#verifyPeer(frame); this.#verifyPeer = undefined; continue; } if (!this.#adopted) { this.frames.push(frame); if (this.frames.length > 1024) throw new Error("Bridge replay queue exceeded its bound."); } if (frame.type === "configure-failed" && typeof frame.requestId === "string" && this.waiters.has(`configured:${frame.requestId}`)) { this.fail(new Error(`Remote Pi could not configure the child: ${typeof frame.message === "string" ? frame.message : "no reason given"}`)); return; } const key = typeof frame.requestId === "string" ? `${frame.type}:${frame.requestId}` : ""; const waiter = this.waiters.get(key); if (waiter) { this.waiters.delete(key); waiter.resolve(frame); } for (const listener of this.listeners) listener(frame); } } catch (error) { this.fail(error as Error); } }); this.socket.on("error", (error) => this.fail(error)); this.socket.on("close", () => { if (!this.#failed) this.fail(new Error("Remote Pi bridge connection was lost; task state is unknown.")); }); }
	fail(error: Error) { if (this.#failed) return; this.#failed = true; this.#rejectFailure(error); for (const waiter of this.waiters.values()) waiter.reject(error); this.waiters.clear(); }
	get failed() { return this.#failed; }
	authenticate(runtimeDir: string) {
		const runId = this.runId, secret = windowsBridgeSecret(runtimeDir, runId), nonce = randomBytes(32).toString("hex");
		this.#verifyPeer = frame => {
			const exchange = windowsBridgeProof(secret, runId, nonce, frame.nonce);
			if (frame.type !== "challenge-reply" || !exchange.matches("child", frame.proof)) throw new Error("Windows bridge authentication failed.");
			this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId, type: "authenticate", proof: exchange.proof("parent") }));
		};
		this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId, type: "challenge", nonce }));
	}
	adopt(listener: (frame: HerdrPiFrame) => void): HerdrPiFrame[] { this.#adopted = true; this.listeners.add(listener); return this.frames.splice(0); }
	wait(type: string, requestId: string): Promise<HerdrPiFrame> { return new Promise((resolve, reject) => this.waiters.set(`${type}:${requestId}`, { resolve, reject })); }
	configure(resources: ReturnType<typeof serializeHerdrPiLaunch>["resources"]) { const requestId = `cfg_${randomBytes(6).toString("hex")}`; const waiting = this.wait("configured", requestId); this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId: this.runId, type: "configure", requestId, resources })); return waiting; }
	handbackAccepted(requestId: string) { this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId: this.runId, type: "handback-ack", requestId })); }
	supervisorDelivered(requestId: string, answer?: { turnId: string; message: string; expiresAt: number; refused?: boolean; error?: string }) {
		this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId: this.runId, type: "supervisor-delivered", requestId, ...answer }));
	}
	prepare(requestId: string, operation: string, text?: string, supervisorId?: string, supervisorError?: string, turnId?: string) { const waiting = this.wait("prepared", requestId); this.socket.write(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId: this.runId, type: "prepare", requestId, operation, ...(turnId ? { turnId } : {}), ...(text !== undefined ? { text } : {}), ...(supervisorId ? { supervisorId } : {}), ...(supervisorError !== undefined ? { error: supervisorError } : {}) })); return waiting; }
	close() { this.socket.destroy(); }
}

function waitForReadyBridgeFrame(bridge: BridgeChannel, timeoutMs: number, timeoutMessage: string, configured = false): Promise<HerdrPiFrame> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
		const listener = (frame: HerdrPiFrame) => {
			if (frame.type !== "ready" || configured && frame.configured !== true) return;
			clearTimeout(timer);
			bridge.listeners.delete(listener);
			resolve(frame);
		};
		bridge.listeners.add(listener);
		bridge.failure.catch(error => { clearTimeout(timer); bridge.listeners.delete(listener); reject(error); });
	});
}

export class HerdrPiSession<C extends PlacementSockets = PlacementSockets> implements ChildSession {
	readonly #listeners = new Set<(event: ChildSessionEvent) => void>(); #messages: AgentMessage[] = []; #sequence = 0; #disposed = false; #aborted = false; #initialGit?: HerdrRemoteGitStatus; #finalGit?: HerdrRemoteGitStatus;
	readonly #operations = new Map<string, {
		resolve(): void; reject(error: Error): void;
		accepted: boolean; settled: boolean; failure?: ReturnType<typeof windowsSettlement>;
		unconfirmed?: string; finalAssistant?: AgentMessage;
		manualTurns?: Set<string>;
		decision?: { id: string; state: "refused" | "failed" };
	}>();
	bridgeForward: { close(): Promise<void> }; bridge: BridgeChannel; readonly requestedTools: string[] | undefined; readonly model: string | undefined; #evidenceCursor = 0; #reconnecting?: Promise<void>; #reconnectFactory?: () => Promise<void>; #reconnectFailure?: Error;
	#replyTimer?: NodeJS.Timeout; readonly #repliesInFlight = new Set<string>(); readonly supervisorDir: string | undefined; readonly runtime: ChildRuntimeConfig; readonly owner: PlacedRunOwner<C>;
	constructor(owner: PlacedRunOwner<C>, bridgeForward: { close(): Promise<void> }, bridge: BridgeChannel, requestedTools: string[] | undefined, model: string | undefined, runtime: ChildRuntimeConfig, initialGit?: HerdrRemoteGitStatus) { this.owner = owner; this.bridgeForward = bridgeForward; this.bridge = bridge; this.requestedTools = requestedTools; this.model = model; this.runtime = runtime; this.supervisorDir = runtime.supervisorChannelDir; this.#initialGit = initialGit; this.#adoptBridge(bridge); if (this.supervisorDir) { this.#replyTimer = setInterval(() => this.#deliverSupervisorReplies(this.supervisorDir!), 50); this.#replyTimer.unref?.(); } }
	// Runs on a timer, where a throw or an unhandled rejection exits Pi. A reply that can't be read or delivered stays
	// on disk for the next tick, once its earlier delivery has settled; a lost transport reaches the session through the
	// bridge failure.
	#deliverSupervisorReplies(supervisorDir: string) {
		if (this.windowsLocal) return this.#deliverWindowsReplies(supervisorDir);
		const replies = path.join(supervisorDir, "replies"); let names: string[]; try { names = fs.existsSync(replies) ? fs.readdirSync(replies) : []; } catch { return; } for (const name of names) { const file = path.join(replies, name); if (this.#repliesInFlight.has(file)) continue; try { const value = JSON.parse(fs.readFileSync(file, "utf8")) as { message?: unknown; requestId?: unknown; error?: unknown }; if (typeof value.message === "string" && typeof value.requestId === "string") { this.#repliesInFlight.add(file); void this.#operation("supervisor-reply", value.message, value.requestId, typeof value.error === "string" ? value.error : undefined).then(() => { fs.rmSync(file, { force: true }); this.#repliesInFlight.delete(file); }).catch(() => { if (!this.windowsLocal) this.#repliesInFlight.delete(file); }); } } catch {} } }
	// Windows uses the authenticated, full-duplex bridge for answers. Typing a slash command
	// into a busy pane can queue the answer behind the very tool call that is waiting for it.
	#deliverWindowsReplies(dir: string) {
		if (this.#aborted || this.#disposed || this.#reconnecting || this.bridge.failed) return;
		for (const [id, ask] of this.#questions) {
			const prompt = this.#operations.get(ask.turnId);
			if (!prompt || prompt.settled || prompt.failure || ask.turnId !== this.#receipt?.requestId) continue;
			const now = Date.now();
			// Native Pi can renew a question while its notice is queued behind the parent's turn.
			if (now > ask.expiresAt) ask.expiresAt = extendedSupervisorDeadline(ask.file, ask.expiresAt);
			if (now > ask.expiresAt) {
				prompt.unconfirmed = "supervisor request expired";
				prompt.settled = true;
				prompt.reject(new Error("Supervisor request expired before delivery was confirmed."));
				return;
			}
			// A reply is input too. Keep the question and its normal expiry, but never
			// release a queued answer to a transport restored for observation only.
			if (ask.sent || this.#observationOnly || this.owner.snapshot?.connection === "unknown") continue;
			const file = path.join(dir, "replies", `${id}.json`);
			if (!fs.existsSync(file)) continue;
			let reply: Record<string, unknown>;
			try { reply = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
			if (!reply || reply.type !== "subagent.supervisor.reply" || reply.requestId !== id || reply.turnId !== ask.turnId
				|| reply.runId !== this.runtime.runId || reply.orchestratorSessionId !== this.identity.parentSessionId || reply.nativeSessionId !== this.identity.nativeSessionId
				|| typeof reply.createdAt !== "number" || reply.createdAt < ask.createdAt || reply.createdAt > now
				|| typeof reply.expiresAt !== "number" || reply.expiresAt < now || reply.expiresAt < ask.expiresAt
				|| typeof reply.message !== "string" || (!reply.message.trim() && !reply.error) || (reply.error !== undefined && typeof reply.error !== "string")) continue;
			ask.expiresAt = reply.expiresAt;
			ask.sent = reply.error !== undefined ? "failed" : reply.refused === true ? "refused" : "answered";
			try {
				this.bridge.supervisorDelivered(id, { turnId: ask.turnId, message: reply.message, expiresAt: reply.expiresAt, refused: ask.sent === "refused", error: reply.error });
			} catch (error) { this.bridge.fail(error as Error); }
		}
	}
	get host(): PlacementPaneHost<C> { return this.owner.host; }
	get identity(): HerdrRunIdentity { return this.owner.identity!; } set identity(value: HerdrRunIdentity) { this.owner.identity = value; }
	get connection(): C { return this.owner.connection; } set connection(value: C) { this.owner.connection = value; }
	#adoptBridge(bridge: BridgeChannel) {
		return bridge.adopt(frame => {
			// A delayed callback from the retired pipe must not consume the new peer's replay cursor.
			if (this.bridge === bridge) this.#frame(frame);
		});
	}
	armReconnect(factory: () => Promise<void>) { this.#reconnectFactory = factory; const observed = this.bridge; observed.failure.catch(() => { if (this.bridge === observed) void this.reconnect(); }); }
	get evidenceCursor() { return this.#evidenceCursor; }
	async reconnect() {
		if (this.#disposed || !this.#reconnectFactory || this.#reconnectFailure) return;
		// Losing only the control subscription still leaves the single-client bridge occupied.
		if (this.windowsLocal && !this.#reconnecting) {
			this.#observationOnly = true;
			this.bridge.close();
		}
		this.#reconnecting ??= this.#reconnectFactory().catch((error) => {
			const unknown = this.#reconnectFailure = new Error(`Remote Pi reconciliation failed; task state is unknown: ${error instanceof Error ? error.message : String(error)}`);
			for (const operation of this.#operations.values()) if (!operation.settled) { operation.settled = true; operation.reject(unknown); }
		}).finally(() => { this.#reconnecting = undefined; });
		await this.#reconnecting;
	}
	async replaceTransport(input: { connection: C; bridgeForward: { close(): Promise<void> }; bridge: BridgeChannel; unsubscribe: () => void; paneId: string; cursor: number; state: HerdrRunSnapshot["state"] }) { if (this.#disposed) { input.unsubscribe(); input.bridge.close(); await input.bridgeForward.close(); await input.connection.close(); return; } if (this.windowsLocal) this.#observationOnly = true; const old = { bridgeForward: this.bridgeForward, bridge: this.bridge }; this.bridgeForward = input.bridgeForward; this.bridge = input.bridge; this.identity = { ...this.identity, paneId: input.paneId }; this.#reconnectFailure = undefined; for (const frame of this.#adoptBridge(input.bridge)) if (typeof frame.cursor === "number" && frame.cursor > this.#evidenceCursor) this.#frame(frame); for (const operation of this.#operations.values()) if (!operation.accepted && !operation.settled) { operation.settled = true; operation.reject(new Error("Remote operation was not accepted before transport loss; task state is unknown.")); } this.#evidenceCursor = Math.max(this.#evidenceCursor, input.cursor); const ownerReplacement = this.owner.replaceConnection({ connection: input.connection, unsubscribe: input.unsubscribe, paneId: input.paneId, state: input.state }); old.bridge.close(); await old.bridgeForward.close(); await ownerReplacement; if (this.#disposed) { await this.owner.cleanup(this.#aborted); return; } this.armReconnect(this.#reconnectFactory!); }
	get windowsLocal() { return this.owner.access?.windowsLocal === true; }
	// Re-authentication proves the source of replayed evidence, not a grant to send new input.
	#observationOnly = false;
	#receipt?: HerdrRequestReceipt;
	#manualRequest?: string;
	readonly #answeredQuestions = new Set<string>();
	readonly #questions = new Map<string, { turnId: string; file: string; createdAt: number; expiresAt: number; sent?: "answered" | "refused" | "failed" }>();
	#record(requestId: string, state: HerdrRequestReceipt["state"], supervisorRequestId?: string, reason?: string) {
		if (!this.windowsLocal) return;
		const { parentSessionId, nativeSessionId, runtimeDir } = this.identity;
		const runId = this.runtime.runId;
		if (!parentSessionId || !runId) throw new Error("Windows Pi request has no native owner.");
		const acceptanceObserved = state === "accepted" || state === "settled" || (this.#receipt?.requestId === requestId && this.#receipt.acceptanceObserved);
		supervisorRequestId ??= this.#receipt?.requestId === requestId ? this.#receipt.supervisorRequestId : undefined;
		const receipt = { parentSessionId, runId, nativeSessionId, requestId, state, acceptanceObserved, ...(supervisorRequestId ? { supervisorRequestId } : {}), ...(reason ? { reason } : {}) };
		try { writePrivateAtomicJson(path.join(runtimeDir, "receipt.json"), receipt); this.#receipt = receipt; }
		catch { throw new Error(`Windows Pi request ${requestId}: cannot persist receipt. Check the existing Tab; do not redispatch.`); }
	}
	// A terminal message alone must not arm the parent's final drain while Pi still has work queued.
	hasQueuedMessages() { return this.windowsLocal && [...this.#operations.values()].some(op => !op.settled); }
	#frame(frame: HerdrPiFrame) {
		if (this.windowsLocal && this.#disposed) return;
		if (frame.nativeSessionId !== this.identity.nativeSessionId) { this.bridge.fail(new Error("Remote Pi native session identity changed.")); void this.connection.close(); return; }
		if (typeof frame.cursor === "number") { if (frame.cursor <= this.#evidenceCursor) return; this.#evidenceCursor = frame.cursor; }
		const operation = typeof frame.requestId === "string" ? this.#operations.get(frame.requestId) : undefined;
		if (frame.type === "accepted" && operation && !operation.settled && !operation.accepted) {
			if (this.windowsLocal && frame.operation !== "prompt") return;
			this.#record(frame.requestId!, "accepted");
			operation.accepted = true;
		}
		if (this.windowsLocal && frame.type === "manual" && operation?.accepted && !operation.settled && typeof frame.latest === "string") {
			if (frame.latest !== (this.#manualRequest ?? frame.requestId)) {
				if (!isHerdrManualRequestId(frame.latest) || operation.manualTurns?.has(frame.latest)) return;
				operation.finalAssistant = undefined;
				this.#record(frame.latest, "submitted");
				(operation.manualTurns ??= new Set()).add(frame.latest);
			}
			// A hold need not change the turn id. Withdraw even then, before a queued
			// supervisor reply or its acknowledgement can reach this operation.
			this.#withdrawQuestions(frame.requestId!);
			this.#manualRequest = frame.latest;
			return;
		}
		if (this.windowsLocal && (frame.type === "event" || frame.type === "settled") && (!operation?.accepted || operation.settled)) return;
		if (frame.type === "supervisor-request") this.#relaySupervisor(frame);
		if (this.windowsLocal && frame.type === "supervisor-answered" && typeof frame.requestId === "string") {
			const ask = this.#questions.get(frame.requestId);
			if (!ask?.sent || ask.turnId !== frame.turnId || ask.turnId !== this.#receipt?.requestId) return;
			const prompt = this.#operations.get(ask.turnId);
			if (!prompt || prompt.settled || prompt.failure) return;
			prompt.finalAssistant = undefined;
			if (ask.sent !== "answered") prompt.decision = { id: frame.requestId, state: ask.sent };
			this.#questions.delete(frame.requestId);
			this.#answeredQuestions.add(frame.requestId);
			const next = this.#questions.keys().next().value;
			this.#record(ask.turnId, next ? "waiting" : "accepted", next ?? frame.requestId);
			try { fs.rmSync(path.join(this.supervisorDir!, "replies", `${frame.requestId}.json`), { force: true }); } catch { /* Never resend after acknowledgement. */ }
		}
		if (frame.type === "event" && frame.event && typeof frame.event === "object") {
			const event = frame.event as ChildSessionEvent, message = event.message as AgentMessage | undefined;
			if (this.windowsLocal && (event.type === "turn_start" || event.type === "message_end") && frame.latest !== this.#manualRequest) return;
			if (operation && event.type === "turn_start") operation.finalAssistant = undefined;
			if (event.type === "message_end" && message) {
				if (this.#manualRequest && message.role === "user" && frame.consumed === true) this.#record(this.#manualRequest, "accepted");
				this.#messages.push(message);
				if (operation) operation.finalAssistant = message.role === "assistant" ? message : undefined;
			}
			for (const listener of this.#listeners) listener(event);
		}
		if (frame.type === "settled" && typeof frame.requestId === "string") {
			if (this.windowsLocal && operation) {
				const held = this.#manualRequest !== undefined && frame.latest === this.#manualRequest && frame.handback === undefined;
				if (!held && frame.handback !== this.#manualRequest) return;
				const latest = this.#manualRequest ?? frame.requestId;
				if (this.#manualRequest && (this.#receipt?.requestId !== latest
					|| (!held && (this.#receipt.state !== "accepted" || !this.#receipt.acceptanceObserved)))) return;
				const outcome = windowsSettlement(frame, operation.finalAssistant, this.#aborted);
				if (!outcome) return;
				if (frame.idle !== true || frame.pending !== false) {
					operation.failure ??= outcome;
					return;
				}
				if (this.#questions.size && !this.#aborted && !operation.failure && outcome.state !== "aborted") return;
				const { state, reason } = operation.decision
					? { state: operation.decision.state, reason: `supervisor request ${operation.decision.id}` }
					: operation.failure ?? outcome;
				if (held && state === "settled") return; // Failure evidence is not an explicit handback.
				this.#record(latest, state, operation.decision?.id, reason);
				if (state !== "settled") {
					if (frame.finalGit && typeof frame.finalGit === "object") this.#finalGit = frame.finalGit as HerdrRemoteGitStatus;
					operation.settled = true;
					const outcome = state === "unknown" ? "accepted, result unknown" : state;
					operation.reject(new Error(`Windows Pi request ${latest}: ${outcome} (${reason}). Check the existing Tab and private run record; do not redispatch.`));
					return;
				}
				const machine = this.owner.machine, git = frame.finalGit as HerdrRemoteGitStatus | undefined;
				if (this.identity.writerPid && this.#receipt && machine.provider === "herdr" && !("target" in machine)
					&& machine.taskCheckout?.grant && git?.dirty === false && git.head && git.branch === machine.taskCheckout.branch) {
					try {
						const launch = readWindowsRecord(this.identity.runtimeDir, "launch.json");
						if (launch.launcherId !== currentCompletionOwnerId() || !isDeepStrictEqual(launch.launcherProcess, currentRecordedPid())) {
							throw new Error("Task launcher changed before settlement.");
						}
						const digest = taskRecoveryDigest(this.identity, machine, this.#receipt, git, launch);
						writePrivateAtomicJson(path.join(this.identity.runtimeDir, "task-recovery.json"), { version: 1, digest });
					} catch { /* Delivery stands. No matching private proof means no release. */ }
				}
				if (this.#manualRequest) this.bridge.handbackAccepted(this.#manualRequest);
				this.#manualRequest = undefined;
			}
			if (frame.finalAssistant && typeof frame.finalAssistant === "object") { const message = frame.finalAssistant as AgentMessage; if (!this.windowsLocal && !this.#messages.includes(message)) this.#messages.push(message); }
			if (frame.finalGit && typeof frame.finalGit === "object") this.#finalGit = frame.finalGit as HerdrRemoteGitStatus;
			if (operation && !operation.settled) { operation.accepted = true; operation.settled = true; if (frame.idle === true && frame.pending === false) operation.resolve(); else operation.reject(new Error("Remote Pi did not settle with an empty native queue.")); } for (const listener of this.#listeners) listener({ type: "agent_settled" });
		}
	}
	#relaySupervisor(frame: HerdrPiFrame) {
		if (typeof frame.requestId !== "string") return;
		const reason = frame.reason, id = frame.requestId;
		if (reason !== "need_decision" && reason !== "interview_request" && reason !== "progress_update") return;
		const turnId = this.windowsLocal && typeof frame.turnId === "string" ? frame.turnId : undefined;
		if (this.windowsLocal) {
			const operation = turnId && this.#operations.get(turnId);
			if (this.#manualRequest || !operation || !operation.accepted || operation.settled || operation.failure || this.#aborted || turnId !== this.#receipt?.requestId
				|| !/^sup_[a-zA-Z0-9_-]{1,80}$/u.test(id) || this.#questions.has(id) || this.#answeredQuestions.has(id)) return;
			if (!this.supervisorDir || this.runtime.orchestratorSessionId !== this.identity.parentSessionId) {
				operation.unconfirmed = "supervisor unavailable";
				operation.settled = true;
				operation.reject(new Error(operation.unconfirmed));
				return;
			}
		}
		if (!this.supervisorDir) return;
		const createdAt = Date.now(), expiresAt = createdAt + 10 * 60_000;
		const file = path.join(this.supervisorDir, "requests", `${path.basename(id)}.json`);
		const request = {
			type: "subagent.supervisor.request", id, createdAt, ...(reason !== "progress_update" ? { expiresAt } : {}),
			reason, message: typeof frame.message === "string" ? frame.message : "", expectsReply: reason !== "progress_update",
			...(frame.interview && typeof frame.interview === "object" ? { interview: frame.interview } : {}),
			runId: this.runtime.runId ?? this.identity.runId, agent: this.runtime.agent ?? "remote", childIndex: this.runtime.childIndex ?? 0,
			orchestratorSessionId: this.runtime.orchestratorSessionId,
			...(turnId ? { turnId, nativeSessionId: this.identity.nativeSessionId, toolCallId: frame.toolCallId } : {}),
		};
		// The parent's stale-channel cleanup removes an idle channel's empty directories after a minute.
		ensureSupervisorChannelDir(this.supervisorDir);
		try { fs.writeFileSync(file, JSON.stringify(request), { mode: 0o600, flag: "wx" }); }
		catch (error) {
			if (this.windowsLocal || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const existing = JSON.parse(fs.readFileSync(file, "utf8")) as { id?: unknown; reason?: unknown };
			if (existing.id !== id || existing.reason !== reason) throw new Error("Supervisor relay identity changed during replay.");
		}
		if (reason === "progress_update") this.bridge.supervisorDelivered(id);
		else if (turnId) {
			this.#questions.set(id, { turnId, file, createdAt, expiresAt });
			this.#record(turnId, "waiting", id);
		}
	}
	#withdrawQuestions(turnId: string) {
		for (const [id, question] of this.#questions) if (question.turnId === turnId) {
			this.#questions.delete(id);
			try { fs.rmSync(question.file, { force: true }); } catch { /* The parent also checks for inactive runs. */ }
		}
	}
	async #operation(operation: string, text?: string, supervisorId?: string, supervisorError?: string): Promise<void> {
		const requestId = `${++this.#sequence}_${randomBytes(5).toString("hex")}`;
		const prompt = operation === "prompt", windows = this.windowsLocal;
		if (windows && (this.#observationOnly || this.owner.snapshot?.connection === "unknown")) throw new Error("Windows Pi recovery is read-only. Verify control of the original Tab; do not redispatch.");
		if (windows && this.#manualRequest) throw new Error("Windows Pi is under manual control. Do not redispatch.");
		if (windows && (this.#disposed || this.#reconnectFailure)) throw new Error("Windows Pi connection unknown; do not redispatch.");
		// A rejected read-only command is not evidence that the child was stopped.
		if (operation === "abort") this.#aborted = true;
		if (windows && prompt && (this.#operations.size || this.#aborted || this.#receipt && this.#receipt.state !== "settled")) {
			throw new Error("Windows Pi already has an active or unresolved request. Check the existing Tab; do not redispatch.");
		}
		const turnId = windows && !prompt ? this.#receipt?.requestId : undefined;
		const target = turnId ? this.#operations.get(turnId) : undefined;
		if (windows && !prompt && (!target?.accepted || target.settled || target.failure)) {
			if (operation === "abort") return;
			throw new Error("No active Windows Pi request for this input. Check the retained Tab.");
		}
		const completion = prompt ? new Promise<void>((resolve, reject) => this.#operations.set(requestId, { resolve, reject, accepted: false, settled: false })) : Promise.resolve();
		// Reconciliation can reject the receipt before the control RPC returns.
		completion.catch(() => {});
		try {
			try {
				const prepared = await Promise.race([this.bridge.prepare(requestId, operation, text, supervisorId, supervisorError, turnId), this.bridge.failure]);
				if (windows && (this.#disposed || this.#observationOnly || target?.settled || target?.failure || prepared.nativeSessionId !== this.identity.nativeSessionId)) throw new Error("Unexpected Windows Pi session.");
				if (windows && (prepared.blocked || this.#manualRequest)) {
					// The command never left this runner. Do not treat it as an unconfirmed stop.
					if (operation === "abort") this.#aborted = false;
					throw new Error("Windows Pi is under manual control.");
				}
				if (prompt) this.#record(requestId, "submitted");
				await this.host.prompt(this.connection, this.identity, `/pi-subagents-bridge ${requestId}`, { stopped: () => this.#observationOnly || !!this.#manualRequest || (operation !== "abort" && (this.#aborted || this.#disposed)) });
			} catch (error) {
				if (!prompt || !(this.bridge.failed || windows && error instanceof HerdrTransportError)) throw error;
				// Recover receipts from the one existing bridge. Never submit another prompt.
				if (!windows || !this.#operations.get(requestId)?.settled) await this.reconnect();
			}
			await completion;
		} catch (error) {
			const pending = this.#operations.get(requestId);
			if (pending) pending.settled = true;
			const latest = this.#manualRequest ?? requestId;
			if (!windows || (this.#receipt?.requestId === latest && this.#receipt.reason)) throw error;
			const accepted = this.#receipt?.requestId === latest && this.#receipt.acceptanceObserved;
			const reason = pending?.unconfirmed ? `${pending.unconfirmed}, result unknown` : accepted ? "accepted, result unknown" : "acceptance unknown";
			if (prompt && (this.#receipt?.requestId !== latest || this.#receipt.state !== "unknown")) this.#record(latest, "unknown", undefined, reason);
			throw new Error(`Windows Pi request ${latest}: ${reason}. Check the existing run and Tab; do not redispatch.`);
		} finally {
			if (prompt) {
				this.#withdrawQuestions(requestId);
				this.#operations.delete(requestId);
			}
		}
	}
	subscribe(listener: (event: ChildSessionEvent) => void) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
	prompt(text: string) { return this.#operation("prompt", text); } steer(text: string) { return this.#operation("steer", text); } followUp(text: string) { return this.#operation("follow-up", text); }
	async abort() {
		if (this.windowsLocal && (this.#aborted || this.#disposed)) return;
		await this.#operation("abort");
	}
	async dispose() {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#replyTimer) clearInterval(this.#replyTimer);
		try {
			if (this.windowsLocal) for (const [id, operation] of this.#operations) {
				if (operation.settled) continue;
				operation.settled = true;
				operation.reject(new Error("Windows Pi interrupted before settlement."));
				this.#record(this.#manualRequest ?? id, "unknown");
			}
		} finally {
			this.bridge.close();
			await this.bridgeForward.close();
			await this.owner.cleanup(this.#aborted);
		}
	}
	/** The transcript a pane on this machine saves (see serializeHerdrPiLaunch); undefined for a pane elsewhere. */
	localSessionFile: string | undefined;
	get messages() { return this.#messages; } get sessionFile() { return this.localSessionFile; } get sessionId() { return this.identity.nativeSessionId; } get modelId() { return this.model; }
	get machineEvidence() { return { provider: this.owner.machine.provider, machineId: this.identity.machineId, ...(this.#receipt ? { receipt: this.#receipt } : {}), ...(this.#initialGit ? { initial: this.#initialGit } : {}), ...(this.#finalGit ? { final: this.#finalGit } : {}) }; }
	get placementSnapshot() { return this.owner.snapshot; }
	get herdrTab() {
		if (!this.windowsLocal) return undefined;
		const { workspaceId, tabId, paneId, terminalId } = this.identity;
		return publicHerdrTab({ state: "attached", workspaceId, tabId, paneId, terminalId });
	}
}

export async function reconnectHerdrPiSession<C extends PlacementSockets>(session: HerdrPiSession<C>, launch: ChildSessionLaunch, dependencies: { connect?: (machine: PlacementMachineReference) => Promise<C>; discoverManifest?: (runId: string, runtimeDir: string) => Promise<PlacedBridgeManifest>; createBridge?: (socketPath: string, runId: string) => BridgeChannel } = {}): Promise<void> {
	const host = session.host, connect = dependencies.connect ?? ((machine: PlacementMachineReference) => host.connect(machine)), discoverManifest = dependencies.discoverManifest ?? ((runId: string, runtimeDir: string) => discoverPlacedBridgeManifest(session.owner.access, runId, runtimeDir)), createBridge = dependencies.createBridge ?? ((socketPath: string, runId: string) => new BridgeChannel(socketPath, runId));
	let validated: { connection: C; unsubscribe: () => void; bridgeForward: { socketPath: string; close(): Promise<void> }; bridge: BridgeChannel; candidate: { adopted: boolean; lost?: Error } } | undefined;
	const result = await boundedHerdrReconnect(session.identity, session.evidenceCursor, async () => {
		const connection = await connect(launch.machine!); let unsubscribe = () => {}; let bridgeForward: { socketPath: string; close(): Promise<void> } | undefined; let bridge: BridgeChannel | undefined; const generation: { adopted: boolean; lost?: Error } = { adopted: false };
		try {
			const subscribe = (paneId: string) => host.subscribe(connection, paneId, (event) => {
				if (generation.adopted && session.connection === connection) session.owner.observeEvent(event);
			}, (error) => {
				if (!generation.adopted) { generation.lost ??= error; return; }
				if (session.owner.markConnectionUnknown(connection)) void session.reconnect();
			});
			// Windows cannot follow moved panes. Subscribe to the original handle before
			// taking the authoritative snapshot; an event during the gap may be lost.
			if (session.windowsLocal) unsubscribe = await subscribe(session.identity.paneId);
			const manifest = await discoverManifest(session.identity.runId, session.identity.runtimeDir); bridgeForward = await connection.forwardRemoteSocket(manifest.socketPath, "bridge-reconnect"); bridge = createBridge(bridgeForward.socketPath, session.identity.runId);
			if (session.windowsLocal) bridge.authenticate(session.identity.runtimeDir);
			const ready = await waitForReadyBridgeFrame(bridge, 8_000, "Reconnected bridge handshake timed out.", true);
			if (session.windowsLocal && (manifest.nativeSessionId !== session.identity.nativeSessionId || ready.cwd !== session.identity.cwd || ready.sessionFile !== session.identity.sessionFile)) throw new Error("Windows Pi reconnect identity changed.");
			const panes = await host.panes(connection, session.identity);
			const candidate = { ...panes, bridge: { runId: ready.runId, nativeSessionId: ready.nativeSessionId as string | undefined, packageVersion: ready.packageVersion as string | undefined, protocol: ready.protocol, evidenceCursor: ready.evidenceCursor as number | undefined, evidenceFloor: ready.evidenceFloor as number | undefined } };
			const check = reconcileHerdrReconnect(session.identity, candidate, session.evidenceCursor, host); if (!check.ok) throw new Error(check.reason);
			if (!session.windowsLocal) unsubscribe = await subscribe(check.paneId);
			if (generation.lost) throw generation.lost; validated = { connection, unsubscribe, bridgeForward, bridge, candidate: generation }; return candidate;
		} catch (error) { unsubscribe(); bridge?.close(); await bridgeForward?.close(); await connection.close(); throw error; }
	}, { attempts: 3, deadlineMs: 15_000, disposed: () => session.placementSnapshot.connection === "closed", host });
	if (!result.ok) throw new Error(`Pane-native reconnect remains unknown: ${result.reason}`);
	if (!validated) throw new Error("Pane-native reconnect produced no validated transport.");
	if (validated.candidate.lost) { validated.unsubscribe(); validated.bridge.close(); await validated.bridgeForward.close(); await validated.connection.close(); throw validated.candidate.lost; }
	validated.candidate.adopted = true;
	await session.replaceTransport({ ...validated, paneId: result.paneId, cursor: result.cursor, state: result.state });
}

export async function createHerdrPiSession(launch: ChildSessionLaunch): Promise<ChildSession> {
	if (!launch.machine) throw new Error("Placed Pi launch requires a machine.");
	const policy = serializeHerdrPiLaunch(launch); const runId = safeRunId(launch.runtime.runId);
	if (launch.machine.provider === "herdr-core") {
		const { HerdrCorePlacedRunOwner } = await import("./herdr-core-host.ts");
		return startPlacedPiSession(launch, await HerdrCorePlacedRunOwner.create(launch.machine, runId), policy);
	}
	if (launch.machine.provider !== "herdr") throw new Error("Herdr pane-native Pi launch requires a Herdr machine.");
	return startPlacedPiSession(launch, await HerdrPlacedRunOwner.create(launch.machine, runId), policy);
}

/** A Rex machine: the same bridge session, with the Rex pane host and local (`machine: "local"`) or SSH machine access. */
export async function createRexPiSession(launch: ChildSessionLaunch): Promise<ChildSession> {
	if (launch.machine?.provider !== "rex") throw new Error("Rex pane-native Pi launch requires a Rex machine.");
	const policy = serializeHerdrPiLaunch(launch); const runId = safeRunId(launch.runtime.runId);
	return startPlacedPiSession(launch, await RexPlacedRunOwner.create(launch.machine, runId), policy);
}

async function startPlacedPiSession<C extends PlacementSockets>(launch: ChildSessionLaunch, owner: PlacedRunOwner<C>, policy: ReturnType<typeof serializeHerdrPiLaunch>): Promise<ChildSession> {
	const machine = owner.machine, runId = owner.runId, runtimeDir = owner.runtimeDir, connection = owner.connection;
	const windowsParent = machine.provider === "herdr" && !("target" in machine) ? machine.windowsParent : undefined;
	let startupBridge: BridgeChannel | undefined;
	try {
		let reconnectSession: { reconnect(): Promise<void> } | undefined; const agentName = `pi-${runId.slice(-20)}`;
		const { owned, terminalId } = await owner.launch({ kind: "pi", name: agentName, ...(launch.tabTitle ? { title: launch.tabTitle } : {}), args: policy.args, environment: { [HERDR_PI_MODE_ENV]: "1", [HERDR_PI_RUN_ENV]: runId, [HERDR_PI_RUNTIME_DIR_ENV]: runtimeDir } }, async (pane) => {
			if (windowsParent && machine.provider === "herdr" && !("target" in machine)) {
				writePrivateAtomicJson(path.join(runtimeDir, "launch.json"), {
					...pane, runId, sourceRunId: launch.runtime.runId, parentSessionId: windowsParent.sessionId,
					socket: machine.socket, marker: windowsParent.marker, parent: windowsParent,
					launcherId: currentCompletionOwnerId(), launcherProcess: currentRecordedPid(),
				});
			}
			await owner.subscribe(() => {}, () => void reconnectSession?.reconnect());
		});
		const manifest = await discoverPlacedBridgeManifest(owner.access, runId, runtimeDir, "The placed Pi did not start the pi-subagents bridge, so its pane was closed. Start pi in a new pane on that machine to see why: it may wait on a prompt (such as a macOS folder-access prompt for the terminal app), exit at startup, or not load the same pi-subagents version as an extension."); if (manifest.protocol !== HERDR_PI_PROTOCOL || manifest.packageVersion !== packageJson.version) throw new Error(`Remote pi-subagents bridge version mismatch (remote ${manifest.packageVersion}, local ${packageJson.version}).`);
		const bridgeForward = await connection.forwardRemoteSocket(manifest.socketPath, "bridge"); const bridge = startupBridge = new BridgeChannel(bridgeForward.socketPath, runId);
		if (owner.access.windowsLocal) bridge.authenticate(runtimeDir);
		const ready = await waitForReadyBridgeFrame(bridge, 15_000, "Remote Pi bridge handshake timed out.");
		if (ready.packageVersion !== packageJson.version || ready.nativeSessionId !== manifest.nativeSessionId || ready.cwd !== machine.cwd) throw new Error("Remote Pi bridge handshake identity mismatch.");
		if (machine.provider === "herdr" && !("target" in machine) && machine.taskCheckout) {
			const initial = ready.initialGit as HerdrRemoteGitStatus | undefined;
			if (initial?.head !== machine.taskCheckout.baseCommit || initial.branch !== machine.taskCheckout.branch || initial.dirty !== false) {
				throw new Error("Windows Pi task checkout identity changed.");
			}
		}
		const configured = await Promise.race([bridge.configure(policy.resources), bridge.failure]);
		if (configured.nativeSessionId !== manifest.nativeSessionId || configured.agent !== policy.resources.agent) throw new Error("Remote Pi resource resolution identity mismatch.");
		if (!Array.isArray(configured.tools) || (policy.resources.toolCeiling && configured.tools.some((tool) => !policy.resources.toolCeiling!.includes(String(tool))))) throw new Error("Remote Pi active-tool ceiling acknowledgement mismatch.");
		// A Pi that ignored `--exclude-tools` would still register the excluded tools; refuse the run rather than trust the flag.
		if (launch.excludeTools?.length) { const excluded = excludedToolMatcher(launch.excludeTools), activated = configured.tools.map(String).filter(excluded); if (activated.length) throw new Error(`Remote Pi activated excluded tools: ${activated.join(", ")}.`); }
		// The remote Pi never receives the runtime contract, so required tools are checked here, against what it activated.
		const missingRequired = (launch.runtime.requiredTools ?? []).filter((tool) => !(configured.tools as unknown[]).includes(tool));
		if (missingRequired.length) throw new Error(`Remote Pi agent '${policy.resources.agent}' did not activate required tools: ${missingRequired.join(", ")}.`);
		if (launch.model && configured.model !== launch.model.split(":")[0]) throw new Error(`Remote Pi model '${launch.model}' did not resolve to the requested provider/model.`);
		const target = machine.provider === "herdr-core" ? machine.parentTerminal : editsLocalDisk(machine) ? machine.id : machine.target;
		assertPlacedChildThinkingApplied({ model: launch.model, applied: configured.thinkingLevel });
		if (windowsParent && (ready.sessionFile !== policy.sessionFile && policy.sessionFile !== undefined || manifest.nativeSessionId === windowsParent.sessionId)) throw new Error("Windows Pi child session mismatch.");
		const identity: HerdrRunIdentity = { ...(windowsParent ? { parentSessionId: windowsParent.sessionId, sessionFile: typeof ready.sessionFile === "string" ? ready.sessionFile : undefined } : {}), runId, machineId: machine.id, target, session: owner.host.sessionOf(connection), workspaceId: owned.workspaceId, tabId: owned.tabId, paneId: owned.paneId, terminalId, agentName, nativeSessionId: manifest.nativeSessionId, cwd: machine.cwd, runtimeDir };
		if (windowsParent && machine.provider === "herdr" && !("target" in machine) && machine.taskCheckout?.grant) {
			// The bridge server PID was verified on the authenticated Windows pipe, not supplied by the caller.
			identity.writerPid = manifest.pid;
			identity.runnerPid = process.env[SUBAGENT_RUNNER_PID_ENV] === String(process.pid) ? process.pid : null;
		}
		owner.journal(identity, launch.runtime.runId, policy.sessionFile);
		const session = new HerdrPiSession(owner, bridgeForward, bridge, (configured.tools as string[] | undefined), typeof ready.model === "string" ? ready.model : undefined, launch.runtime, ready.initialGit as HerdrRemoteGitStatus | undefined); session.localSessionFile = policy.sessionFile; reconnectSession = session; session.armReconnect(() => reconnectHerdrPiSession(session, launch)); return session;
	} catch (error) {
		startupBridge?.close();
		if (windowsParent && owner instanceof HerdrPlacedRunOwner) {
			const retained = await retainedWindowsTab(owner.connection, owner.owned).catch(() => false);
			await owner.cleanup(false);
			const reason = error instanceof Error && error.message === "Windows Pi bridge identity or version mismatch." ? "identity or version mismatch" : "startup unconfirmed";
			throw new Error(`Windows Pi bridge ${reason}. Check the ${retained ? "retained Tab" : "existing run and workspace"} and private run record; do not redispatch.`);
		}
		await owner.cleanup();
		throw error;
	}
}

function createPlacedPiSession(launch: ChildSessionLaunch): Promise<ChildSession> { return launch.machine?.provider === "rex" ? createRexPiSession(launch) : createHerdrPiSession(launch); }

export function createPlacementAwareChildSessionFactory(local: ChildSessionFactory, createRemote: (launch: ChildSessionLaunch) => Promise<ChildSession> = createPlacedPiSession): ChildSessionFactory {
	const remote = new Map<ChildSession, string | undefined>(); return { async create(launch) { if (!launch.machine) return local.create(launch); serializeHerdrPiLaunch(launch); const child = await createRemote(launch); remote.set(child, launch.parentSessionFile); return child; }, async dispose() { await Promise.allSettled([...remote.keys()].map((child) => child.dispose())); remote.clear(); await local.dispose(); }, async disposeForParent(parentSessionFile) { const matching = [...remote].filter(([, parent]) => parent === parentSessionFile).map(([child]) => child); await Promise.allSettled(matching.map((child) => child.dispose())); for (const child of matching) remote.delete(child); await local.disposeForParent(parentSessionFile); } };
}
