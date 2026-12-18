import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import registerBridge from "../../src/extension/herdr-pi-bridge.ts";
import { BridgeChannel, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { createWindowsRuntime, windowsBridgePath } from "../../src/runs/shared/windows-herdr.ts";

const windows = { skip: process.platform !== "win32" };
// Real authenticated Windows bridge. Only the Pi extension host is substituted here.
async function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "manual-"));
	const original = { ...process.env };
	t.after(() => {
		for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
		Object.assign(process.env, original);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const runId = "bridge_manual", socket = path.join(root, "herdr.sock"), marker = "1:1234";
	Object.assign(process.env, { PI_CODING_AGENT_DIR: root, PI_SUBAGENTS_HERDR_RUN_ID: runId, HERDR_SOCKET_PATH: socket,
		HERDR_WORKSPACE_ID: "w1", HERDR_TAB_ID: "w1:t2", HERDR_PANE_ID: "w1:p2" });
	const dir = process.env.PI_SUBAGENTS_HERDR_RUNTIME_DIR = await createWindowsRuntime(runId);
	fs.writeFileSync(socket, marker);
	fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ runId, sourceRunId: "task1", parentSessionId: "parent", workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2", socket, marker }));
	const bus = new EventEmitter(), handlers = new Map<string, Function>();
	const submitted: string[] = [];
	let command: Function, aborts = 0;
	let leaf: unknown;
	const ctx = { isIdle: () => true, hasPendingMessages: () => false, abort: () => aborts++, ui: { notify() {}, getEditorText: () => "" },
		sessionManager: { getLeafEntry: () => ({ message: leaf }), getSessionId: () => "native", getSessionFile: () => path.join(root, "native.jsonl") } };
	const emit = (name: string, fields = {}) => handlers.get(name)?.({ type: name, ...fields }, ctx);
	registerBridge({ events: { on(name: string, listener: () => void) { bus.on(name, listener); return () => bus.off(name, listener); } },
		on(name: string, listener: Function) { handlers.set(name, listener); return () => handlers.delete(name); }, registerTool() {}, getActiveTools: () => ["read"], setActiveTools() {},
		registerCommand(_name: string, value: { handler: Function }) { command = value.handler; }, sendUserMessage(text: string) { submitted.push(text); },
	} as never);
	await emit("session_start");
	const channel = new BridgeChannel(windowsBridgePath(dir, runId), runId);
	t.after(() => { channel.close(); emit("session_shutdown"); });
	const ready = new Promise<void>(resolve => channel.adopt(frame => { if (frame.type === "ready") resolve(); }));
	channel.authenticate(dir);
	await Promise.race([ready, channel.failure]);
	await Promise.race([channel.configure({ agent: "worker", toolCeiling: ["read"] }), channel.failure]);
	const control = async (action: string, sessionId = "native") => {
		let answer: Promise<{ok: boolean; state: string; reason?: string; requestId?: string}> | undefined;
		bus.emit("pi-subagents:herdr-control:v1", { action, sessionId, respond(promise: typeof answer) { answer = promise; } });
		assert.ok(answer, "native control must acknowledge the host synchronously");
		return answer;
	};
	return { dir, control, channel, emit, ctx, submitted, setLeaf(message: unknown) { leaf = message; }, execute: (id: string) => command(id, ctx), aborts: () => aborts };
}

test("Windows: viewing is passive; explicit takeover fences a prepared abort and later automatic input", windows, async t => {
	const child = await fixture(t);
	assert.equal((await child.control("status")).state, "automatic");
	assert.equal((await child.control("handback")).ok, false, "no handback before an actual manual hold");
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	await child.channel.prepare("late", "abort");
	assert.equal((await child.control("takeover")).state, "manual");
	await assert.rejects(child.execute("late"));
	assert.equal(child.aborts(), 0);
	assert.equal((await child.channel.prepare("stale", "steer", "do not send")).blocked, true);
	assert.deepEqual(child.emit("input", { source: "extension", text: "late" }), { action: "handled" });
	assert.equal((await child.control("handback", "other")).ok, false);
	assert.equal((await child.control("status")).state, "manual");
});

test("Windows: queued guidance remains revocable until its Pi boundary, without dropping interactive input", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	child.ctx.isIdle = () => false;
	await child.channel.prepare("next", "steer", "live guidance");
	await child.execute("next");
	const boundary = { outcome: "completed", context: { pendingMessages: [] } };
	assert.equal(child.emit("turn_end", boundary)?.entries[0].content, "live guidance");
	await child.channel.prepare("waiting", "follow-up", "obsolete");
	await child.execute("waiting");
	assert.equal(child.emit("input", { source: "interactive", text: "my task" }), undefined);
	assert.equal((await child.control("status")).state, "manual");
	assert.equal(child.emit("agent_before_settle", boundary), undefined);
	assert.deepEqual(child.submitted, ["task"]);
});

test("Windows: the waiting native runner invalidates the old request immediately and observes actual consumption", windows, async t => {
	const child = await fixture(t);
	const started = Promise.withResolvers<void>();
	const commands: string[] = [];
	const owner = {
		identity: { parentSessionId: "parent", nativeSessionId: "native", runtimeDir: child.dir }, access: { windowsLocal: true }, machine: { provider: "herdr" },
		host: { async prompt(_connection: unknown, _identity: unknown, text: string) {
			commands.push(text);
			await child.execute(text.split(" ")[1]!);
			started.resolve();
		} }, async cleanup() {},
	};
	const session = new HerdrPiSession(owner as never, { async close() {} }, child.channel, undefined, undefined, { runId: "task1" } as never);
	const attempt = session.prompt("original");
	void attempt.catch(() => {});
	try {
		await started.promise;
		child.emit("input", { source: "interactive", text: "replacement" });
		const held = await child.control("status");
		// A round trip orders assertions after the child-to-parent frames without sleeping.
		await child.channel.prepare("barrier", "abort");
		assert.equal(session.machineEvidence.receipt?.requestId, held.requestId);
		assert.equal(session.machineEvidence.receipt?.state, "submitted");
		assert.equal(session.machineEvidence.receipt?.acceptanceObserved, false);
		await assert.rejects(session.followUp("late"), /manual/u);
		assert.equal(commands.length, 1);
		child.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "old" }] } });
		child.emit("agent_settled", { aborted: false });
		assert.equal((await child.control("handback")).ok, false);
		child.emit("message_end", { message: { role: "user", content: "replacement" } });
		await child.channel.prepare("barrier2", "abort");
		assert.equal(session.machineEvidence.receipt?.state, "accepted");
		assert.equal(session.machineEvidence.receipt?.requestId, held.requestId);
		assert.ok(session.hasQueuedMessages());
	} finally { await session.dispose(); }
	await assert.rejects(attempt, /unknown/u);
	assert.equal(session.machineEvidence.receipt?.state, "unknown");
	assert.equal(session.machineEvidence.receipt?.acceptanceObserved, true);
});

test("Windows: an extension's automatic input cannot enter an irrevocable Pi queue ahead of takeover", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	child.ctx.isIdle = () => false;
	const automatic = { source: "extension", streamingBehavior: "followUp", text: "automatic" };
	const image = { type: "image", mimeType: "image/png", data: "AA==" };
	child.emit("input", { ...automatic, images: [image] });
	assert.deepEqual(child.emit("agent_before_settle", { outcome: "completed" })?.entries[0].content, [{ type: "text", text: "automatic" }, image]);
	assert.deepEqual(child.emit("input", automatic), { action: "handled" });
	await child.control("takeover");
	assert.equal(child.emit("agent_before_settle", { outcome: "completed" }), undefined);
	assert.deepEqual(child.emit("input", { ...automatic, source: "rpc" }), { action: "handled" });
	assert.equal(child.emit("input", { ...automatic, source: "interactive" }), undefined);
});

test("Windows: an automatic control cannot escape the request it was prepared for", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	await child.channel.prepare("delayed", "follow-up", "obsolete");
	child.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "original" }] } });
	child.emit("agent_settled", { aborted: false });
	await assert.rejects(child.execute("delayed"));
	assert.equal((await child.channel.prepare("expired", "abort")).blocked, true);
	assert.deepEqual(child.submitted, ["task"]);
});

test("Windows: idle alone does not authorize handback with an open UI prompt, a draft or a replaced result", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	await child.control("takeover");
	const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "actual result" }] };
	child.emit("message_end", { message });
	child.setLeaf(message);
	child.emit("agent_settled", { aborted: false });
	child.emit("ui_prompt_start");
	assert.equal((await child.control("handback")).reason, "busy");
	child.emit("ui_prompt_end");
	child.ctx.ui.getEditorText = () => "unsent";
	assert.equal((await child.control("handback")).reason, "draft");
	child.ctx.ui.getEditorText = () => "";
	child.ctx.hasPendingMessages = () => true;
	assert.equal((await child.control("handback")).reason, "queue");
	child.ctx.hasPendingMessages = () => false;
	assert.equal((await child.control("handback")).reason, "identity", "without a bound parent process the Tab must remain held");
	child.setLeaf({ ...message, content: [] });
	assert.equal((await child.control("handback")).reason, "result");
	child.ctx.sessionManager.getSessionId = () => "fork";
	assert.equal((await child.control("handback")).reason, "session");
});
