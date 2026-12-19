import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HerdrPiSession, reconnectHerdrPiSession, type BridgeChannel } from "../../src/runs/shared/herdr-placed-run.ts";
import type { HerdrForwardedConnection } from "../../src/runs/shared/herdr-connection.ts";
import { herdrPaneHost } from "../../src/runs/shared/herdr-pane-host.ts";
import { PlacedRunOwner } from "../../src/runs/shared/placed-run-owner.ts";
import { windowsHerdrAccess } from "../../src/runs/shared/local-machine-access.ts";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import type { HerdrPiFrame } from "../../src/runs/shared/herdr-pi-protocol.ts";
import pkg from "../../package.json" with { type: "json" };

// Only Herdr RPC and the authenticated pipe peer are simulated. The actual session,
// owner, reconnect and subscription lifecycle run together.
function connection(t: TestContext, replace: boolean) {
	const machine = { provider: "herdr", id: "local", socket: "fixture", session: "fixture", cwd: "fixture" } as const;
	const identity = { parentSessionId: "parent", runId: "bridge_run", machineId: "local", target: "local", cwd: "fixture", runtimeDir: "fixture",
		session: "fixture", nativeSessionId: "child", workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2", terminalId: "term_ab", agentName: "worker" };
	const subscriptions: Array<{ notify(data: unknown): void; disconnect(error: Error): void }> = [];
	const inputs: string[] = [];
	const connect = async () => ({
		endpoint: { session: "fixture", version: "0.9.5", protocol: 22 },
		client: {
			async call(method: string) {
				if (method !== "session.snapshot") { inputs.push(method); return {}; }
				const agent = { name: "worker", agent: "pi", workspace_id: "w1", tab_id: "w1:t2", pane_id: "w1:p2", terminal_id: "term_ab", agent_status: "working",
					agent_session: { kind: "id", agent: "pi", source: "herdr:pi", value: replace && subscriptions.length ? "replacement" : "child" } };
				return { type: "session_snapshot", snapshot: { version: "0.9.5", protocol: 22, workspaces: [{ workspace_id: "w1" }],
					tabs: [{ workspace_id: "w1", tab_id: "w1:t2" }], agents: [agent], panes: [agent] } };
			},
			async subscribe(_: unknown, notify: (value: unknown) => void, disconnect: (error: Error) => void) {
				subscriptions.push({ notify, disconnect }); return () => {};
			},
		},
		async forwardRemoteSocket() { return { socketPath: "fixture", async close() {} }; }, async close() {},
	}) as unknown as HerdrForwardedConnection;
	const peers: Array<(frame: HerdrPiFrame) => void> = [];
	const bridge = () => ({
		failure: new Promise<never>(() => {}), authenticate() {}, close() {},
		adopt(listener: (frame: HerdrPiFrame) => void) { peers.push(listener); return []; },
		async prepare() { return { nativeSessionId: "child" }; },
		listeners: { add(fn: (frame: HerdrPiFrame) => void) { fn({ type: "ready", configured: true, cwd: "fixture", runId: "bridge_run", nativeSessionId: "child", protocol: 1, packageVersion: pkg.version, evidenceCursor: 3, evidenceFloor: 1 }); }, delete() {} },
	}) as unknown as BridgeChannel;
	class Owner extends PlacedRunOwner<HerdrForwardedConnection> {
		constructor() { super(machine, "bridge_run", "fixture", { async close() {} } as HerdrForwardedConnection, herdrPaneHost, windowsHerdrAccess); this.identity = identity; }
	}
	const session = new HerdrPiSession(new Owner(), { async close() {} }, bridge(), undefined, undefined, { runId: "original" } as ChildSessionLaunch["runtime"]);
	t.after(() => session.dispose());
	const restore = () => reconnectHerdrPiSession(session, { machine } as ChildSessionLaunch, { connect, createBridge: bridge,
		discoverManifest: async () => ({ socketPath: "fixture", nativeSessionId: "child", protocol: 1, packageVersion: pkg.version }) });
	session.armReconnect(restore);
	return { restore, session, subscriptions, inputs, peers };
}

test("Windows rechecks the child after subscribing: same Pane and terminal but a different Pi may not be adopted", { skip: process.platform !== "win32" }, async t => {
	const { restore, inputs } = connection(t, true);
	await assert.rejects(restore(), /original Windows Pi Tab/u);
	assert.deepEqual(inputs, []);
});

test("a stale subscription or another terminal's idle hint cannot replace the latest working snapshot", { skip: process.platform !== "win32" }, async t => {
	const { restore, session, subscriptions } = connection(t, false);
	await restore();
	await restore();
	const current = session.placementSnapshot;
	assert.equal(current.state, "working");
	const data = { pane_id: "w1:p2", terminal_id: "term_ab", agent_status: "idle" };
	subscriptions[0]!.notify({ data });
	subscriptions[0]!.disconnect(new Error("late disconnect"));
	subscriptions[1]!.notify({ data: { ...data, terminal_id: "term_cd" } });
	assert.deepEqual(session.placementSnapshot, current);
	assert.equal(subscriptions.length, 2);
});

test("retired Bridge callbacks cannot advance the evidence cursor past a new connection", { skip: process.platform !== "win32" }, async t => {
	const { restore, session, peers } = connection(t, false);
	await restore();
	await restore();
	const frame = { type: "event", protocol: 1, runId: "bridge_run", nativeSessionId: "child" } as const;
	assert.equal(session.evidenceCursor, 3);
	peers[0]!({ ...frame, cursor: 30 });
	peers[1]!({ ...frame, cursor: 40 });
	assert.equal(session.evidenceCursor, 3);
	peers[2]!({ ...frame, cursor: 4 });
	peers[2]!({ ...frame, cursor: 3 });
	assert.equal(session.evidenceCursor, 4);
});

test("recovering a Windows transport restores observations, not authority to write to its Pane", { skip: process.platform !== "win32" }, async t => {
	const { restore, session, inputs } = connection(t, false);
	await restore();
	assert.equal(session.placementSnapshot.connection, "connected");
	await assert.rejects(session.steer("new input"), /control|read.only/iu);
	await assert.rejects(session.followUp("new turn"), /control|read.only/iu);
	await assert.rejects(session.abort(), /control|read.only/iu);
	assert.deepEqual(inputs, []);
});
