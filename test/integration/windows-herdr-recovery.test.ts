import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { recoveryFixture } from "../support/windows-herdr-recovery.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import registerSubagentNotify, { createCompletionSendRegistry } from "../../src/runs/background/notify.ts";
import { createResultDeliveryOwnership } from "../../src/runs/background/result-delivery-ownership.ts";
import { writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { createResultWatcher } from "../../src/runs/background/result-watcher.ts";
import { closePlacedRunPanes, openPlacedRunPanes } from "../../src/runs/shared/placed-run-panes.ts";
import type { SubagentState } from "../../src/shared/types.ts";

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

function recovery(t: TestContext) {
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
	const status = { runId, sessionId, completionOwnerId: "owner", completionOwnerProcess: { pid: process.pid }, mode: "single", state: "complete", steps: [],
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
		const pi = {
			events: { on: () => () => {}, emit() {} }, isHeld: () => false,
			appendEntry(customType: string, data: unknown) { branch.push({ type: "custom", customType, data }); },
			sendMessage(message: unknown, options: unknown) { sends.push({ message, options }); return false; },
		};
		const ownership = createResultDeliveryOwnership(state);
		const deferred: Array<() => void> = [];
		const notifier = registerSubagentNotify(pi, state, { ownership, asyncDirRoot, batchConfig: { enabled: batch }, sendRegistry: createCompletionSendRegistry(),
			timers: { setTimeout: fn => deferred.push(fn), clearTimeout() {} } });
		notifier.bindSession({ getSessionId: () => parent, getBranch: () => branch as never[] });
		const watcher = createResultWatcher(pi, state, root, 60_000, { notifier, ownership, asyncDirRoot });
		const close = () => { watcher.stopResultWatcher(); notifier.dispose(); };
		t.after(close);
		return { watcher, notifier, sends, close, start: () => deferred.splice(0).forEach(fn => fn()) };
	};
	return { publish, open, result, receipt, runtime };
}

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
	first.close();
	const replacement = open([...branch], "another-process");
	replacement.start();
	assert.equal(replacement.sends.length, 0, "the original process is still alive");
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
});
