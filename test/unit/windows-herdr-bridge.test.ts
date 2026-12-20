import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { herdrPaneHost, type HerdrPlacedRunOwner } from "../../src/runs/shared/herdr-pane-host.ts";
import { HERDR_PI_PROTOCOL, type HerdrPiFrame } from "../../src/runs/shared/herdr-pi-protocol.ts";
import { createWindowsRuntime, verifyWindowsBridge, windowsBridgePath, windowsBridgeSecret } from "../../src/runs/shared/windows-herdr.ts";
import { BridgeChannel, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { HerdrTransportError } from "../../src/runs/shared/herdr-connection.ts";
import { createNativeSupervisorChannel } from "../../src/intercom/native-supervisor-channel.ts";
import { currentCompletionOwnerId } from "../../src/shared/completion-owner.ts";
import { currentRecordedPid } from "../../src/runs/background/boot-id.ts";

const runtime = { runId: "parent-run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const assistant = { role: "assistant", content: [{ type: "text", text: "this turn" }], stopReason: "stop" };

// Exercise the native session and receipt writer, substituting just the control and bridge transports.
function fixture(t: TestContext, deliver: (send: (type: string, fields?: object) => void) => void, windowsLocal = true, supervisor = true) {
	const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-"));
	t.after(() => fs.rmSync(runtimeDir, { force: true, recursive: true }));
	const identity = { parentSessionId: "parent", nativeSessionId: "native", runtimeDir, runId: "bridge_run" };
	let listener: (frame: HerdrPiFrame) => void, requestId: string, cursor = 0;
	const deliveries: { id: string; answer: Record<string, unknown> }[] = [];
	const handbacks: string[] = [];
	const bridge = {
		handbackAccepted(id: string) { handbacks.push(id); },
		supervisorDelivered(id: string, answer: Record<string, unknown>) { deliveries.push({ id, answer }); },
		failure: new Promise<never>(() => {}),
		adopt(fn: typeof listener) { listener = fn; return []; },
		async prepare(id: string) { requestId = id; return { nativeSessionId: "native" }; },
		close() {},
	} as unknown as BridgeChannel;
	const prompts: string[] = [];
	const owner = {
		identity, machine: { provider: "herdr" }, ...(windowsLocal ? { access: { windowsLocal } } : {}),
		host: { async prompt(_connection: unknown, _identity: unknown, command: string) {
			prompts.push(command);
			deliver((type, fields) => listener({ type, protocol: HERDR_PI_PROTOCOL, runId: identity.runId, nativeSessionId: "native", requestId, cursor: ++cursor, ...fields }));
		} },
		async cleanup() {},
	} as unknown as HerdrPlacedRunOwner;
	const session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, supervisor ? { ...runtime, supervisorChannelDir: path.join(runtimeDir, "channel"), orchestratorSessionId: "parent" } : runtime);
	t.after(() => session.dispose());
	return { session, prompts, deliveries, handbacks, receipt: () => JSON.parse(fs.readFileSync(path.join(runtimeDir, "receipt.json"), "utf8")) };
}

test("Windows: a second task cannot create its Tab between the first shell and agent.start", { skip: process.platform !== "win32" }, async t => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tabs-"));
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const windowsParent = { marker: "server", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", terminalId: "term_1", sessionId: "parent", sessionFile: null };
	const pane = (i: number) => ({ workspace_id: "w1", tab_id: `w1:t${i}`, pane_id: `w1:p${i}`, terminal_id: `term_${i}` });
	const parent = { ...pane(1), agent: "pi", agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: "parent" } };
	const order: string[] = [];
	const launch = (i: number, onPane: () => Promise<void>) => {
		const client = { async call(method: string, params: Record<string, unknown>) {
			if (method === "session.snapshot") return { type: "session_snapshot", snapshot: {
				version: "0.9.5", protocol: 22, workspaces: [parent], tabs: [parent], panes: [parent], agents: [parent],
			} };
			order.push(`${i}:${method}`);
			if (method === "tab.create") return { type: "tab_created", tab: pane(i), root_pane: pane(i) };
			assert.equal(method, "agent.start");
			assert.equal(params.pane_id, pane(i).pane_id);
			return { type: "agent_started", agent: pane(i) };
		} };
		return herdrPaneHost.launch({ client } as Parameters<typeof herdrPaneHost.launch>[0], {
			provider: "herdr", id: "local", socket: "test", cwd: path.join(root, `task-${i}`), windowsParent,
			taskCheckout: { branch: `writer-${i}`, baseCommit: "a".repeat(40) },
		}, `run-${i}`, root, { name: `pi-${i}`, kind: "pi", args: [] }, onPane);
	};
	let second: ReturnType<typeof launch> | undefined;
	await launch(2, async () => {
		second = launch(3, async () => {});
		await new Promise<void>(resolve => setImmediate(resolve)); // first pane subscription in flight
	});
	await second;
	assert.deepEqual(order, ["2:tab.create", "2:agent.start", "3:tab.create", "3:agent.start"]);
});

test("Windows: a launch record can precede a rejected agent.start without any prompt or second start", { skip: process.platform !== "win32" }, async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-order-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
	const windowsParent = { marker: "fixture", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", terminalId: "term_1", sessionId: "parent", sessionFile: null };
	const parent = { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", terminal_id: "term_1", agent: "pi", agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: "parent" } };
	const child = { workspace_id: "w1", tab_id: "w1:t2", pane_id: "w1:p2", terminal_id: "term_2" };
	const calls: string[] = [];
	const client = { async call(method: string) {
		calls.push(method);
		if (method === "session.snapshot") return { type: "session_snapshot", snapshot: {
			version: "0.9.5", protocol: 22, workspaces: [parent], tabs: [parent], panes: [parent], agents: [parent],
		} };
		if (method === "tab.create") return { type: "tab_created", tab: child, root_pane: child };
		throw new Error("start refused");
	} };
	await assert.rejects(herdrPaneHost.launch({ client } as Parameters<typeof herdrPaneHost.launch>[0], {
		provider: "herdr", id: "local", socket: "fixture", cwd: root, windowsParent,
	}, "run", root, { name: "pi-child", kind: "pi", args: [] }, async owned => {
		assert.equal(owned.terminalId, child.terminal_id);
		calls.push("record launch");
	}), /start refused/u);
	assert.deepEqual(calls, ["session.snapshot", "tab.create", "record launch", "agent.start"]);
});

test("Windows: isolated startup probe distinguishes pre-observer exit from manifest publication without printing inputs", async () => {
	const { startupProbe } = await import("../support/windows-herdr-startup.ts");
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "startup trace-")));
	const cli = path.join(root, "fixture.cjs"), agent = path.join(root, "private-agent");
	const id = "test_child_1", dir = path.join(agent, "pi-subagents", "herdr-runs", id);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(cli, "// No Pi, shell, host, bridge, permissions or timers.\n");
	const { preload, trace } = startupProbe(root, cli, agent);
	const run = () => execFileSync(process.execPath, ["--require", preload, cli, "private input"], { cwd: root, env: {
		SystemRoot: process.env.SystemRoot, PI_SUBAGENTS_HERDR_BRIDGE: "1", PI_SUBAGENTS_HERDR_RUN_ID: id,
		PI_SUBAGENTS_HERDR_RUNTIME_DIR: dir, HERDR_PANE_ID: "w1:p2", SECRET: "must not appear",
	} });
	run();
	fs.writeFileSync(path.join(dir, "manifest.json"), "not a real manifest; presence alone is not authentication");
	run();
	const raw = fs.readFileSync(trace, "utf8");
	assert.doesNotMatch(raw, /private|must not appear|manifest\.json|not a real|fixture\.cjs/iu);
	const events = raw.trim().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(events.map(e => [e.stage, e.manifest]), [["node", false], ["exit", false], ["node", true], ["exit", true]]);
	assert.ok(events.every(e => e.cli && e.bridge && e.runtime && e.pane === "w1:p2" && e.pid > 0 && e.at > 0));
});

test("Windows: the native session exposes lettered Tab and Pane handles only for its own workspace", t => {
	const { session } = fixture(t, () => {});
	const handles = { workspaceId: "wJ", tabId: "wJ:tA", paneId: "wJ:pB0", terminalId: "term_662e8c241fd4a2" };
	session.identity = { ...session.identity, ...handles };
	assert.deepEqual(session.herdrTab, { state: "attached", ...handles });
	session.identity = { ...session.identity, tabId: "wK:tA" };
	assert.equal(session.herdrTab, undefined);
	session.identity = { ...session.identity, ...handles, paneId: "wJ0:pB0" };
	assert.equal(session.herdrTab, undefined);
});

test("Windows: reject an impostor on the expected pipe without disclosing the private run key", { skip: process.platform !== "win32" }, async t => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-private-"));
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const runId = "bridge_run", dir = await createWindowsRuntime(runId);
	const pipe = windowsBridgePath(dir, runId), secret = windowsBridgeSecret(dir, runId);
	let exposed = false, adopted = false;
	const server = net.createServer(socket => {
		socket.on("error", () => {});
		socket.once("data", chunk => {
			exposed = chunk.toString().includes(secret);
			socket.end(JSON.stringify({ type: "ready", runId, protocol: HERDR_PI_PROTOCOL }) + "\n");
		});
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(pipe, resolve));
	t.after(() => server.close());
	await verifyWindowsBridge(runId, pipe, process.pid, true);
	const manifest = path.join(dir, "manifest.json");
	fs.writeFileSync(manifest, "{}");
	await verifyWindowsBridge(runId, pipe, process.pid);
	await assert.rejects(verifyWindowsBridge(runId, pipe, process.pid + 1), /Cannot verify Windows/u);
	const channel = new BridgeChannel(pipe, runId);
	t.after(() => channel.close());
	channel.adopt(() => { adopted = true; });
	channel.authenticate(dir);
	await assert.rejects(channel.failure);
	assert.equal(exposed, false, "the private key must never cross the pipe");
	assert.equal(adopted, false, "do not trust ready before authentication");
	// Widen access on a disposable, empty manifest only, never on the real key or its directory.
	execFileSync(path.join(process.env.SystemRoot!, "System32", "icacls.exe"), [manifest, "/grant", "*S-1-1-0:R"]);
	await assert.rejects(verifyWindowsBridge(runId, pipe, process.pid), /Cannot verify Windows/u);
});

test("Windows: a task writer leaves the delivery receipt exactly equal to the native result and keeps recovery evidence private", async t => {
	const finalGit = { head: "b".repeat(40), branch: "writer", dirty: false };
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant, finalGit });
	});
	const dir = fs.realpathSync.native(session.identity.runtimeDir);
	const sessionFile = path.join(dir, "session.jsonl");
	fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ runId: session.identity.runId, sourceRunId: runtime.runId,
		parentSessionId: session.identity.parentSessionId, launcherId: currentCompletionOwnerId(), launcherProcess: currentRecordedPid() }));
	fs.writeFileSync(sessionFile, [JSON.stringify({ type: "session", id: "native", cwd: dir }), JSON.stringify({ type: "message", message: assistant }), ""].join("\n"));
	Object.assign(session.identity, { runtimeDir: dir, sessionFile, cwd: dir, writerPid: process.pid, runnerPid: null, machineId: "local" });
	Object.assign(session.owner.machine, { id: "local", cwd: dir, windowsParent: { sessionId: "parent" }, taskCheckout: {
		branch: "writer", baseCommit: "a".repeat(40), grant: { writerId: "private-grant", checkoutId: "private-checkout", spec: "s1", task: "api" },
	} });
	await session.prompt("private-task");
	assert.equal(receipt().state, "settled");
	assert.deepEqual(receipt(), session.machineEvidence.receipt, "delivery and recovery compare the whole receipt");
	assert.deepEqual(session.machineEvidence.final, finalGit);
	assert.doesNotMatch(JSON.stringify(session.machineEvidence), /transcript|private-|writerPid|checkoutId|session\.jsonl|launcherId|launcherProcess/u);
	assert.ok(fs.statSync(path.join(dir, "task-recovery.json")).size > 0);
});

test("Windows: ignore stale and premature delivery; require this request's acceptance and drained queue", async t => {
	const { session, receipt } = fixture(t, send => {
		const message = { type: "message_end", message: assistant };
		const end = { idle: true, pending: false, aborted: false, finalAssistant: assistant };
		assert.equal(receipt().state, "submitted");
		send("event", { event: message });
		send("settled", end);
		send("accepted", { operation: "steer" });
		assert.equal(receipt().state, "submitted");
		send("accepted", { operation: "prompt" });
		send("event", { requestId: "old", event: message });
		send("settled", { requestId: "old", ...end });
		assert.equal(session.messages.length, 0);
		send("event", { event: message });
		send("settled", { ...end, pending: true });
		assert.equal(receipt().state, "accepted");
		assert.ok(session.hasQueuedMessages());
		send("settled", end);
		send("event", { event: message });
	});
	await session.prompt("private-task");
	assert.equal(receipt().state, "settled");
	assert.equal(session.messages.length, 1);
	assert.equal(session.hasQueuedMessages(), false);
	assert.doesNotMatch(JSON.stringify(receipt()), /private-task|this turn/u);
});

function parentChannel(t: TestContext, dir: string) {
	const notices: string[] = [];
	const channel = createNativeSupervisorChannel({ sendMessage: ({ content }: { content: string }) => notices.push(content) } as never,
		{ supervisorOwnerSessionId: "parent", currentSessionId: "parent.jsonl", asyncJobs: new Map(),
			foregroundControls: new Map([[runtime.runId, { runId: runtime.runId, sessionId: "parent.jsonl" }]]) } as never,
		{ getChannelDirs: () => ({ dirs: [dir] }) });
	t.after(() => channel.dispose());
	return { action: channel.runParentAction, notices };
}

const question = { reason: "need_decision", message: "Which checkout?", requestId: "sup_current", toolCallId: "ask_1", expectsReply: true };

test("Windows: an unreachable supervisor cannot silently discard a blocking question", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	}, true, false);
	await assert.rejects(session.prompt("task"), /supervisor unavailable.*unknown.*do not redispatch/iu);
	assert.equal(receipt().state, "unknown");
});

test("Windows: the parent sees only this accepted prompt's question; an unanswered ask holds settlement", async t => {
	const asked = Promise.withResolvers<void>();
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, requestId: "sup_stale", turnId: "previous" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
		asked.resolve();
	});
	const { action, notices } = parentChannel(t, session.supervisorDir!);
	const attempt = session.prompt("task");
	await asked.promise;
	const pending = await action({ action: "pending" });
	assert.deepEqual(pending.details.pending?.map(p => p.id), [question.requestId]);
	assert.match(notices[0]!, /parent-run.*worker.*Which checkout/su);
	assert.ok(notices[0]!.includes(receipt().requestId));
	await assert.rejects(action({ action: "reply", to: "worker", message: "untargeted answer" }), /replyTo/u);
	await assert.rejects(action({ action: "reply", replyTo: "sup_stale", message: "late answer" }), /No pending/u);
	assert.equal(receipt().state, "waiting");
	assert.equal(receipt().supervisorRequestId, question.requestId);
	assert.ok(session.hasQueuedMessages());
	await session.dispose();
	await assert.rejects(attempt, /unknown/u);
	await assert.rejects(action({ action: "reply", replyTo: question.requestId, message: "late" }), /withdrawn|no pending/iu);
});

test("Windows: only a live, matching native reply reaches the waiting child, once, before continuation", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, receipt, deliveries, prompts } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		ready.resolve(send);
	});
	const { action } = parentChannel(t, session.supervisorDir!);
	const attempt = session.prompt("task");
	const send = await ready.promise, turnId = receipt().requestId;
	await action({ action: "reply", replyTo: question.requestId, message: "use checkout A" });
	const file = path.join(session.supervisorDir!, "replies", `${question.requestId}.json`);
	const valid = JSON.parse(fs.readFileSync(file, "utf8"));
	for (const invalid of [{ turnId: "old" }, { runId: "other" }, { nativeSessionId: "other" }, { orchestratorSessionId: "other" }, { requestId: "sup_other" }, { createdAt: 1 }, { expiresAt: Date.now() - 1 }]) {
		fs.writeFileSync(file, JSON.stringify({ ...valid, ...invalid }));
		t.mock.timers.tick(100);
		assert.equal(deliveries.length, 0);
		assert.equal(receipt().state, "waiting");
	}
	fs.writeFileSync(file, JSON.stringify(valid));
	t.mock.timers.tick(150);
	assert.equal(deliveries.length, 1);
	assert.equal(deliveries[0]!.id, question.requestId);
	assert.equal(deliveries[0]!.answer.turnId, turnId);
	assert.equal(deliveries[0]!.answer.message, "use checkout A");
	send("supervisor-answered", { requestId: question.requestId, turnId: "old" });
	assert.equal(receipt().state, "waiting");
	send("supervisor-answered", { requestId: question.requestId, turnId });
	assert.equal(receipt().state, "accepted");
	send("supervisor-request", { ...question, turnId });
	assert.deepEqual((await action({ action: "pending" })).details.pending, [], "a duplicate notice must not reopen an answered ask");
	assert.equal(receipt().state, "accepted");
	send("event", { event: { type: "message_end", message: assistant } });
	send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	await attempt;
	assert.equal(receipt().state, "settled");
	assert.equal(prompts.length, 1);
});

test("Windows: a manual hold withdraws the question even without a new turn and fences late decisions", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, receipt, deliveries } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		ready.resolve(send);
	});
	const { action } = parentChannel(t, session.supervisorDir!);
	const attempt = assert.rejects(session.prompt("task"), /unknown/u);
	const send = await ready.promise, turnId = receipt().requestId;
	send("supervisor-request", { ...question, requestId: "sup_pending", turnId });
	const waiting = receipt();
	await action({ action: "reply", replyTo: question.requestId, message: '{"decision":"deny"}' });
	send("manual", { latest: turnId });
	t.mock.timers.tick(150);
	send("supervisor-answered", { requestId: question.requestId, turnId });
	send("supervisor-request", { ...question, requestId: "sup_late", turnId });
	assert.equal(deliveries.length, 0);
	assert.deepEqual((await action({ action: "pending" })).details.pending, []);
	assert.deepEqual(receipt(), waiting);
	assert.ok(session.hasQueuedMessages());
	await session.dispose();
	await attempt;
});

test("Windows: a reply arriving after read-only recovery cannot continue a waiting child", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const ready = Promise.withResolvers<void>();
	const { session, receipt, deliveries, prompts } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		ready.resolve();
	});
	const { action } = parentChannel(t, session.supervisorDir!);
	const attempt = assert.rejects(session.prompt("task"), /unknown/iu);
	await ready.promise;
	session.armReconnect(async () => {});
	await session.reconnect();
	await action({ action: "reply", replyTo: question.requestId, message: "late answer" });
	t.mock.timers.tick(150);
	assert.equal(deliveries.length, 0);
	assert.equal(prompts.length, 1);
	assert.equal(receipt().state, "waiting");
	await session.dispose();
	await attempt;
});

test("Windows: a denial acknowledged before takeover cannot be replaced by a clean manual handback", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, receipt, deliveries, handbacks } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		ready.resolve(send);
	});
	const { action } = parentChannel(t, session.supervisorDir!);
	const attempt = assert.rejects(session.prompt("task"), /refused.*do not redispatch/u);
	const send = await ready.promise, turnId = receipt().requestId, latest = `manual_${"c".repeat(24)}`;
	await action({ action: "reply", replyTo: question.requestId, message: '{"decision":"deny"}' });
	t.mock.timers.tick(100);
	assert.equal(deliveries[0]?.answer.refused, true);
	send("supervisor-answered", { requestId: question.requestId, turnId });
	send("manual", { latest });
	send("event", { latest, consumed: true, event: { type: "message_end", message: { role: "user", content: "replacement" } } });
	send("event", { latest, event: { type: "message_end", message: assistant } });
	send("settled", { handback: latest, idle: true, pending: false, aborted: false, finalAssistant: assistant });
	await attempt;
	assert.equal(receipt().state, "refused");
	assert.equal(receipt().supervisorRequestId, question.requestId);
	assert.deepEqual(handbacks, []);
});

test("Windows: an acknowledged answer cannot turn pre-decision output into a delivery", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, receipt, deliveries } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		send("event", { event: { type: "message_end", message: assistant } });
		ready.resolve(send);
	});
	const attempt = session.prompt("task");
	const send = await ready.promise, turnId = receipt().requestId;
	await parentChannel(t, session.supervisorDir!).action({ action: "reply", replyTo: question.requestId, message: "proceed" });
	t.mock.timers.tick(50);
	assert.equal(deliveries.length, 1);
	send("supervisor-answered", { requestId: question.requestId, turnId });
	send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	await assert.rejects(attempt, /result unknown/u);
	assert.equal(receipt().state, "unknown");
});

test("Windows: an expired answer cannot resume the child or leave a paused run waiting forever", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const asked = Promise.withResolvers<void>();
	const { session, receipt, deliveries, prompts } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		asked.resolve();
	});
	const { action } = parentChannel(t, session.supervisorDir!);
	const attempt = session.prompt("task");
	await asked.promise;
	await action({ action: "reply", replyTo: question.requestId, message: "stale approval" });
	t.mock.timers.setTime(Date.now() + 11 * 60_000);
	t.mock.timers.tick(50);
	assert.equal(deliveries.length, 0);
	assert.equal(session.hasQueuedMessages(), false);
	await assert.rejects(attempt, /expired.*unknown.*do not redispatch/u);
	assert.equal(receipt().state, "unknown");
	assert.equal(receipt().supervisorRequestId, question.requestId);
	assert.equal(prompts.length, 1);
});

test("Windows: a queued continuation cannot reuse the previous turn's clean stop", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("event", { event: { type: "agent_end", willRetry: true } });
		send("settled", { idle: true, pending: true, finalAssistant: assistant });
		assert.ok(session.hasQueuedMessages());
		send("event", { event: { type: "turn_start" } });
		send("event", { event: { type: "message_end", message: { role: "user", content: "follow up" } } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	});
	await assert.rejects(session.prompt("task"), /result unknown/u);
	assert.equal(receipt().state, "unknown");
});

test("Windows: a second prompt cannot supersede the accepted request while a decision is outstanding", async t => {
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, prompts, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		if (prompts.length > 1) {
			send("settled", { idle: true, pending: false, aborted: true });
			return;
		}
		send("supervisor-request", { ...question, turnId: receipt().requestId });
		ready.resolve(send);
	});
	const attempt = session.prompt("task");
	const send = await ready.promise, first = receipt();
	await assert.rejects(session.prompt("duplicate"), /active.*do not redispatch/u);
	assert.equal(prompts.length, 1);
	assert.deepEqual(receipt(), first);
	send("settled", { idle: true, pending: false, aborted: true });
	await assert.rejects(attempt, /aborted/u);
});

test("Windows: a blocked abort and obsolete settlement cannot poison a verified manual handback", async t => {
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, prompts, receipt, handbacks } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		ready.resolve(send);
	});
	const attempt = session.prompt("task");
	void attempt.catch(() => {});
	const send = await ready.promise, old = `manual_${"a".repeat(24)}`, latest = `manual_${"b".repeat(24)}`;
	send("manual", { latest: old });
	send("manual", { latest });
	// Even if a stale hold is replayed with a fresh cursor it cannot make its turn current again.
	send("manual", { latest: old });
	send("event", { latest: old, consumed: true, event: { type: "message_end", message: { role: "user", content: "old" } } });
	assert.equal(receipt().requestId, latest);
	assert.equal(receipt().state, "submitted");
	await assert.rejects(session.abort(), /manual/u);
	assert.equal(prompts.length, 1);
	const end = { idle: true, pending: false, aborted: false, finalAssistant: assistant };
	send("event", { latest, consumed: true, event: { type: "message_end", message: { role: "user", content: "latest" } } });
	send("event", { latest, event: { type: "message_end", message: assistant } });
	send("settled", { ...end, handback: old, aborted: true });
	send("settled", { ...end, aborted: true });
	send("settled", { ...end, latest });
	assert.deepEqual(handbacks, []);
	assert.equal(receipt().state, "accepted");
	send("settled", { ...end, handback: latest });
	send("settled", { ...end, handback: latest });
	await attempt;
	assert.equal(receipt().requestId, latest);
	assert.equal(receipt().state, "settled");
	assert.deepEqual(handbacks, [latest]);
});

test("Windows: a delayed automatic turn start cannot erase the manual answer before handback", async t => {
	const latest = `manual_${"f".repeat(24)}`;
	const { session, receipt, handbacks } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("manual", { latest });
		send("event", { latest, consumed: true, event: { type: "message_end", message: { role: "user", content: "replacement" } } });
		send("event", { latest, event: { type: "message_end", message: assistant } });
		send("event", { event: { type: "turn_start" } });
		send("settled", { handback: latest, idle: true, pending: false, aborted: false, finalAssistant: assistant });
	});
	await session.prompt("task");
	assert.equal(receipt().state, "settled");
	assert.deepEqual(handbacks, [latest]);
});

test("Windows: a denied read-only abort cannot invalidate the original accepted turn", async t => {
	const ready = Promise.withResolvers<(type: string, fields?: object) => void>();
	const { session, prompts, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		ready.resolve(send);
	});
	const attempt = session.prompt("task");
	const send = await ready.promise;
	session.armReconnect(async () => {});
	await session.reconnect();
	await assert.rejects(session.abort(), /read-only/u);
	send("event", { event: { type: "message_end", message: assistant } });
	send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	await attempt;
	assert.equal(receipt().state, "settled");
	assert.equal(prompts.length, 1);
});

test("Windows: a late stop cannot target the retained Pi after the delegated turn", async t => {
	const { session, prompts, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	});
	await session.prompt("task");
	const delivered = receipt();
	await session.abort();
	assert.equal(prompts.length, 1);
	assert.deepEqual(receipt(), delivered);
});

test("Windows: queued work cannot turn a confirmed abort into a later success", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("settled", { idle: true, pending: true, aborted: true });
		assert.ok(session.hasQueuedMessages());
		send("event", { event: { type: "turn_start" } });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: assistant });
	});
	await assert.rejects(session.prompt("task"), /aborted.*do not redispatch/u);
	assert.equal(receipt().state, "aborted");
});

test("Windows: Pi's aborted settlement overrides an apparently successful final message", async t => {
	const { session, receipt, prompts } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: true, finalAssistant: assistant, finalGit: { dirty: true } });
	});
	await assert.rejects(session.prompt("task"), /aborted.*Tab.*do not redispatch/u);
	assert.equal(receipt().state, "aborted");
	assert.equal(session.machineEvidence.final?.dirty, true);
	assert.equal(prompts.length, 1);
});

test("Windows: only a clean final text stop proves delivery, not a stopped tool turn or a provider error", async t => {
	for (const [stopReason, state] of [["error", "failed"], ["aborted", "aborted"], ["length", "failed"], ["toolUse", "unknown"], [undefined, "unknown"]]) {
		const message = { ...assistant, stopReason };
		const { session, receipt } = fixture(t, send => {
			send("accepted", { operation: "prompt" });
			send("event", { event: { type: "message_end", message } });
			send("settled", { idle: true, pending: false, aborted: false, finalAssistant: message });
		});
		await assert.rejects(session.prompt("task"), new RegExp(`${state}.*Tab.*do not redispatch`, "u"));
		assert.equal(receipt().state, state);
	}
});

test("Windows: report why delivery failed without exposing provider text or private paths", async t => {
	const message = { ...assistant, stopReason: "error", errorMessage: "unsafe provider details" };
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: message });
	});
	await assert.rejects(session.prompt("task"), error => {
		assert.match(String(error), /failed.*provider error.*Tab.*do not redispatch/u);
		assert.doesNotMatch(String(error), /unsafe provider details/u);
		return true;
	});
	assert.equal(receipt().reason, "provider error");
});

test("Windows: settlement without Pi's abort verdict is not proof of success", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, finalAssistant: assistant });
	});
	await assert.rejects(session.prompt("task"), /accepted, result unknown/u);
	assert.equal(receipt().state, "unknown");
});

test("Windows: refuse a settled assistant that belongs to a different turn", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, aborted: false, finalAssistant: { ...assistant, content: [] } });
	});
	await assert.rejects(session.prompt("private-task"), /accepted, result unknown/u);
	assert.equal(receipt().state, "unknown");
});

test("Windows: reconcile an ambiguous submission once without redispatching the task", async t => {
	const { session, prompts, receipt } = fixture(t, () => { throw new HerdrTransportError("lost response"); });
	let reconciled = 0;
	session.armReconnect(async () => { reconciled++; throw new Error("cannot confirm receipt"); });
	await assert.rejects(session.prompt("private-task"), /acceptance unknown.*do not redispatch/u);
	assert.equal(prompts.length, 1);
	assert.equal(reconciled, 1);
	assert.equal(receipt().state, "unknown");
	assert.equal(receipt().acceptanceObserved, false);
});

test("Windows: an interrupted accepted operation cannot remain pending or publish success", async t => {
	const accepted = Promise.withResolvers<void>();
	const { session, receipt, prompts } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		accepted.resolve();
	});
	const attempt = session.prompt("private-task");
	await accepted.promise;
	await session.dispose();
	assert.equal(receipt().state, "unknown");
	assert.equal(receipt().acceptanceObserved, true);
	await assert.rejects(attempt, /accepted, result unknown/u);
	assert.equal(prompts.length, 1);
});

test("a non-Windows pane session does not require a Windows access provider", async t => {
	const { session } = fixture(t, send => send("settled", { idle: true, pending: false, finalAssistant: assistant }), false);
	await session.prompt("task");
	assert.equal(session.messages.length, 1);
});
