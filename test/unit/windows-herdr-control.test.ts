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
	let command: Function, contact: Function, aborts = 0;
	let leaf: unknown;
	const ctx = { isIdle: () => true, hasPendingMessages: () => false, abort: () => aborts++, ui: { notify() {}, getEditorText: () => "" },
		sessionManager: { getLeafEntry: () => ({ message: leaf }), getSessionId: () => "native", getSessionFile: () => path.join(root, "native.jsonl") } };
	const emit = (name: string, fields = {}) => handlers.get(name)?.({ type: name, ...fields }, ctx);
	registerBridge({ events: { on(name: string, listener: () => void) { bus.on(name, listener); return () => bus.off(name, listener); } },
		on(name: string, listener: Function) { handlers.set(name, listener); return () => handlers.delete(name); }, registerTool(tool: { name: string; execute: Function }) { if (tool.name === "contact_supervisor") contact = tool.execute; }, getActiveTools: () => ["read"], setActiveTools() {},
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
	return { dir, control, channel, emit, ctx, submitted,
		ask: (signal: AbortSignal) => contact("call-1", { reason: "need_decision", message: "Proceed?" }, signal), setLeaf(message: unknown) { leaf = message; }, execute: (id: string) => command(id, ctx), aborts: () => aborts };
}

test("Windows: viewing is passive; explicit takeover fences a prepared abort and later automatic input", windows, async t => {
	const child = await fixture(t);
	assert.equal((await child.control("status")).state, "automatic");
	assert.equal((await child.control("handback")).ok, false, "no handback before an actual manual hold");
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	await child.channel.prepare("late", "abort", undefined, undefined, undefined, "first");
	assert.equal((await child.control("takeover")).state, "manual");
	await assert.rejects(child.execute("late"));
	assert.equal(child.aborts(), 0);
	assert.equal((await child.channel.prepare("stale", "steer", "do not send")).blocked, true);
	assert.deepEqual(child.emit("input", { source: "extension", text: "late" }), { action: "handled" });
	assert.equal((await child.control("handback", "other")).ok, false);
	assert.equal((await child.control("status")).state, "manual");
});

test("Windows: takeover fences supervisor answers, refusals and errors already in transit without aborting the manual Pi", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	const pending = Promise.withResolvers<string>();
	const acknowledgements: string[] = [];
	child.channel.adopt(frame => {
		if (frame.type === "supervisor-request") pending.resolve(frame.requestId!);
		if (frame.type === "supervisor-answered") acknowledgements.push(frame.requestId!);
	});
	const stop = new AbortController();
	const ask = child.ask(stop.signal);
	void ask.catch(() => {});
	const requestId = await pending.promise;
	await child.control("takeover");
	try {
		for (const extra of [{ refused: true }, { error: "unavailable" }, {}]) {
			child.channel.supervisorDelivered(requestId, { turnId: "first", message: "late", expiresAt: Date.now() + 60_000, ...extra });
		}
		assert.equal((await child.channel.prepare("barrier", "abort")).blocked, true);
		assert.equal(child.aborts(), 0);
		assert.deepEqual(acknowledgements, []);
		assert.equal((await child.control("status")).state, "manual");
		const next = child.ask(stop.signal);
		stop.abort();
		await assert.rejects(next, /manual/u);
	} finally { stop.abort(); }
	await assert.rejects(ask, /cancelled/u);
});

test("Windows: queued guidance remains revocable until its Pi boundary, without dropping interactive input", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	child.ctx.isIdle = () => false;
	await child.channel.prepare("stale", "steer", "previous turn", undefined, undefined, "previous");
	await assert.rejects(child.execute("stale"), /no longer active/u);
	await child.channel.prepare("next", "steer", "live guidance", undefined, undefined, "first");
	await child.execute("next");
	const boundary = { outcome: "completed", context: { pendingMessages: [] } };
	assert.equal(child.emit("turn_end", boundary)?.entries[0].content, "live guidance");
	await child.channel.prepare("waiting", "follow-up", "obsolete", undefined, undefined, "first");
	await child.execute("waiting");
	assert.equal(child.emit("input", { source: "interactive", text: "my task" }), undefined);
	assert.equal((await child.control("status")).state, "manual");
	assert.equal(child.emit("agent_before_settle", boundary), undefined);
	assert.deepEqual(child.submitted, ["task"]);
});

async function attach(child: Awaited<ReturnType<typeof fixture>>) {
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
	await started.promise;
	return { session, commands, attempt };
}

test("Windows: the waiting native runner invalidates the old request immediately and observes actual consumption", windows, async t => {
	const child = await fixture(t);
	const { session, commands, attempt } = await attach(child);
	try {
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
		let starts = 0;
		const unsubscribe = session.subscribe(event => { if (event.type === "turn_start") starts++; });
		child.emit("turn_start");
		child.emit("message_end", { message: { role: "user", content: "replacement" } });
		await child.channel.prepare("barrier2", "abort");
		unsubscribe();
		assert.equal(starts, 1, "the runner must observe the actual start of the replacement turn");
		assert.equal(session.machineEvidence.receipt?.state, "accepted");
		assert.equal(session.machineEvidence.receipt?.requestId, held.requestId);
		assert.ok(session.hasQueuedMessages());
	} finally { await session.dispose(); }
	await assert.rejects(attempt, /unknown/u);
	assert.equal(session.machineEvidence.receipt?.state, "unknown");
	assert.equal(session.machineEvidence.receipt?.acceptanceObserved, true);
});

for (const pending of [true, false]) for (const outcome of ["aborted", "failed", "unknown"] as const) test(`Windows: a manual ${outcome} verdict reaches the attached runner and cannot become a clean handback (pending=${pending})`, windows, async t => {
	const child = await fixture(t);
	const { session, attempt } = await attach(child);
	try {
		child.emit("input", { source: "interactive", text: "replacement" });
		const held = await child.control("status");
		child.emit("message_end", { message: { role: "user", content: "replacement" } });
		const clean = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "not proof" }] };
		child.emit("message_end", { message: outcome === "failed" ? { ...clean, stopReason: "error" } : clean });
		child.ctx.hasPendingMessages = () => pending;
		child.emit("agent_settled", outcome === "unknown" ? {} : { aborted: outcome === "aborted" });
		child.ctx.hasPendingMessages = () => false;
		child.emit("turn_start");
		child.emit("message_end", { message: clean });
		child.setLeaf(clean);
		child.emit("agent_settled", { aborted: false });
		await child.channel.prepare("barrier", "abort");
		const receipt = session.machineEvidence.receipt;
		assert.equal(receipt?.state, outcome);
		assert.equal(receipt?.requestId, held.requestId);
		assert.ok(receipt?.reason);
		await assert.rejects(attempt, /do not redispatch/u);
		assert.equal((await child.control("handback")).reason, "result");
		assert.equal((await child.control("status")).state, "manual");
	} finally { await session.dispose(); }
});

test("Windows: Escape while interactive input is queued cannot be erased by its later clean stop", windows, async t => {
	const child = await fixture(t);
	const { session, attempt } = await attach(child);
	try {
		child.emit("input", { source: "interactive", text: "queued" });
		const held = await child.control("status");
		child.ctx.hasPendingMessages = () => true;
		child.emit("agent_settled", { aborted: true });
		await child.channel.prepare("barrier", "abort");
		assert.equal(session.machineEvidence.receipt?.acceptanceObserved, false);
		child.ctx.hasPendingMessages = () => false;
		child.emit("turn_start");
		child.emit("message_end", { message: { role: "user", content: "queued" } });
		const clean = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "not proof" }] };
		child.emit("message_end", { message: clean });
		child.setLeaf(clean);
		child.emit("agent_settled", { aborted: false });
		await child.channel.prepare("drained", "abort");
		assert.equal(session.machineEvidence.receipt?.state, "aborted");
		assert.equal(session.machineEvidence.receipt?.requestId, held.requestId);
		await assert.rejects(attempt, /aborted.*do not redispatch/u);
		assert.equal((await child.control("handback")).reason, "result");
	} finally { await session.dispose(); }
});

test("Windows: a retained Pi keeps a failed manual receipt instead of promoting a later clean turn", windows, async t => {
	const child = await fixture(t);
	const { session, attempt } = await attach(child);
	const clean = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "original" }] };
	child.emit("message_end", { message: clean });
	child.emit("agent_settled", { aborted: false });
	await attempt;
	assert.equal(session.machineEvidence.receipt?.state, "settled");
	await session.dispose();
	const input = (text: string) => {
		child.emit("input", { source: "interactive", text });
		child.emit("message_end", { message: { role: "user", content: text } });
	};
	const receipt = () => JSON.parse(fs.readFileSync(path.join(child.dir, "receipt.json"), "utf8"));
	input("amend");
	const held = await child.control("status");
	assert.equal(receipt().state, "accepted");
	child.emit("message_end", { message: { ...clean, stopReason: "error", errorMessage: "private provider detail" } });
	child.emit("agent_settled", { aborted: false });
	const failed = receipt();
	assert.equal(failed.state, "failed");
	assert.equal(failed.requestId, held.requestId);
	assert.equal(failed.reason, "provider error");
	assert.doesNotMatch(JSON.stringify(failed), /private provider detail/u);
	input("another");
	child.emit("message_end", { message: clean });
	child.setLeaf(clean);
	child.emit("agent_settled", { aborted: false });
	assert.deepEqual(receipt(), failed);
	assert.equal((await child.control("handback")).ok, false);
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
	await child.channel.prepare("delayed", "follow-up", "obsolete", undefined, undefined, "first");
	child.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "original" }] } });
	child.emit("agent_settled", { aborted: false });
	await assert.rejects(child.execute("delayed"));
	assert.equal((await child.channel.prepare("expired", "abort")).blocked, true);
	assert.deepEqual(child.submitted, ["task"]);
});

test("Windows: manual settlement requires this turn's explicit Pi verdict and clean final text before checking identity", windows, async t => {
	const child = await fixture(t);
	await child.channel.prepare("first", "prompt", "task");
	await child.execute("first");
	await child.control("takeover");
	const text = { type: "text", text: "actual result" };
	const message = { role: "assistant", stopReason: "stop", content: [text] };
	const finish = (answer: object, verdict: object) => {
		child.emit("message_end", { message: answer });
		child.setLeaf(answer);
		child.emit("agent_settled", verdict);
	};
	finish(message, { aborted: false });
	assert.equal((await child.control("handback")).reason, "identity");
	child.emit("turn_start");
	assert.equal((await child.control("handback")).reason, "result", "a new turn invalidates the clean stop before its first message");
	finish({ ...message, content: [text, { type: "toolCall", name: "read" }] }, { aborted: false });
	assert.equal((await child.control("handback")).reason, "result");
	finish(message, {});
	assert.equal((await child.control("handback")).reason, "result");
	finish(message, { aborted: true });
	assert.equal((await child.control("handback")).reason, "result");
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
