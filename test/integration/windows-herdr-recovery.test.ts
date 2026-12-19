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
	const status = { runId, sessionId, completionOwnerId: "owner", mode: "single", state: "complete", steps: [],
		herdrTab: { state: "attached", ...tab }, herdrParentSessionId: parent, herdrBridgeRunId: bridge };
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status));
	const result = { id: runId, runId, sessionId, asyncDir, completionOwnerId: "owner", state: "complete", success: true,
		results: [{ agent: "worker", success: true, output: "verified", nativeMachine: { provider: "herdr", machineId: "local", receipt } }] };
	const publish = (value: Record<string, unknown> = result) => writeAsyncResultFile(path.join(root, `${runId}.json`), value);
	const open = (branch: unknown[] = []) => {
		const state: SubagentState = {
			baseCwd: root, currentSessionId: sessionId, supervisorOwnerSessionId: parent, completionOwnerId: "owner",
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
		const notifier = registerSubagentNotify(pi, state, { ownership, asyncDirRoot, batchConfig: { enabled: false }, sendRegistry: createCompletionSendRegistry(),
			timers: { setTimeout: fn => deferred.push(fn), clearTimeout() {} } });
		notifier.bindSession({ getSessionId: () => parent, getBranch: () => branch as never[] });
		const watcher = createResultWatcher(pi, state, root, 60_000, { notifier, ownership, asyncDirRoot });
		const close = () => { watcher.stopResultWatcher(); notifier.dispose(); };
		t.after(close);
		return { watcher, sends, close, start: () => deferred.splice(0).forEach(fn => fn()) };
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
