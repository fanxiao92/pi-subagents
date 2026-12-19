import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventBus } from "../support/helpers.ts";
import { assertRecoveryPanes, hostRecheckedPair, recoveryFixture } from "../support/windows-herdr-recovery.ts";
import { registerSubagentRpcBridge, SUBAGENT_RPC_REQUEST_EVENT, subagentRpcReplyEvent, type SubagentRpcReplyEnvelope } from "../../src/extension/rpc.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import registerSubagentNotify, { createCompletionSendRegistry } from "../../src/runs/background/notify.ts";
import { createResultDeliveryOwnership } from "../../src/runs/background/result-delivery-ownership.ts";
import { writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { createResultWatcher } from "../../src/runs/background/result-watcher.ts";
import { createAsyncJobTracker } from "../../src/runs/background/async-job-tracker.ts";
import { buildAsyncStatusSnapshotForState } from "../../src/runs/background/async-status-snapshot.ts";
import { closePlacedRunPanes, openPlacedRunPanes } from "../../src/runs/shared/placed-run-panes.ts";
import type { SubagentState } from "../../src/shared/types.ts";

// wA has nine prebuilt workspaces plus the parent. Only the child is new.
for (const [workspace, initial] of [["w1", 1], ["wA", 10]] as const) {
	const spawn = 'event="pane.spawned"\n', prompt = 'method="agent.prompt"\n';
	const setup = spawn.repeat(initial), dispatch = setup + prompt;
	test(`recovery panes: ${workspace} allows one new pane across all prompts, never a split`, () => {
		assertRecoveryPanes(initial, dispatch + spawn + prompt);
		assert.throws(() => assertRecoveryPanes(initial, dispatch), assert.AssertionError);
		assert.throws(() => assertRecoveryPanes(initial, dispatch + spawn + prompt + spawn + 'method="pane.close"\n'), assert.AssertionError);
		assert.throws(() => assertRecoveryPanes(initial, dispatch + 'method="pane.split"\n' + spawn), assert.AssertionError);
	});

	test(`recovery panes: ${workspace} rejects a misleading total when setup or dispatch evidence is missing`, () => {
		assert.throws(() => assertRecoveryPanes(initial, spawn.repeat(initial - 1) + prompt + spawn + spawn), assert.AssertionError);
		assert.throws(() => assertRecoveryPanes(initial, setup + spawn + prompt), assert.AssertionError);
		assert.throws(() => assertRecoveryPanes(initial, setup + spawn), assert.AssertionError);
	});
}

test("host recheck needs the final parent PID's own acknowledgement then pair after its bind", () => {
	const bind = (pid: number) => ({ status: "host-bind", pid });
	const ack = (pid: number) => ({ status: "host-ack", pid });
	const pair = (pid: number) => ({ status: "host-pair", pid });
	const first = [bind(11), ack(11), pair(11)];
	assert.equal(hostRecheckedPair(first, 11), true);
	for (const tail of [[], [ack(11), pair(11)], [ack(22), pair(11)], [ack(11), pair(22)], [pair(22), ack(22)], [ack(22), pair(22), bind(22)]]) {
		assert.equal(hostRecheckedPair([...first, bind(22), ...tail], 22), false, JSON.stringify(tail));
	}
	assert.equal(hostRecheckedPair([...first, bind(22), ack(22), pair(22)], 22), true);
	assert.equal(hostRecheckedPair([...first, bind(11)], 11), false, "a reload also needs its own subscription");
	assert.equal(hostRecheckedPair([...first, ack(11), pair(11)], 11, first.length), true);
	assert.equal(hostRecheckedPair([...first, pair(11)], 11, first.length), false, "an earlier ACK cannot cover a reconnect");
});

test("Windows recovery launcher actually preloads the disconnect probe under a spaced Unicode path", { skip: process.platform !== "win32" }, t => {
	const root = fs.mkdtempSync(path.resolve("node_modules", "psa preload 父-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	const fixture = recoveryFixture("lost-acceptance", root, root, root, randomUUID(), "check.cjs", () => [], async () => false)!;
	fs.writeFileSync(path.join(bin, "pi.cmd"), fixture.launch);
	fs.writeFileSync(path.join(root, "check.cjs"), `const assert = require('node:assert/strict');
assert.ok(require.cache[require.resolve('./bin/disconnect.cjs')]);
console.log('preloaded', process.env.PI_SUBAGENTS_HERDR_BRIDGE ? 'child' : 'parent');`);
	for (const role of ["parent", "child"]) {
		const result = spawnSync(process.env.ComSpec!, ["/d", "/c", "bin\\pi.cmd"], { cwd: root, encoding: "utf8", windowsHide: true,
			env: { SystemRoot: process.env.SystemRoot, ...(role === "child" ? { PI_SUBAGENTS_HERDR_BRIDGE: "1" } : {}) } });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), `preloaded ${role}`);
		t.diagnostic(result.stdout.trim());
	}
});

test("offline handback launcher reopens the same session only after its unread barrier is released", async t => {
	const root = fs.mkdtempSync(path.resolve("node_modules", "psa unread 父-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	fs.mkdirSync(path.join(root, "bin"));
	const fixture = recoveryFixture("offline-handback", root, root, root, randomUUID(), "check.cjs", () => [], async () => false, true)!;
	const sessions = [...fixture.launch.matchAll(/--session-id ([a-f0-9-]+)/gu)].map(match => match[1]);
	assert.equal(sessions.length, 2);
	assert.equal(sessions[0], sessions[1]);
	assert.match(fixture.launch, /if exist .*resume" .*--session-id/u);
	const observer = path.join(root, "observer.mjs");
	fs.writeFileSync(observer, `export default function(pi) { ${fixture.observer} }`);
	const parsed = spawnSync(process.execPath, ["--check", observer], { encoding: "utf8" });
	assert.equal(parsed.status, 0, parsed.stderr);
	const signal = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(path.join(root, "bin", "unread.cjs"), { workerData: signal.buffer, execArgv: [] });
	const exited = once(worker, "exit");
	await once(worker, "online");
	assert.equal(Atomics.load(signal, 0), 0);
	fs.writeFileSync(path.join(root, "resume"), "released", { flag: "wx" });
	assert.deepEqual(await exited, [0]);
	assert.equal(Atomics.load(signal, 0), 1);
});

function recovery(t: TestContext, ownerPid = process.pid) {
	const root = fs.mkdtempSync(path.resolve("node_modules", "psa-recovery-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const runId = randomUUID(), parent = randomUUID(), sessionId = path.join(root, "parent.jsonl");
	const receipt = { runId, parentSessionId: parent, nativeSessionId: randomUUID(), requestId: "1_0123456789", state: "settled", acceptanceObserved: true } as const;
	const prior = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; });
	const bridge = randomUUID(), runtime = path.join(root, "pi-subagents", "herdr-runs", bridge);
	const asyncDirRoot = path.join(root, "async"), asyncDir = path.join(asyncDirRoot, runId);
	for (const dir of [runtime, asyncDir]) fs.mkdirSync(dir, { recursive: true });
	const tab = { workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2", terminalId: "term_abc" };
	fs.writeFileSync(path.join(runtime, "launch.json"), JSON.stringify({ ...tab, runId: bridge, sourceRunId: runId, parentSessionId: parent }));
	fs.writeFileSync(path.join(runtime, "manifest.json"), JSON.stringify({ runId: bridge, nativeSessionId: receipt.nativeSessionId }));
	fs.writeFileSync(path.join(runtime, "receipt.json"), JSON.stringify(receipt));
	const status = { runId, sessionId, completionOwnerId: "owner", completionOwnerProcess: { pid: ownerPid }, mode: "single", state: "complete", steps: [],
		herdrTab: { state: "attached", ...tab }, herdrParentSessionId: parent, herdrBridgeRunId: bridge };
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status));
	const result = { id: runId, runId, sessionId, asyncDir, completionOwnerId: "owner", completionOwnerProcess: status.completionOwnerProcess, state: "complete", success: true,
		results: [{ agent: "worker", success: true, output: "verified", nativeMachine: { provider: "herdr", machineId: "local", receipt } }] };
	const publish = (value: Record<string, unknown> = result) => writeAsyncResultFile(path.join(root, `${runId}.json`), value);
	const open = (branch: unknown[] = [], owner = "owner", batch = false) => {
		const state: SubagentState = {
			baseCwd: root, currentSessionId: sessionId, supervisorOwnerSessionId: parent, completionOwnerId: owner,
			asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null, cleanupTimers: new Map(),
			lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null,
			resultFileCoalescer: { schedule: () => false, clear() {} },
		};
		const sends: { message: unknown; options: unknown }[] = [];
		const events = createEventBus();
		const pi = {
			events, isHeld: () => false,
			appendEntry(customType: string, data: unknown) { branch.push({ type: "custom", customType, data }); },
			sendMessage(message: unknown, options: unknown) { sends.push({ message, options }); return false; },
		};
		const ownership = createResultDeliveryOwnership(state);
		const deferred: Array<() => void> = [];
		const notifier = registerSubagentNotify(pi, state, { ownership, asyncDirRoot, batchConfig: { enabled: batch }, sendRegistry: createCompletionSendRegistry(),
			timers: { setTimeout: fn => deferred.push(fn), clearTimeout() {} } });
		notifier.bindSession({ getSessionId: () => parent, getBranch: () => branch as never[] });
		const watcher = createResultWatcher(pi, state, root, 60_000, { notifier, ownership, asyncDirRoot });
		const tracker = createAsyncJobTracker(pi, state, asyncDirRoot, { resultsDir: root });
		const restore = () => { tracker.resetJobs(); tracker.restoreActiveJobs(); };
		const snapshot = () => buildAsyncStatusSnapshotForState(state, state.currentSessionId).runs;
		const close = () => { watcher.stopResultWatcher(); notifier.dispose(); tracker.dispose(); };
		t.after(close);
		return { watcher, notifier, sends, close, state, events, restore, snapshot, start: () => deferred.splice(0).forEach(fn => fn()) };
	};
	return { publish, open, result, receipt, runtime, status };
}

function parallelRecovery(t: TestContext, foreground: false | "ready" | "closed" = false) {
	const { open, publish, result, receipt, runtime } = recovery(t);
	const { sessionId, completionOwnerId, runId } = result;
	const children = ["task-1", "task-2"].map((workflowKey, index) => {
		const tab = { workspaceId: "w1", tabId: `w1:t${index + 2}`, paneId: `w1:p${index + 2}`, terminalId: `term_abc${index}` };
		const id = randomUUID(), bridge = randomUUID();
		const dir = path.join(path.dirname(result.asyncDir), id), records = path.join(path.dirname(runtime), bridge);
		fs.mkdirSync(records);
		const current = { ...receipt, runId: id, nativeSessionId: randomUUID() };
		if (foreground) {
			const journal = path.join(path.dirname(path.dirname(runtime)), "herdr-run-journal");
			fs.mkdirSync(journal, { recursive: true });
			fs.writeFileSync(path.join(journal, `${bridge}.json`), JSON.stringify({ version: 1, sourceRunId: id, state: foreground,
				identity: { runId: bridge, parentSessionId: current.parentSessionId, nativeSessionId: current.nativeSessionId, ...tab },
				machine: { provider: "herdr", windowsParent: { sessionId: current.parentSessionId, sessionFile: sessionId } } }));
		} else fs.mkdirSync(dir);
		if (!foreground) fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ sessionId, completionOwnerId, runId: id, mode: "single", state: "complete",
			parentWorkflowRunId: runId, workflowKey, herdrTab: { state: "attached", ...tab }, herdrParentSessionId: receipt.parentSessionId,
			herdrBridgeRunId: bridge, completionOwnerProcess: result.completionOwnerProcess }));
		fs.writeFileSync(path.join(records, "launch.json"), JSON.stringify({ ...tab, runId: bridge, sourceRunId: id, parentSessionId: receipt.parentSessionId, launcherId: completionOwnerId, launcherProcess: result.completionOwnerProcess }));
		fs.writeFileSync(path.join(records, "manifest.json"), JSON.stringify({ runId: bridge, nativeSessionId: current.nativeSessionId }));
		fs.writeFileSync(path.join(records, "receipt.json"), JSON.stringify(current));
		return { runId: id, workflowKey, success: true, output: `committed ${workflowKey}`, nativeMachine: { provider: "herdr", machineId: "local", receipt: current } };
	});
	const steps = children.map(child => ({ workflowKey: child.workflowKey, runId: child.runId, herdrLaunchRunId: child.runId, async: !foreground, status: "completed" }));
	const file = path.join(result.asyncDir, "status.json");
	const status = { runId, sessionId, completionOwnerId, completionOwnerProcess: result.completionOwnerProcess, pid: process.pid,
		herdrParentSessionId: receipt.parentSessionId, mode: "workflow", state: "complete", steps };
	fs.writeFileSync(file, JSON.stringify(status));
	const batch = { id: runId, runId, sessionId, completionOwnerId, completionOwnerProcess: result.completionOwnerProcess, agent: "workflow", mode: "workflow", state: "complete", success: true, results: children.toReversed() };
	return { open, publish, batch, file, status, runtime };
}

test("a tracked checkout cannot be completed by a receipt-free hint or a replaced ordinary status", async t => {
	const { open, publish, batch, file, status } = parallelRecovery(t);
	const { watcher, sends, state, events } = open();
	state.asyncJobs.set(batch.id, { asyncId: batch.id, asyncDir: path.dirname(file), mode: "workflow", status: "running", updatedAt: 1, herdrWorkflow: true });
	const partial = { ...batch, results: batch.results.map(({ nativeMachine: _, ...child }) => child) };
	events.emit("subagent:async-complete", partial);
	assert.equal(sends.length, 0, "a public event is not a result");
	fs.writeFileSync(file, JSON.stringify({ ...status, steps: [], herdrParentSessionId: undefined }));
	publish(partial);
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 0);
	assert.equal(watcher.hasPendingResults(), true);
});

test("a checkout coordinator cannot use another Pi UUID or process to claim child receipts", async t => {
	const { open, publish, batch, file, status } = parallelRecovery(t);
	const { watcher, sends } = open();
	for (const change of [{ herdrParentSessionId: randomUUID() }, { herdrParentSessionId: undefined }, { completionOwnerProcess: { pid: process.pid + 1 } }]) {
		fs.writeFileSync(file, JSON.stringify({ ...status, ...change }));
		publish(batch);
		await watcher.deliverPendingResults();
		assert.equal(sends.length, 0);
		assert.equal(watcher.hasPendingResults(), true);
	}
	fs.writeFileSync(file, JSON.stringify(status));
	publish(batch);
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 1);
});

test("a checkout coordinator verifies foreground writers by closed journals, never as missing async runs", async t => {
	const { open, publish, batch, file, status } = parallelRecovery(t, "closed");
	const branch: unknown[] = [];
	const first = open(branch);
	fs.writeFileSync(file, JSON.stringify({ ...status, steps: status.steps.map(step => ({ ...step, async: true })) }));
	publish(batch);
	await first.watcher.deliverPendingResults();
	assert.equal(first.sends.length, 0);
	fs.writeFileSync(file, JSON.stringify(status));
	publish(batch);
	await first.watcher.deliverPendingResults();
	assert.equal(first.sends.length, 1);
	first.close();
	const next = open(branch);
	next.start();
	assert.deepEqual(next.sends, first.sends);
	assert.deepEqual(next.snapshot(), [], "a closed journal is not an attached Tab");
});

for (const mode of [false, "ready"] as const) test(`offline aggregate status groups verified ${mode ? "foreground" : "background"} Tabs by key, not completion order`, async t => {
	const { open, publish, batch, status } = parallelRecovery(t, mode);
	const branch: unknown[] = [];
	const first = open(branch);
	publish(batch);
	await first.watcher.deliverPendingResults();
	first.close();
	const next = open(branch);
	next.restore();
	next.start();
	assert.equal(next.sends.length, 1);
	const runs = next.snapshot();
	assert.deepEqual(runs.map(run => [run.id, run.state, run.herdrTab]), [[batch.id, "complete", undefined]]);
	assert.deepEqual(runs[0]!.children?.map(child => [child.id, child.runId, child.state, child.herdrTab]),
		status.steps.map((step, index) => [step.workflowKey, step.runId, "complete", {
			state: "attached", workspaceId: "w1", tabId: `w1:t${index + 2}`, paneId: `w1:p${index + 2}`, terminalId: `term_abc${index}`,
		}]));
	assert.equal(next.state.asyncJobs.size, 0);
	assert.equal(next.state.cleanupTimers.size, 0);
	const rival = open([...branch]);
	rival.start();
	assert.equal(rival.sends.length, 0);
	assert.deepEqual(rival.snapshot(), []);
});

test("a parallel wake never projects two writers onto one terminal or publishes a partial group", async t => {
	const { open, publish, batch, file, runtime } = parallelRecovery(t);
	const branch: unknown[] = [];
	const first = open(branch);
	publish(batch);
	await first.watcher.deliverPendingResults();
	first.close();
	const child = batch.results.find(item => item.workflowKey === "task-2")!;
	const childFile = path.join(path.dirname(path.dirname(file)), child.runId, "status.json");
	const stored = JSON.parse(fs.readFileSync(childFile, "utf8"));
	const dir = path.join(path.dirname(runtime), stored.herdrBridgeRunId);
	fs.writeFileSync(childFile, JSON.stringify({ ...stored, herdrTab: { ...stored.herdrTab, terminalId: "term_abc0" } }));
	const launch = path.join(dir, "launch.json");
	fs.writeFileSync(launch, JSON.stringify({ ...JSON.parse(fs.readFileSync(launch, "utf8")), terminalId: "term_abc0" }));
	const ambiguous = open([...branch]);
	ambiguous.start();
	assert.deepEqual(ambiguous.snapshot(), []);
	ambiguous.close();
	fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify({ ...child.nativeMachine.receipt, requestId: "2_0123456789" }));
	const superseded = open([...branch]);
	superseded.start();
	assert.equal(superseded.sends.length, 0);
	assert.deepEqual(superseded.snapshot(), []);
});

test("an attached runner keeps the original delivery id and cannot replay after another takeover", async t => {
	const { open, publish, result, runtime, receipt } = recovery(t);
	const current = { ...receipt, requestId: `manual_${"e".repeat(24)}` };
	const control = { ...current, ok: true, state: "automatic", deliveryId: result.runId };
	fs.writeFileSync(path.join(runtime, "receipt.json"), JSON.stringify(current));
	fs.writeFileSync(path.join(runtime, "control.json"), JSON.stringify(control));
	const branch: unknown[] = [], first = open(branch);
	publish({ ...result, results: [{ ...result.results[0], nativeMachine: { ...result.results[0]!.nativeMachine, receipt: current } }] });
	await first.watcher.deliverPendingResults();
	assert.equal(first.sends.length, 1);
	assert.partialDeepStrictEqual(first.sends[0], { message: { details: { runs: [{ runId: result.runId, nativeMachine: { receipt: current } }] } } });
	first.close();
	fs.writeFileSync(path.join(runtime, "control.json"), JSON.stringify({ ...control, state: "manual" }));
	const held = open(branch);
	held.start();
	assert.equal(held.sends.length, 0, "the previous automatic release is no longer current");
});

for (const foreground of [false, "ready"] as const) test(`an attached ${foreground ? "foreground" : "background"} writer's handback only wakes the checkout coordinator`, async t => {
	const { open, publish, batch, runtime } = parallelRecovery(t, foreground);
	const writer = batch.results.find(child => child.workflowKey === "task-1")!;
	const receipt = { ...writer.nativeMachine.receipt, requestId: `manual_${"c".repeat(24)}` };
	const dir = fs.readdirSync(path.dirname(runtime)).map(name => path.join(path.dirname(runtime), name)).find(candidate =>
		JSON.parse(fs.readFileSync(path.join(candidate, "launch.json"), "utf8")).sourceRunId === writer.runId)!;
	fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(receipt));
	const control = { ...receipt, ok: true, state: "automatic", deliveryId: writer.runId };
	fs.writeFileSync(path.join(dir, "control.json"), JSON.stringify(control));
	const branch: unknown[] = [], original = open(branch);
	const released = { ...writer, nativeMachine: { ...writer.nativeMachine, receipt } };
	// An awaited writer's copy reaching the public inbox cannot authorize a second wake.
	const misplaced = path.join(path.dirname(batch.sessionId), `${writer.runId}.json`);
	writeAsyncResultFile(misplaced, { ...batch, id: writer.runId, runId: writer.runId, agent: "worker", mode: "single", results: [released] });
	publish({ ...batch, results: batch.results.map(child => child === writer ? released : child) });
	await original.watcher.deliverPendingResults();
	assert.equal(original.sends.length, 1);
	assert.ok(fs.existsSync(misplaced));
	assert.partialDeepStrictEqual(original.sends[0], { message: { details: { runs: [{ runId: batch.runId,
		childRuns: [{ runId: batch.results[0]!.runId }, { runId: writer.runId, nativeMachine: { receipt } }] }] } } });
	original.close();
	const replay = open(branch);
	replay.start();
	assert.deepEqual(replay.sends, original.sends);
	replay.close();
	fs.writeFileSync(path.join(dir, "control.json"), JSON.stringify({ ...control, deliveryId: receipt.requestId }));
	const unrelated = open(branch);
	unrelated.start();
	assert.equal(unrelated.sends.length, 0, "a separately indexed turn cannot substitute for a reserved writer");
});

test("a recovered parallel checkout workflow delivers one follow-up for two reverse-order Tab results", async t => {
	const { open, publish, batch } = parallelRecovery(t);
	const branch: unknown[] = [];
	const original = open(branch);
	publish(batch);
	await original.watcher.deliverPendingResults();
	assert.equal(original.sends.length, 1);
	assert.deepEqual(original.sends[0]!.options, { triggerTurn: true, deliverAs: "followUp" });
	const message = original.sends[0]!.message as { details: { runs: { runId: string; childRuns: { runId: string }[] }[] } };
	assert.deepEqual(message.details.runs.map(run => run.runId), [batch.runId]);
	assert.deepEqual(message.details.runs[0]!.childRuns.map(child => child.runId), batch.results.map(child => child.runId));
	assert.equal(original.watcher.hasPendingResults(), false);
});

test("one aggregate Tab wake survives a restart, a competing manager and a republished result", async t => {
	const { open, publish, batch } = parallelRecovery(t);
	const branch: unknown[] = [];
	const original = open(branch);
	publish(batch);
	await original.watcher.deliverPendingResults();
	assert.equal(original.sends.length, 1);
	assert.equal(branch.length, 1);
	original.close();
	const resumed = open(branch);
	resumed.start();
	assert.deepEqual(resumed.sends, original.sends);
	const contender = open([...branch]);
	contender.start();
	assert.equal(contender.sends.length, 0);
	publish(batch);
	await resumed.watcher.deliverPendingResults();
	assert.equal(resumed.sends.length, 1);
	resumed.close();
	const handled = open([...branch, { type: "custom_message", ...original.sends[0]!.message as object }]);
	handled.start();
	publish(batch);
	await handled.watcher.deliverPendingResults();
	assert.equal(handled.sends.length, 0);
	assert.equal(handled.watcher.hasPendingResults(), false);
});

test("a checkout reservation cannot replace a missing, duplicate, swapped or superseded child receipt", async t => {
	const { open, publish, batch } = parallelRecovery(t);
	const { watcher, sends } = open();
	const a = batch.results[0]!, b = batch.results[1]!;
	for (const results of [
		[a], [a, a], [a, { ...b, workflowKey: a.workflowKey }],
		[a, b, { workflowKey: "extra", runId: randomUUID(), success: true }],
		[{ ...a, workflowKey: b.workflowKey }, { ...b, workflowKey: a.workflowKey }],
		[a, { ...b, nativeMachine: { ...b.nativeMachine, receipt: { ...b.nativeMachine.receipt, requestId: "2_0123456789" } } }],
		batch.results.map(({ nativeMachine: _, ...child }) => child),
	]) {
		publish({ ...batch, results });
		await watcher.deliverPendingResults();
		assert.equal(sends.length, 0);
		assert.equal(watcher.hasPendingResults(), true);
	}
	publish(batch);
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 1);
});

test("reload recovers a missed Windows Tab completion as one native follow-up, not a silent history entry", async t => {
	const { publish, open } = recovery(t);
	publish();
	const { watcher, sends } = open();
	watcher.primeExistingResults({ triggerTurn: false });
	await watcher.deliverPendingResults();
	await watcher.deliverPendingResults();
	assert.deepEqual(sends.map(send => send.options), [{ triggerTurn: true, deliverAs: "followUp" }]);
});

test("restore ignores an earlier turn, another child and ambiguous receipts without consuming the current result", async t => {
	const { publish, open, result, receipt } = recovery(t);
	const { watcher, sends } = open();
	const child = result.results[0]!;
	for (const results of [
		[{ ...child, nativeMachine: { ...child.nativeMachine, receipt: { ...receipt, requestId: "1_abcdef1234" } } }],
		[{ ...child, nativeMachine: { ...child.nativeMachine, receipt: { ...receipt, nativeSessionId: randomUUID() } } }],
		[child, child], [{ agent: "worker", success: true }],
	]) {
		publish({ ...result, results });
		await watcher.deliverPendingResults();
		assert.equal(sends.length, 0);
		assert.equal(watcher.hasPendingResults(), true, "the original parent still has a result to check");
	}
	publish();
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 1);
});

test("a partial Tab result cannot bypass the original status by omitting both asyncDir and receipt", async t => {
	const { publish, open, result } = recovery(t);
	const { watcher, sends } = open();
	publish({ ...result, asyncDir: undefined, results: [{ agent: "worker", success: true }] });
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 0);
	assert.equal(watcher.hasPendingResults(), true);
	publish();
	await watcher.deliverPendingResults();
	assert.equal(sends.length, 1);
});

test("a republished result after a cold restart cannot wake the same parent twice", async t => {
	const { publish, open, result } = recovery(t);
	publish();
	const original = open();
	await original.watcher.deliverPendingResults();
	assert.equal(original.sends.length, 1);
	original.close();
	const resumed = open([{ type: "custom_message", ...original.sends[0]!.message as object }]);
	publish({ ...result, timestamp: Date.now(), summary: "late observation" });
	await resumed.watcher.deliverPendingResults();
	assert.equal(resumed.sends.length, 0);
	assert.equal(resumed.watcher.hasPendingResults(), false);
});

test("offline parent replays once and status observes the same completed Tab without reactivating it", async t => {
	const exited = spawnSync(process.execPath, ["-e", ""]);
	assert.equal(exited.status, 0);
	const { publish, open, result, status } = recovery(t, exited.pid);
	const branch: unknown[] = [];
	const first = open(branch);
	publish();
	await first.watcher.deliverPendingResults();
	first.close();
	const next = open(branch, "new-parent");
	next.restore();
	assert.deepEqual(next.snapshot(), []);
	next.start();
	assert.equal(next.sends.length, 1);
	assert.deepEqual(next.sends, first.sends);
	const runs = next.snapshot();
	t.diagnostic(`recovered wakes=${next.sends.length}, projected runs=${runs.length}`);
	assert.deepEqual(runs.map(({ id, state, herdrTab }) => ({ id, state, herdrTab })), [
		{ id: result.id, state: "complete", herdrTab: status.herdrTab },
	]);
	assert.equal(next.state.asyncJobs.size, 0);
	assert.equal(next.state.cleanupTimers.size, 0);
	assert.equal(next.state.poller, null);
	publish();
	await next.watcher.deliverPendingResults();
	assert.equal(next.sends.length, 1);
	assert.equal(next.snapshot().length, 1);
});

test("host status after replay cannot expose a Tab to another Pi UUID on the same file", async t => {
	const { open, publish, result, receipt } = recovery(t);
	const branch: unknown[] = [];
	const first = open(branch);
	publish();
	await first.watcher.deliverPendingResults();
	first.close();
	const next = open(branch);
	next.restore();
	const { events, state } = next;
	let uuid = receipt.parentSessionId, hints = 0;
	const bridge = registerSubagentRpcBridge({ events, state,
		getContext: () => ({ sessionManager: { getSessionFile: () => result.sessionId, getSessionId: () => uuid } }) as ExtensionContext,
		execute: async () => assert.fail("untargeted host status must not run an action"),
	});
	t.after(bridge.dispose);
	const query = async () => {
		const requestId = randomUUID();
		const response = Promise.withResolvers<unknown>();
		const off = events.on(subagentRpcReplyEvent(requestId), response.resolve);
		events.emit(SUBAGENT_RPC_REQUEST_EVENT, { version: 1, method: "status", params: {}, requestId });
		const reply = await response.promise as SubagentRpcReplyEnvelope<{ asyncSnapshot: { runs: ReturnType<typeof next.snapshot> }; fleet: { totalActive: number } }>;
		off();
		assert.equal(reply.success, true);
		assert.equal(reply.data.fleet.totalActive, 0);
		return reply.data.asyncSnapshot.runs.map(run => [run.id, run.state, run.herdrTab?.state]);
	};
	events.on("subagent:jobs-changed", () => { hints++; });
	assert.deepEqual(await query(), []);
	next.start();
	assert.equal(hints, 1);
	assert.deepEqual(await query(), [[result.id, "complete", "attached"]]);
	uuid = randomUUID();
	assert.deepEqual(await query(), []);
	assert.equal(next.sends.length, 1);
});

test("offline status never lends an observation to a fork, successor or unverifiable owner", async t => {
	const { publish, open, result, status, runtime } = recovery(t);
	const branch: unknown[] = [];
	const first = open(branch);
	publish();
	await first.watcher.deliverPendingResults();
	first.close();
	const file = path.join(result.asyncDir, "status.json");
	for (const change of [
		{ sessionId: "successor" }, { herdrParentSessionId: "fork" }, { herdrBridgeRunId: randomUUID() },
		{ state: "running" }, { herdrTab: { state: "launching" } }, { herdrTab: { ...status.herdrTab, terminalId: "term_def" } },
		{ completionOwnerProcess: undefined },
	]) {
		fs.writeFileSync(file, JSON.stringify({ ...status, ...change }));
		const next = open([...branch]);
		next.start();
		assert.deepEqual(next.snapshot(), [], JSON.stringify(change));
		next.close();
	}
	fs.writeFileSync(file, JSON.stringify(status));
	const next = open([...branch]);
	next.start();
	assert.equal(next.snapshot().length, 1);
	assert.equal(next.state.fleetJobs?.size ?? 0, 0);
	next.state.supervisorOwnerSessionId = "fork";
	assert.deepEqual(next.snapshot(), []);
	next.state.supervisorOwnerSessionId = status.herdrParentSessionId;
	next.state.currentSessionId = "successor";
	assert.deepEqual(next.snapshot(), []);
	next.state.currentSessionId = status.sessionId;
	next.state.completionOwnerId = "other-manager";
	assert.deepEqual(next.snapshot(), []);
	next.state.completionOwnerId = "owner";
	next.close();
	assert.deepEqual(next.snapshot(), []);
	fs.writeFileSync(path.join(runtime, "manifest.json"), JSON.stringify({ runId: status.herdrBridgeRunId, nativeSessionId: randomUUID() }));
	const impostor = open([...branch]);
	impostor.start();
	assert.deepEqual(impostor.snapshot(), []);
	assert.equal(impostor.sends.length, 0);
});

test("an unstarted Tab wake survives a process loss without session_shutdown and joins a simultaneous result scan", async t => {
	const { publish, open } = recovery(t);
	const branch: unknown[] = [];
	publish();
	const first = open(branch);
	await first.watcher.deliverPendingResults();
	first.close(); // no shutdown hook and no Pi message_start
	const next = open(branch);
	next.start();
	assert.deepEqual(next.sends, first.sends);
	publish();
	await next.watcher.deliverPendingResults();
	assert.equal(next.sends.length, 1);
});

test("a result already queued for batching cannot repeat a wake replayed before the batch flushes", async t => {
	const { result, open } = recovery(t);
	const branch: unknown[] = [];
	const first = open(branch);
	assert.equal(await first.notifier.deliver(result), true);
	first.close();
	const next = open(branch, "owner", true);
	const delivery = next.notifier.deliver(result);
	assert.equal(next.sends.length, 0);
	next.start(); // the pending entry fires before the batch timer
	assert.equal(await delivery, true);
	assert.deepEqual(next.sends, first.sends);
});

test("a second manager cannot replay the same pending Tab wake or win it by scanning the result", async t => {
	const { publish, open } = recovery(t);
	const branch: unknown[] = [];
	publish();
	const first = open(branch);
	await first.watcher.deliverPendingResults();
	assert.equal(first.sends.length, 1);
	const contender = open([...branch]);
	contender.start();
	publish();
	await contender.watcher.deliverPendingResults();
	assert.equal(contender.sends.length, 0);
	assert.equal(contender.watcher.hasPendingResults(), true);
	assert.deepEqual(contender.snapshot(), []);
	first.close();
	const replacement = open([...branch], "another-process");
	replacement.start();
	assert.equal(replacement.sends.length, 0, "the original process is still alive");
	assert.deepEqual(replacement.snapshot(), []);
});

test("a restored transcript cannot reclaim a Windows Tab or mark it closed on an unknown server", async t => {
	const { receipt, runtime, result } = recovery(t);
	const journalDir = path.join(path.dirname(path.dirname(runtime)), "herdr-run-journal");
	fs.mkdirSync(journalDir);
	const runId = path.basename(runtime), sessionFile = path.join(runtime, "child.jsonl");
	fs.writeFileSync(path.join(journalDir, `${runId}.json`), JSON.stringify({ version: 1, sourceRunId: receipt.runId, sessionFile, state: "ready",
		identity: { runId, parentSessionId: receipt.parentSessionId, nativeSessionId: receipt.nativeSessionId, workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2" },
		machine: { provider: "herdr", windowsParent: { sessionId: receipt.parentSessionId, sessionFile: result.sessionId } } }));
	let calls = 0;
	const hostFor = async () => ({
		async connect() { calls++; return { async close() {} }; },
		async closeOwnedPane() { throw new Error("Separate release required"); },
		async panes() { throw new Error("Unknown server"); },
	}) as never;
	for (const match of [{ sourceRunId: receipt.runId }, { sessionFile }]) {
		const outcome = await closePlacedRunPanes(match, { journalDir, hostFor });
		assert.equal(outcome.closed, 0);
		assert.equal(outcome.failures.length, 1);
		assert.equal(openPlacedRunPanes(match, journalDir).length, 1);
	}
	assert.equal(calls, 0);
});

test("a detached foreground wake checks the original journal and latest receipt even after its Tab closes", async t => {
	const { open, receipt, runtime, result } = recovery(t);
	const branch: unknown[] = [];
	const journal = path.join(path.dirname(path.dirname(runtime)), "herdr-run-journal");
	fs.mkdirSync(journal);
	const runId = path.basename(runtime);
	const launchFile = path.join(runtime, "launch.json");
	fs.writeFileSync(launchFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(launchFile, "utf8")), launcherId: "owner", launcherProcess: { pid: process.pid } }));
	fs.writeFileSync(path.join(journal, `${runId}.json`), JSON.stringify({ version: 1, sourceRunId: receipt.runId, state: "closed",
		identity: { runId, parentSessionId: receipt.parentSessionId, nativeSessionId: receipt.nativeSessionId, workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2" },
		machine: { provider: "herdr", windowsParent: { sessionId: receipt.parentSessionId, sessionFile: result.sessionId } } }));
	fs.unlinkSync(path.join(result.asyncDir, "status.json")); // foreground has no async status
	const original = open(branch);
	assert.equal(await original.notifier.deliver({ ...result, source: "foreground" }), true);
	assert.equal(original.sends.length, 1);
	original.close();
	const restored = open(branch);
	restored.start();
	assert.deepEqual(restored.sends, original.sends);
	restored.close();
	fs.writeFileSync(path.join(runtime, "receipt.json"), JSON.stringify({ ...receipt, requestId: "2_9876543210" }));
	const stale = open(branch);
	stale.start();
	assert.equal(stale.sends.length, 0);
});

test("a pending wake cannot claim a superseded Bridge request when the parent reopens", async t => {
	const { publish, open, receipt, runtime } = recovery(t);
	const branch: unknown[] = [];
	publish();
	const first = open(branch);
	await first.watcher.deliverPendingResults();
	first.close();
	fs.writeFileSync(path.join(runtime, "receipt.json"), JSON.stringify({ ...receipt, requestId: "2_9876543210" }));
	const resumed = open(branch);
	resumed.start();
	assert.equal(resumed.sends.length, 0);
	assert.deepEqual(resumed.snapshot(), []);
});
