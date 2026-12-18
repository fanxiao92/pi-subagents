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

const runtime = { runId: "parent-run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const assistant = { role: "assistant", content: [{ type: "text", text: "this turn" }], stopReason: "stop" };

// Exercise the native session and receipt writer, substituting just the control and bridge transports.
function fixture(t: TestContext, deliver: (send: (type: string, fields?: object) => void) => void, windowsLocal = true) {
	const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-"));
	t.after(() => fs.rmSync(runtimeDir, { force: true, recursive: true }));
	const identity = { parentSessionId: "parent", nativeSessionId: "native", runtimeDir, runId: "bridge_run" };
	let listener: (frame: HerdrPiFrame) => void, requestId: string, cursor = 0;
	const bridge = {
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
	const session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, runtime);
	t.after(() => session.dispose());
	return { session, prompts, receipt: () => JSON.parse(fs.readFileSync(path.join(runtimeDir, "receipt.json"), "utf8")) };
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

test("Windows: ignore stale and premature delivery; require this request's acceptance and drained queue", async t => {
	const { session, receipt } = fixture(t, send => {
		const message = { type: "message_end", message: assistant };
		const end = { idle: true, pending: false, finalAssistant: assistant };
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

test("Windows: refuse a settled assistant that belongs to a different turn", async t => {
	const { session, receipt } = fixture(t, send => {
		send("accepted", { operation: "prompt" });
		send("event", { event: { type: "message_end", message: assistant } });
		send("settled", { idle: true, pending: false, finalAssistant: { ...assistant, content: [] } });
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
