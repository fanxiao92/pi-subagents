import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { currentCompletionOwnerId } from "../../src/shared/completion-owner.ts";
import { DIRS } from "../../src/shared/types.ts";
import { currentRecordedPid } from "../../src/runs/background/boot-id.ts";
import { herdrPaneHost } from "../../src/runs/shared/herdr-pane-host.ts";
import { type BridgeChannel, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { herdrPiRunDir, type HerdrPiFrame } from "../../src/runs/shared/herdr-pi-protocol.ts";
import { PlacedRunOwner } from "../../src/runs/shared/placed-run-owner.ts";
import type { acquireTaskWorktree } from "../../src/runs/shared/worktree.ts";

// No server, pipe, permission changes or real Pi. Substitute only transport/OS launch
// inputs: use the native journal, session, receipt writer and management tool for the rest.
export function isolatedHost(t: TestContext, root: string) {
	const agent = path.join(root, "private-agent"), socket = path.join(root, "herdr.sock");
	const marker = `${process.pid}:12345`, original = process.env.HERDR_SOCKET_PATH;
	fs.writeFileSync(socket, marker, { flag: "wx" });
	process.env.HERDR_SOCKET_PATH = socket;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => { if (original === undefined) delete process.env.HERDR_SOCKET_PATH; else process.env.HERDR_SOCKET_PATH = original; });
	const parent = { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", terminal_id: "term_1", agent: "pi",
		agent_session: { kind: "id", value: "session-123", agent: "pi", source: "herdr:pi" } };
	const view = { version: "0.9.5", protocol: 22, workspaces: [{ workspace_id: "w1" }], tabs: [parent], panes: [parent], agents: [parent] };
	const host = { view, onSnapshot: () => {} };
	t.mock.method(herdrPaneHost, "connect", async (machine: { socket: string }) => {
		assert.equal(machine.socket, socket);
		return { async close() {}, client: { async call(method: string) {
			assert.equal(method, "session.snapshot");
			host.onSnapshot();
			return { type: "session_snapshot", snapshot: structuredClone(view) };
		} } };
	});
	async function settle(item: Awaited<ReturnType<typeof acquireTaskWorktree>> & { writerPid: number; checkout: { commit: string } }, writerPid = item.writerPid, runnerPid: number | null = null, handback?: string) {
		const bridgeId = randomUUID(), nativeSessionId = randomUUID(), cwd = item.cwd;
		const runtimeDir = herdrPiRunDir(agent, bridgeId), sessionFile = path.join(agent, `${nativeSessionId}.jsonl`);
		fs.mkdirSync(runtimeDir, { recursive: true });
		const parentSessionId = item.parentSessionId, pane = { workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2", terminalId: "term_2" };
		const machine = { provider: "herdr", id: "local", socket, cwd,
			windowsParent: { sessionId: parentSessionId, sessionFile: null, marker, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", terminalId: "term_1",
				delivery: { pid: process.pid, observedAt: Date.now(), completionOwnerId: currentCompletionOwnerId(), resultsDir: DIRS.results } },
			taskCheckout: { grant: item.grant, baseCommit: item.baseCommit, branch: item.branch } } as const;
		const identity = { ...pane, writerPid, runnerPid, runId: bridgeId, parentSessionId, nativeSessionId, sessionFile, cwd, runtimeDir,
			machineId: "local", target: "local", session: null, agentName: `pi-${bridgeId.slice(-20)}` };
		const file = (name: string) => path.join(runtimeDir, name);
		const save = (name: string, value: object) => fs.writeFileSync(file(name), JSON.stringify(value));
		const pipe = `pi-subagents-${bridgeId}-${"1".repeat(48)}`;
		save("owner.json", { runId: bridgeId, pipe });
		const launch = { ...pane, runId: bridgeId, sourceRunId: item.runId, parentSessionId, socket, marker, parent: machine.windowsParent,
			launcherId: currentCompletionOwnerId(), launcherProcess: currentRecordedPid() };
		save("launch.json", launch);
		save("manifest.json", { runId: bridgeId, nativeSessionId, pid: writerPid, socketPath: `\\\\.\\pipe\\${pipe}` });
		const message = { role: "assistant", content: [{ type: "text", text: "private output" }], stopReason: "stop" };
		const transcript = [JSON.stringify({ type: "session", id: nativeSessionId, cwd }), JSON.stringify({ type: "message", message }), ""].join("\n");
		fs.writeFileSync(sessionFile, transcript, { flag: "wx" });
		let deliver: (frame: HerdrPiFrame) => void, requestId = "", cursor = 0;
		const acknowledgements: string[] = [];
		const bridge = { close() {}, failure: new Promise<never>(() => {}), adopt(fn: typeof deliver) { deliver = fn; return []; },
			handbackAccepted(latest: string) {
				acknowledgements.push(latest);
				save("control.json", { ok: true, state: "automatic", runId: item.runId, parentSessionId, nativeSessionId, requestId: latest, deliveryId: item.runId });
			},
			async prepare(id: string) { requestId = id; return { nativeSessionId }; } } as unknown as BridgeChannel;
		const send = (type: string, fields: object) => deliver({ protocol: 1, type, runId: bridgeId, nativeSessionId, requestId, cursor: ++cursor, ...fields });
		class TestOwner extends PlacedRunOwner<never> {
			constructor() {
				super(machine, bridgeId, runtimeDir, { async close() {} } as never, { async prompt() {
					send("accepted", { operation: "prompt" });
					const end = { idle: true, pending: false, aborted: false, finalAssistant: message,
						finalGit: { branch: item.branch, head: item.checkout.commit, dirty: false } };
					if (handback) {
						const stale = `manual_${"0".repeat(24)}`;
						send("manual", { latest: stale });
						send("manual", { latest: handback });
						send("event", { latest: handback, consumed: true, event: { type: "message_end", message: { role: "user", content: "replacement" } } });
						send("event", { latest: handback, event: { type: "message_end", message } });
						send("settled", { ...end, handback: stale });
						assert.equal(fs.existsSync(file("task-recovery.json")), false);
						assert.deepEqual(acknowledgements, []);
						send("settled", { ...end, handback });
						send("settled", { ...end, handback });
						return;
					}
					send("event", { event: { type: "message_end", message } });
					send("settled", end);
				} } as never, { windowsLocal: true } as never);
			}
		}
		const owner = new TestOwner();
		owner.journal(identity, item.runId, sessionFile);
		const session = new HerdrPiSession(owner, { async close() {} }, bridge, undefined, undefined, {
			runId: item.runId, agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1,
			inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false,
		});
		try { await session.prompt("test-only task"); } finally { await session.dispose(); }
		const receipt = session.machineEvidence.receipt!;
		assert.equal(receipt.state, "settled");
		assert.deepEqual(JSON.parse(fs.readFileSync(file("receipt.json"), "utf8")), receipt);
		assert.deepEqual(acknowledgements, handback ? [handback] : []);
		return { save, file, sessionFile, transcript, receipt, requestId, pane, identity, machine, launch };
	}
	return { host, settle };
}
