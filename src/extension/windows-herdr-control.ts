import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentBeforeSettleEvent, ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { HerdrLocalMachineReference, HerdrRemoteGitStatus, HerdrRequestReceipt } from "../shared/types.ts";
import { writePrivateAtomicJson } from "../shared/atomic-json.ts";
import { resolvePiSessionId } from "../shared/session-identity.ts";
import { getAgentDir, getFinalOutput } from "../shared/utils.ts";
import { resultFilePath, writeAsyncResultFile } from "../runs/background/result-files.ts";
import { SocketRpcClient } from "../runs/shared/herdr-connection.ts";
import { herdrPiRuntimeRoot, publicHerdrTab, windowsSettlement } from "../runs/shared/herdr-pi-protocol.ts";
import { recordedHerdrPane } from "../runs/shared/placed-run-panes.ts";
import { readWindowsRecord, verifyWindowsControl, windowsBridgePath, windowsHerdrMarker, windowsPiMatches } from "../runs/shared/windows-herdr.ts";

export const HERDR_CONTROL = "pi-subagents:herdr-control:v1";

interface ControlRequest {
	action: "takeover" | "status" | "handback";
	sessionId: string;
	respond(answer: Promise<unknown>): void;
}

type Parent = NonNullable<HerdrLocalMachineReference["windowsParent"]>;
interface Settlement {
	idle: boolean; pending: boolean; aborted: unknown; finalAssistant?: AgentMessage;
}
interface ChildBinding {
	dir: string; bridgeId: string; sessionId: string; launch: Record<string, unknown>;
	currentSession(): string | undefined;
	sessionFile(): string | undefined;
	latestMessage(): unknown;
	finalGit(): HerdrRemoteGitStatus | undefined;
	busy(): string | undefined;
	revoke(latest?: string): void;
	active(): string | undefined;
	release(requestId: string, evidence: Settlement): Promise<boolean>;
}

// The host supplies no paths, ids of other sessions, terminal handles or completion data.
async function verifyHandback(binding: ChildBinding) {
	const { dir, bridgeId, launch, sessionId } = binding;
	const parent = launch.parent as Parent;
	const socket = process.env.HERDR_SOCKET_PATH;
	const delivery = parent?.delivery;
	if (!delivery || !Number.isSafeInteger(delivery.pid) || delivery.pid < 1 || !Number.isSafeInteger(delivery.observedAt)
		|| !delivery.completionOwnerId || !path.isAbsolute(delivery.resultsDir)) return;
	if (!socket || launch.socket !== socket || launch.marker !== parent.marker || launch.parentSessionId !== parent.sessionId
		|| launch.workspaceId !== parent.workspaceId || launch.workspaceId !== process.env.HERDR_WORKSPACE_ID
		|| launch.tabId !== process.env.HERDR_TAB_ID || launch.paneId !== process.env.HERDR_PANE_ID) return;
	await verifyWindowsControl(socket, parent.marker, delivery);
	const client = new SocketRpcClient(`\\\\.\\pipe\\${socket}`);
	const { snapshot } = await client.call<{ snapshot: Record<string, unknown> }>("session.snapshot");
	const record = recordedHerdrPane(bridgeId), identity = record?.identity;
	const manifest = readWindowsRecord(dir, "manifest.json");
	if (!record || record.state !== "ready" || record.sourceRunId !== launch.sourceRunId || !identity || identity.runId !== bridgeId
		|| identity.runtimeDir !== dir || identity.parentSessionId !== parent.sessionId || identity.nativeSessionId !== sessionId
		|| identity.workspaceId !== launch.workspaceId || identity.tabId !== launch.tabId || identity.paneId !== launch.paneId
		|| identity.sessionFile !== binding.sessionFile() || identity.cwd !== process.cwd() || identity.agentName !== `pi-${bridgeId.slice(-20)}`
		|| record.machine.provider !== "herdr" || "target" in record.machine || record.machine.socket !== socket
		|| !isDeepStrictEqual(record.machine.windowsParent, parent) || !isDeepStrictEqual(readWindowsRecord(dir, "launch.json"), launch)
		|| manifest.pid !== process.pid || manifest.runId !== bridgeId || manifest.nativeSessionId !== sessionId || manifest.socketPath !== windowsBridgePath(dir, bridgeId)
		|| windowsHerdrMarker(socket) !== parent.marker || snapshot.version !== "0.9.5" || snapshot.protocol !== 22
		|| !windowsPiMatches(snapshot, parent) || !windowsPiMatches(snapshot, { ...identity, sessionId })
		|| (parent.sessionFile && resolvePiSessionId(parent.sessionFile) !== parent.sessionId)
		|| (identity.sessionFile && resolvePiSessionId(identity.sessionFile) !== sessionId)) return;
	return { ...parent, ...delivery };
}

export function registerWindowsChildControl(pi: ExtensionAPI, binding: ChildBinding) {
	const { dir, sessionId, currentSession, launch } = binding;
	const runId = launch.sourceRunId as string;
	let manual = false, disposed = false, publishing = false, revision = 0;
	let base: string | undefined, requestId: string | undefined, agent: string | undefined, handedBack: string | undefined;
	let result: Settlement | undefined;
	let terminalFailure: Pick<HerdrRequestReceipt, "state" | "reason"> | undefined;
	const inputs: string[] = [];
	let prompts = 0;
	const promptStart = pi.on("ui_prompt_start", () => { prompts++; });
	const promptEnd = pi.on("ui_prompt_end", () => { prompts = Math.max(prompts - 1, 0); });
	// Pi has no extension API for withdrawing one queued steer. Keep automatic input
	// revocable until the native turn/follow-up boundary, never clear the user's queue.
	let guidance: { operation: "steer" | "follow-up"; text: string; images?: ImageContent[] }[] = [];
	let unsubscribe: (() => void)[] = [];
	const cancel = () => {
		guidance = [];
		for (const off of unsubscribe.splice(0)) off();
	};
	const boundary = (event: TurnEndEvent | AgentBeforeSettleEvent) => {
		if (manual || currentSession() !== sessionId || event.outcome !== "completed") return cancel();
		const ready = guidance.filter(item => item.operation === "steer" || event.type === "agent_before_settle");
		if (!ready.length) return;
		guidance = guidance.filter(item => !ready.includes(item));
		if (!guidance.length) cancel();
		return { continue: true, entries: ready.map(({ operation, text, images }) => ({
			type: "custom_message" as const, customType: `subagent-${operation}`, display: true,
			content: images?.length ? [{ type: "text" as const, text }, ...images] : text,
		})) };
	};
	const queue = (operation: "steer" | "follow-up", text: string, images?: ImageContent[]) => {
		if (!guidance.length) unsubscribe = [pi.on("turn_end", boundary), pi.on("agent_before_settle", boundary)];
		guidance.push({ operation, text, images });
	};
	const status = () => ({ ok: true, state: manual ? "manual" : "automatic", runId, requestId });
	// Private routing proof only. An attached runner and a retained child must never
	// both deliver the same receipt. A hold without a new turn keeps the last route.
	let deliveryId: string | undefined;
	const remember = () => writePrivateAtomicJson(path.join(dir, "control.json"), {
		...status(), parentSessionId: launch.parentSessionId, nativeSessionId: sessionId, ...(!manual && deliveryId ? { deliveryId } : {}),
	});
	// While a prompt is live the runner writes the receipt. After settlement the retained
	// Pi owns subsequent turns, but can advance only its own last acknowledged request.
	const advance = (previous: string | undefined, state: HerdrRequestReceipt["state"], reason?: string) => {
		if (binding.active() || !base || !previous || !requestId || publishing) return;
		const receipt = readWindowsRecord(dir, "receipt.json");
		if (receipt.parentSessionId !== launch.parentSessionId || receipt.nativeSessionId !== sessionId || receipt.runId !== runId
			|| receipt.requestId !== previous || (previous === base ? receipt.state !== "settled" || receipt.acceptanceObserved !== true
				: receipt.state !== "submitted" && receipt.state !== "accepted")) return;
		if (state !== "submitted" && state !== "accepted" && (previous !== requestId || receipt.state !== "accepted" || receipt.acceptanceObserved !== true)) return;
		writePrivateAtomicJson(path.join(dir, "receipt.json"), { parentSessionId: launch.parentSessionId, nativeSessionId: sessionId,
			runId, requestId, state, acceptanceObserved: state !== "submitted", ...(reason ? { reason } : {}) });
	};
	const take = (text?: string) => {
		const previous = requestId;
		manual = true;
		cancel();
		revision++;
		if (text !== undefined) {
			requestId = `manual_${randomBytes(12).toString("hex")}`;
			inputs.push(text);
			result = undefined;
		}
		binding.revoke(requestId);
		remember();
		if (text !== undefined) advance(previous, "submitted");
	};
	const refuse = (reason: string) => ({ ...status(), ok: false, reason });
	const check = () => {
		if (disposed || currentSession() !== sessionId) return "session";
		if (prompts) return "busy";
		if (guidance.length || inputs.length) return "queue";
		if (publishing) return "delivery-unknown";
		const message = result?.finalAssistant;
		if (!base || !requestId || !agent || message?.role !== "assistant" || !getFinalOutput([message])
			|| !isDeepStrictEqual(binding.latestMessage(), message)) return "result";
		return binding.busy();
	};
	const handback = async () => {
		if (!manual) return handedBack && handedBack === requestId ? status() : refuse("not-held");
		const reason = check();
		if (reason) return refuse(reason);
		const expected = revision, settled = result;
		const parent = await verifyHandback(binding);
		if (!parent) return refuse("identity");
		if (!manual || revision !== expected || !settled || result !== settled || check() || !requestId) return refuse("changed");
		const receipt = readWindowsRecord(dir, "receipt.json"), hold = readWindowsRecord(dir, "control.json");
		if (hold.requestId !== requestId || hold.state !== "manual" || hold.runId !== runId || hold.parentSessionId !== parent.sessionId || hold.nativeSessionId !== sessionId
			|| receipt.parentSessionId !== parent.sessionId || receipt.nativeSessionId !== sessionId || receipt.runId !== runId || receipt.requestId !== requestId
			|| receipt.acceptanceObserved !== true || receipt.state !== (binding.active() || requestId !== base ? "accepted" : "settled")) return refuse("receipt");
		if (binding.active()) {
			if (binding.active() !== base) return refuse("receipt");
			const latest = requestId;
			publishing = true;
			if (!await binding.release(latest, settled)) return refuse("delivery-unknown");
			deliveryId = runId;
			base = latest;
			publishing = false;
			if (revision !== expected || check()) return refuse("changed");
		} else if (requestId !== base && settled.finalAssistant?.role === "assistant") {
			// The original runner is finished. Use its parent's normal indexed result watcher,
			// with a distinct dedupe key; never overwrite or redispatch the original job.
			publishing = true;
			const output = getFinalOutput([settled.finalAssistant]);
			const latest: HerdrRequestReceipt = { parentSessionId: parent.sessionId, nativeSessionId: sessionId, runId, requestId, state: "settled", acceptanceObserved: true };
			const nativeMachine = { provider: "herdr", machineId: "local", receipt: latest, finalGit: binding.finalGit() };
			writePrivateAtomicJson(path.join(dir, "receipt.json"), latest);
			writeAsyncResultFile(resultFilePath(parent.resultsDir, requestId), {
				id: requestId, runId: requestId, sessionId: parent.sessionFile ?? parent.sessionId, completionOwnerId: parent.completionOwnerId,
				// Windows RecordedPid is the original Pi's PID, just verified against its admission time.
				// The retained child publishing this result is not its completion owner.
				completionOwnerProcess: { pid: parent.pid },
				mode: "single", agent, state: "complete", success: true, exitCode: 0, timestamp: Date.now(), sessionFile: binding.sessionFile(),
				summary: `Herdr ${runId} / ${requestId}\n${output}`, results: [{ runId, agent, output, outputState: "present", success: true, nativeMachine }],
			});
			deliveryId = requestId;
			base = requestId;
			publishing = false;
		}
		manual = false;
		try { remember(); } catch { manual = true; return refuse("unverified"); }
		handedBack = requestId;
		return status();
	};
	const control = async (request: ControlRequest) => {
		if (request.sessionId !== sessionId || currentSession() !== sessionId) return { ok: false, state: "unknown", reason: "session" };
		if (request.action === "takeover") take();
		else if (request.action === "handback") return handback();
		else if (request.action !== "status") return refuse("unsupported");
		return status();
	};
	const dispose = pi.events.on(HERDR_CONTROL, data => {
		const request = data as ControlRequest;
		if (typeof request?.respond === "function") request.respond(control(request).catch(() => refuse(publishing ? "delivery-unknown" : "unverified")));
	});
	return {
		get manual() { return manual; }, get latest() { return requestId; }, take, queue,
		prompt(id: string, name?: string) { base = requestId = id; deliveryId = undefined; agent = name; result = undefined; terminalFailure = undefined; },
		message(message: AgentMessage) {
			result = undefined;
			if (message.role === "user" && inputs.length) {
				const text = typeof message.content === "string" ? message.content : message.content.map(part => part.type === "text" ? part.text : "").join("");
				if (inputs[0] === text) {
					inputs.shift();
					if (!inputs.length) advance(requestId, "accepted");
				}
			}
			return inputs.length === 0;
		},
		beginTurn() { result = undefined; },
		settle(evidence: Settlement) {
			result = undefined;
			if (!base || (inputs.length && evidence.aborted !== true)) return;
			// Escape can precede consumption of the next input. Preserve it through the drain;
			// a later clean message must not turn that failure into a releasable handback.
			const outcome = windowsSettlement(evidence, evidence.finalAssistant);
			if (!outcome) return;
			if (outcome.state !== "settled") terminalFailure ??= outcome;
			if (!terminalFailure) result = evidence;
			else if (manual && requestId !== base) advance(requestId, terminalFailure.state, terminalFailure.reason);
			return terminalFailure;
		},
		dispose() { disposed = true; cancel(); promptStart(); promptEnd(); dispose(); },
	};
}

// Explicit parent status only. No watcher, background scan or control inferred from a pane label.
export function registerWindowsParentControl(pi: ExtensionAPI, owner: () => string | null | undefined) {
	return pi.events.on(HERDR_CONTROL, data => {
		const request = data as ControlRequest;
		if (typeof request?.respond !== "function") return;
		const read = async () => {
			if (request.action !== "status" || !request.sessionId || request.sessionId !== owner()) return { ok: false, reason: "session" };
			const root = herdrPiRuntimeRoot(getAgentDir()), runs = [];
			for (const entry of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
				if (!entry.isDirectory()) continue;
				const dir = path.join(root, entry.name);
				if (!fs.existsSync(path.join(dir, "control.json"))) continue;
				const launch = readWindowsRecord(dir, "launch.json");
				if (launch.parentSessionId !== request.sessionId || launch.socket !== process.env.HERDR_SOCKET_PATH || launch.runId !== entry.name) continue;
				const hold = readWindowsRecord(dir, "control.json"), identity = recordedHerdrPane(entry.name)?.identity;
				if (!identity || hold.nativeSessionId !== identity.nativeSessionId || hold.runId !== launch.sourceRunId || hold.parentSessionId !== request.sessionId
					|| !publicHerdrTab({ state: "attached", ...identity }) || !["manual", "automatic"].includes(String(hold.state))) return { ok: false, reason: "identity" };
				const receipt = readWindowsRecord(dir, "receipt.json");
				const matched = receipt.parentSessionId === request.sessionId && receipt.nativeSessionId === identity.nativeSessionId
					&& receipt.runId === hold.runId && receipt.requestId === hold.requestId;
				runs.push({ runId: hold.runId, requestId: hold.requestId, paneId: identity.paneId,
					state: matched || hold.state === "manual" ? hold.state : "unknown", requestState: matched ? receipt.state : "unknown" });
			}
			return { ok: true, runs };
		};
		request.respond(read().catch(() => ({ ok: false, reason: "unverified" })));
	});
}
