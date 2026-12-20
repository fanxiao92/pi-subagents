import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createEventBus, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { createSubagentExecutor, installAsyncExecutionHooks, mockPi, tempDir } from "../support/async-execution-fixture.ts";
import type { ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";

const selectors = ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_SESSION", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HC_TERMINAL_ID", "REX_SESSION", "REX_BLOCK"];

describe("Windows Herdr native dispatch", { skip: process.platform !== "win32" }, () => {
	installAsyncExecutionHooks();
	let previous: Array<string | undefined>;
	beforeEach(() => {
		previous = selectors.map((key) => process.env[key]);
		for (const key of selectors) delete process.env[key];
	});
	afterEach(() => {
		selectors.forEach((key, i) => {
			const value = previous[i];
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		});
	});

	function insideHerdr() {
		Object.assign(process.env, {
			HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", HERDR_TAB_ID: "w1:t1", HERDR_PANE_ID: "w1:p1",
			HERDR_SESSION: "test", HERDR_SOCKET_PATH: path.join(tempDir, "private-path", "sessions", "test", "herdr.sock"),
		});
	}

	function parentSnapshot() {
		const parent = {
			workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", terminal_id: "term_parent", agent: "pi",
			agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: "session-123" },
		};
		return {
			version: "0.9.5", protocol: 22, workspaces: [{ workspace_id: "w1" }],
			tabs: [{ workspace_id: "w1", tab_id: "w1:t1" }], panes: [parent], agents: [structuredClone(parent)],
		};
	}

	async function withServer(reply: object, run: () => Promise<void>, expectSnapshot = true) {
		const requests: unknown[] = [];
		const server = net.createServer((socket) => {
			let data = "";
			socket.setEncoding("utf8").on("data", (chunk) => {
				data += chunk;
				if (!data.includes("\n")) return;
				const { id, ...request } = JSON.parse(data);
				requests.push(request);
				socket.end(`${JSON.stringify({ id, ...reply })}\n`);
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject).listen(`\\\\.\\pipe\\${process.env.HERDR_SOCKET_PATH}`, resolve);
		});
		try {
			await run();
			assert.deepEqual(requests, expectSnapshot ? [{ method: "session.snapshot", params: {} }] : []);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	function dispatchFixture(agent: Parameters<typeof makeAgent>[1] = {}, config = {}, childRuntime?: ChildRuntimeConfig) {
		return createSubagentExecutor!({
			pi: { events: createEventBus(), getSessionName: () => undefined },
			state: { baseCwd: tempDir, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null },
			config, childRuntime, asyncByDefault: false, tempArtifactsDir: tempDir,
			getSubagentSessionRoot: () => tempDir, expandTilde: (p: string) => p,
			discoverAgents: (cwd: string) => ({ agents: [makeAgent("worker", agent)], cwd, scope: "both", directories: [] }),
		});
	}

	async function refuse(reason: RegExp, params: Record<string, unknown> = {}, agent: Parameters<typeof makeAgent>[1] = {}, config = {}, ctx = makeMinimalCtx(tempDir), childRuntime?: ChildRuntimeConfig) {
		const launches: string[] = [];
		for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
			mock.method(childProcess, method, () => { launches.push(method); throw new Error("Unexpected subprocess"); });
		}
		syncBuiltinESMExports();
		try {
			const executor = dispatchFixture(agent, config, childRuntime);
			const result = await executor.executePublic("local", {
				agent: "worker", task: "private-task", machine: "local", ...params,
			}, new AbortController().signal, undefined, ctx);
			assert.deepEqual(launches, []);
			assert.equal(mockPi.sessions.length, 0);
			assert.equal(mockPi.callCount(), 0);
			assert.equal(result.details?.asyncId, undefined);
			assert.equal(result.isError, true);
			assert.doesNotMatch(JSON.stringify(result), /private-task|private-path|secret-token/u);
			assert.match(result.content[0]?.text ?? "", reason);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
		}
	}

	it("keeps ordinary native dispatch in process without probing Herdr when placement is omitted", async () => {
		insideHerdr();
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			mockPi.onCall({ output: "ordinary result" });
			const executor = dispatchFixture();
			const result = await executor.executePublic("ordinary", { agent: "worker", task: "Work", async: false, acceptance: false },
				new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, undefined, result.content[0]?.text);
			assert.match(result.content[0]?.text ?? "", /ordinary result/u);
			assert.equal(mockPi.sessions.length, 1);
			assert.equal(mockPi.sessions[0]!.launch.machine, undefined);
		}, false);
	});

	it("keeps the parent's Windows Pi search path and agent directory without copying ambient variables", async () => {
		insideHerdr();
		const { herdrPaneHost } = await import("../../src/runs/shared/herdr-pane-host.ts");
		const { getAgentDir } = await import("../../src/shared/utils.ts");
		let launch: Record<string, string> | undefined;
		const connection = { client: { async call(method: string, params: { env: Record<string, string> }) {
			if (method === "session.snapshot") return { type: "session_snapshot", snapshot: parentSnapshot() };
			assert.equal(method, "tab.create");
			launch = params.env;
			throw new Error("stop before starting Pi");
		} } } as unknown as Parameters<typeof herdrPaneHost.launch>[0];
		await assert.rejects(herdrPaneHost.launch(connection, {
			provider: "herdr", id: "local", cwd: tempDir, socket: process.env.HERDR_SOCKET_PATH!,
			windowsParent: { workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", terminalId: "term_parent", sessionId: "session-123", sessionFile: null, marker: "1:2" },
		}, "run_fixture", tempDir, { name: "pi-test", kind: "pi", args: [], environment: { PI_SUBAGENTS_HERDR_BRIDGE: "1" } }, async () => {}), /stop before starting Pi/u);
		assert.ok(launch?.PATH && launch.PATH === process.env.PATH);
		assert.ok(launch.PI_CODING_AGENT_DIR === getAgentDir());
		assert.deepEqual(Object.keys(launch).sort(), ["PATH", "PI_CODING_AGENT_DIR", "PI_SUBAGENTS_HERDR_BRIDGE"]);
	});

	it("never submits a command when the named Pi was rebound to another terminal", async () => {
		const { herdrPaneHost } = await import("../../src/runs/shared/herdr-pane-host.ts");
		const identity = { agentName: "pi-test", nativeSessionId: "session-123", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1", terminalId: "term_parent" } as Parameters<typeof herdrPaneHost.prompt>[1];
		const snapshot = parentSnapshot();
		const agents = [{ ...snapshot.agents[0], name: "different" }, { name: "pi-test", terminal_id: "other", pane_id: "w1:p2" }];
		const calls: string[] = [];
		const connection = { client: { async call(method: string) {
			calls.push(method);
			return { type: "session_snapshot", snapshot: { ...snapshot, agents } };
		} } } as unknown as Parameters<typeof herdrPaneHost.prompt>[0];
		await assert.rejects(herdrPaneHost.prompt(connection, identity, "/pi-subagents-bridge request"), /identity changed/u);
		assert.deepEqual(calls, ["session.snapshot"]);
	});

	it("rechecks a parallel checkout across clock ticks but refuses a different parent, owner or checkout", async t => {
		insideHerdr();
		const { resolveWindowsHerdrPlacement } = await import("../../src/runs/shared/herdr-machine.ts");
		const { stableJsonDigest } = await import("../../src/shared/launch-contract.ts");
		const socket = process.env.HERDR_SOCKET_PATH!;
		fs.mkdirSync(path.dirname(socket), { recursive: true });
		fs.writeFileSync(socket, "1:1234");
		const input = { cwd: tempDir, sessionId: "session-123", sessionFile: null };
		const checkout = path.join(tempDir, "writer");
		fs.mkdirSync(checkout);
		const observedAt = Date.now();
		t.mock.timers.enable({ apis: ["Date"], now: observedAt });
		// Simulate only the read-only Windows process/pipe query; keep the real snapshot RPC.
		const checks: { control: boolean; parentPid?: number; observedAt?: number }[] = [];
		const original = childProcess.execFile;
		Object.assign(childProcess, { execFile(file: string, _args: string[], options: { env: NodeJS.ProcessEnv }, done: (err: null) => void) {
			assert.equal(path.basename(file), "powershell.exe");
			checks.push(JSON.parse(options.env.PI_HERDR_CHECK!));
			done(null);
		} });
		syncBuiltinESMExports();
		try {
			const snapshot = parentSnapshot();
			const resolve = async (request: Parameters<typeof resolveWindowsHerdrPlacement>[0]) => {
				let result: Awaited<ReturnType<typeof resolveWindowsHerdrPlacement>>;
				await withServer({ result: { type: "session_snapshot", snapshot } }, async () => { result = await resolveWindowsHerdrPlacement(request); });
				return result!;
			};
			const parent = await resolve(input);
			assert.ok(typeof parent !== "string", String(parent));
			assert.equal(parent.windowsParent?.delivery?.observedAt, observedAt);
			const expected = { ...parent, cwd: checkout };
			const admission = { observedAt, placementDigest: stableJsonDigest(expected) };
			t.mock.timers.setTime(observedAt + 1);
			const placed = await resolve({ ...input, stepCwd: checkout, admission });
			assert.deepEqual(placed, expected);
			assert.partialDeepStrictEqual(checks.at(-1), { control: true, parentPid: process.pid, observedAt });

			const changed = /changed after admission.*No child launched/u;
			const recheck = { ...input, stepCwd: checkout, admission };
			assert.match(String(await resolve({ ...recheck, stepCwd: tempDir })), changed, "a different existing checkout");
			const identity = parent.windowsParent!, delivery = identity.delivery!;
			for (const [field, prior] of Object.entries({
				marker: { ...identity, marker: "1:1233" },
				session: { ...identity, sessionId: "previous-parent" },
				pid: { ...identity, delivery: { ...delivery, pid: process.pid + 1 } },
				owner: { ...identity, delivery: { ...delivery, completionOwnerId: "previous-owner" } },
				results: { ...identity, delivery: { ...delivery, resultsDir: checkout } },
			})) {
				const placementDigest = stableJsonDigest({ ...expected, windowsParent: prior });
				assert.match(String(await resolve({ ...recheck, admission: { observedAt, placementDigest } })), changed, field);
			}
			// This is a valid snapshot by itself, but not the terminal admitted above.
			for (const entry of [...snapshot.panes, ...snapshot.agents]) entry.terminal_id = "term_replaced";
			assert.match(String(await resolve(recheck)), changed, "a replacement terminal");
		} finally {
			childProcess.execFile = original;
			syncBuiltinESMExports();
		}
	});

	async function handbackFixture(t: TestContext, mode: "foreground" | "background") {
		insideHerdr();
		const { HERDR_CONTROL, registerWindowsChildControl } = await import("../../src/extension/windows-herdr-control.ts");
		const { herdrPiRunDir } = await import("../../src/runs/shared/herdr-pi-protocol.ts");
		const { placedRunJournalDir } = await import("../../src/runs/shared/placed-run-owner.ts");
		const { resultPayloadPathForSessionRun, resultPayloadPathForIndexedRun } = await import("../../src/runs/background/result-files.ts");
		const { createResultWatcher } = await import("../../src/runs/background/result-watcher.ts");
		const { createResultDeliveryOwnership } = await import("../../src/runs/background/result-delivery-ownership.ts");
		const { default: registerNotify, createCompletionSendRegistry } = await import("../../src/runs/background/notify.ts");
		const socket = process.env.HERDR_SOCKET_PATH!, sessionFile = path.join(tempDir, "parent.jsonl");
		const sessionId = "session-123", nativeSessionId = "child-456", bridgeId = "bridge_manual", runId = "original-task";
		fs.mkdirSync(path.dirname(socket), { recursive: true });
		fs.writeFileSync(socket, "1:1234");
		fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId }));
		const snapshot = parentSnapshot();
		for (const entry of [...snapshot.panes, ...snapshot.agents]) entry.agent_session = { ...entry.agent_session, kind: "path", value: sessionFile };
		const reply = { result: { type: "session_snapshot", snapshot } };
		let owner!: childProcess.ChildProcess, exited!: Promise<unknown[]>;
		let machine!: import("../../src/shared/types.ts").HerdrLocalMachineReference, ownerProcess!: { pid: number }, asyncDirRoot!: string;
		await withServer(reply, async () => {
			owner = childProcess.fork(new URL("../fixtures/herdr-handback-owner.ts", import.meta.url), [sessionId, sessionFile], {
				env: { ...process.env, PI_SUBAGENTS_TEMP_ROOT: tempDir },
			});
			exited = once(owner, "exit");
			t.after(() => { if (owner.connected) owner.disconnect(); });
			const [admission] = await Promise.race([once(owner, "message"), exited]);
			assert.ok(admission?.machine?.windowsParent, String(admission?.machine));
			({ machine, ownerProcess, asyncDirRoot } = admission);
		});
		const parent = machine.windowsParent!, { resultsDir, observedAt } = parent.delivery!;
		assert.equal(parent.delivery!.pid, owner.pid);
		assert.equal(path.dirname(resultsDir), tempDir);
		assert.equal(path.dirname(asyncDirRoot), tempDir);

		// Retained child after the native runner settled. Only the OS control check is stubbed.
		const previousDir = process.env.PI_CODING_AGENT_DIR, execFile = childProcess.execFile;
		t.after(() => {
			if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
			childProcess.execFile = execFile;
			syncBuiltinESMExports();
		});
		const pane = { workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p2", terminalId: "term_abc" };
		Object.assign(process.env, { PI_CODING_AGENT_DIR: tempDir, HERDR_TAB_ID: pane.tabId, HERDR_PANE_ID: pane.paneId });
		const dir = herdrPiRunDir(tempDir, bridgeId), agentName = `pi-${bridgeId}`, pipe = `pi-subagents-${bridgeId}-${"a".repeat(48)}`;
		const child = { ...snapshot.panes[0]!, name: agentName, tab_id: pane.tabId, pane_id: pane.paneId, terminal_id: pane.terminalId,
			agent_session: { ...snapshot.panes[0]!.agent_session, kind: "id", value: nativeSessionId } };
		snapshot.tabs.push({ workspace_id: pane.workspaceId, tab_id: pane.tabId });
		snapshot.panes.push(child);
		snapshot.agents.push(child);
		// A background launcher can exit before the original parent. It does not own the notice.
		const runner = mode === "background" ? childProcess.spawnSync(process.execPath, ["--version"]) : undefined;
		if (runner) {
			assert.equal(runner.status, 0);
			const job = path.join(asyncDirRoot, runId);
			fs.mkdirSync(job, { recursive: true });
			fs.writeFileSync(path.join(job, "status.json"), JSON.stringify({ runId, sessionId: sessionFile, mode: "single", state: "complete",
				pid: runner.pid, completionOwnerId: parent.delivery!.completionOwnerId, completionOwnerProcess: ownerProcess,
				herdrTab: { state: "attached", ...pane }, herdrParentSessionId: sessionId, herdrBridgeRunId: bridgeId }));
		}
		const launch = { ...pane, runId: bridgeId, sourceRunId: runId, parentSessionId: sessionId, parent, socket, marker: parent.marker,
			launcherId: runner ? "runner" : parent.delivery!.completionOwnerId, launcherProcess: runner ? { pid: runner.pid } : ownerProcess };
		const identity = { ...pane, runId: bridgeId, runtimeDir: dir, parentSessionId: sessionId, nativeSessionId, agentName, cwd: process.cwd() };
		fs.mkdirSync(dir, { recursive: true });
		fs.mkdirSync(placedRunJournalDir(), { recursive: true });
		fs.writeFileSync(path.join(placedRunJournalDir(), `${bridgeId}.json`), JSON.stringify({ version: 1, sourceRunId: runId, state: "ready", machine, identity }));
		fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify(launch));
		fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ runId: bridgeId, pipe }));
		fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ runId: bridgeId, pid: process.pid, nativeSessionId, socketPath: `\\\\.\\pipe\\${pipe}` }));
		fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify({ parentSessionId: sessionId, nativeSessionId, runId, requestId: "first", state: "settled", acceptanceObserved: true }));
		const checks: unknown[] = [];
		Object.assign(childProcess, { execFile(file: string, _args: string[], options: { env: NodeJS.ProcessEnv }, done: (err: null) => void) {
			assert.equal(path.basename(file), "powershell.exe");
			checks.push(JSON.parse(options.env.PI_HERDR_CHECK!));
			done(null);
		} });
		syncBuiltinESMExports();
		const events = createEventBus(), finalAssistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "latest answer" }] } as const;
		const control = registerWindowsChildControl({ events, on: () => () => {} } as never, {
			dir, bridgeId, sessionId: nativeSessionId, launch, currentSession: () => nativeSessionId, sessionFile: () => undefined,
			latestMessage: () => finalAssistant, finalGit: () => undefined, busy: () => undefined, revoke() {}, active: () => undefined,
			async release() { assert.fail("the original runner has finished"); },
		});
		t.after(control.dispose);
		control.prompt("first", "worker");
		control.take("earlier");
		const superseded = control.latest!;
		control.message({ role: "user", content: "earlier", timestamp: Date.now() });
		control.take("more");
		control.message({ role: "user", content: "more", timestamp: Date.now() });
		control.settle({ idle: true, pending: false, aborted: false, finalAssistant: finalAssistant as never });
		const id = control.latest!;
		assert.match(id, /^manual_[a-f0-9]{24}$/u);
		assert.notEqual(id, superseded);
		const publish = () => withServer(reply, async () => {
			let answer: Promise<unknown> | undefined;
			events.emit(HERDR_CONTROL, { action: "handback", sessionId: nativeSessionId, pid: process.pid,
				completionOwnerProcess: { pid: process.pid }, respond(value: Promise<unknown>) { answer = value; } });
			assert.ok(answer);
			assert.deepEqual(await answer, { ok: true, state: "automatic", runId, requestId: control.latest });
		});
		await publish();
		assert.equal(resultPayloadPathForIndexedRun(resultsDir, superseded), undefined);
		assert.partialDeepStrictEqual(checks, [{ control: true, parentPid: owner.pid, observedAt }]);
		const file = resultPayloadPathForSessionRun(resultsDir, sessionFile, id);
		assert.ok(file);
		assert.equal(resultPayloadPathForIndexedRun(resultsDir, id), file);
		const payload = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.partialDeepStrictEqual(payload, { id, runId: id, sessionId: sessionFile, completionOwnerId: parent.delivery!.completionOwnerId,
			results: [{ runId, output: "latest answer", nativeMachine: { receipt: { parentSessionId: sessionId, nativeSessionId, runId, requestId: id } } }] });

		const open = (completionOwnerId: string, branch: unknown[] = [], uuid = sessionId, currentSessionId = sessionFile, batch = false) => {
			const sent: { message: unknown; options: unknown }[] = [], deferred: Array<() => void> = [];
			const state = { baseCwd: tempDir, currentSessionId, supervisorOwnerSessionId: uuid, completionOwnerId,
				asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null, cleanupTimers: new Map(), lastUiContext: null,
				poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear() {} } };
			const pi = { events: createEventBus(), isHeld: () => false,
				appendEntry(customType: string, data: unknown) { branch.push({ type: "custom", customType, data }); },
				sendMessage(message: unknown, options: unknown) { sent.push({ message, options }); return false; } };
			const ownership = createResultDeliveryOwnership(state);
			const notifier = registerNotify(pi, state, { ownership, asyncDirRoot, sendRegistry: createCompletionSendRegistry(), batchConfig: { enabled: batch },
				timers: { setTimeout: fn => deferred.push(fn), clearTimeout() {} } });
			notifier.bindSession({ getSessionId: () => uuid, getBranch: () => branch as never[] });
			const watcher = createResultWatcher(pi, state, resultsDir, 60_000, { ownership, asyncDirRoot, notifier, coalesceDelayMs: 0, deliverIntercomResults: false });
			const close = () => { watcher.stopResultWatcher(); notifier.dispose(); };
			t.after(close);
			return { state, sent, notifier, close, scan: () => watcher.deliverPendingResults(), start: () => deferred.splice(0).forEach(fn => fn()) };
		};
		const exit = async () => { owner.send("exit"); assert.deepEqual(await exited, [0, null]); };
		const next = async () => {
			control.take("next");
			control.message({ role: "user", content: "next", timestamp: Date.now() });
			control.settle({ idle: true, pending: false, aborted: false, finalAssistant: finalAssistant as never });
			await publish();
			return control.latest!;
		};
		return { open, exit, next, id, file, payload, runId, ownerProcess, dir, asyncDirRoot, resultsDir, sessionFile,
			indexed: (key: string) => resultPayloadPathForIndexedRun(resultsDir, key),
			bySession: (key: string) => resultPayloadPathForSessionRun(resultsDir, sessionFile, key) };
	}

	for (const mode of ["foreground", "background"] as const) it(`${mode}: recovers a published manual handback exactly once when its original parent exits unread`, async t => {
		const { open, exit, file, payload, id, runId, ownerProcess, bySession, indexed } = await handbackFixture(t, mode);
		const competitor = open("competitor");
		await competitor.scan();
		assert.equal(competitor.sent.length, 0, "a live parent remains the only owner");
		assert.equal(bySession(id), file);
		await exit();
		const branch: unknown[] = [], first = open("reopened", branch), { sent } = first;
		await first.scan();
		await first.scan();
		t.diagnostic(`owner proof present=${!!payload.completionOwnerProcess}, deliveries=${sent.length}, retained=${fs.existsSync(file)}`);
		assert.equal(sent.length, 1, "the reopened parent must receive the unread handback once");
		assert.deepEqual(payload.completionOwnerProcess, ownerProcess);
		assert.partialDeepStrictEqual(sent[0], { message: { details: { runs: [{ runId: id, nativeMachine: { receipt: { runId, requestId: id } } }] } },
			options: { triggerTurn: true, deliverAs: "followUp" } });
		assert.equal(bySession(id), undefined);
		assert.equal(indexed(id), undefined);
		assert.equal(branch.length, 1);
		const contender = open("other", [...branch]);
		contender.start();
		assert.equal(contender.sent.length, 0);
		first.close(); // Pi never started the queued message. Only the session entry survives.
		const replay = open("next-parent", branch);
		replay.start();
		assert.deepEqual(replay.sent, sent, "replay the queued request under its delivery id");
		const { asyncStatusSnapshotJobsForState } = await import("../../src/runs/background/async-status-snapshot.ts");
		const jobs = asyncStatusSnapshotJobsForState(replay.state, replay.state.currentSessionId);
		assert.deepEqual(jobs.map(job => [job.asyncId, job.status, job.herdrTab?.state]), mode === "background" ? [[runId, "complete", "attached"]] : [],
			"only the original background task is observable, never a new job for the delivery id");
		assert.equal(replay.state.asyncJobs.size, 0);
		assert.equal(replay.state.cleanupTimers.size, 0);
		replay.close();
		branch.push({ type: "custom_message", ...sent[0]!.message as object });
		const { writeAsyncResultFile } = await import("../../src/runs/background/result-files.ts");
		writeAsyncResultFile(file, payload);
		const consumed = open("after-ack", branch);
		consumed.start();
		await consumed.scan();
		assert.equal(consumed.sent.length, 0, "a delivered branch entry dedupes a late file");
		assert.equal(indexed(id), undefined);
	});

	it("a held notice lease does not strand later handbacks of the same task or revive an old turn", async t => {
		const { open, next, exit, file, payload, id, indexed } = await handbackFixture(t, "background");
		const branch: unknown[] = [], original = open(payload.completionOwnerId, branch);
		await original.scan();
		assert.equal(original.sent.length, 1);
		const latest = await next();
		assert.notEqual(latest, id);
		assert.ok(indexed(latest));
		await original.scan();
		assert.equal(original.sent.length, 2, "each new handback needs its own claim");
		assert.equal(indexed(latest), undefined);
		original.close();
		await exit();
		const { writeAsyncResultFile } = await import("../../src/runs/background/result-files.ts");
		writeAsyncResultFile(file, payload);
		const resumed = open("reopened", branch);
		resumed.start();
		await resumed.scan();
		assert.deepEqual(resumed.sent, original.sent.slice(1), "only the current private receipt can replay");
		assert.equal(indexed(id), file, "keep the stale result for inspection");
	});

	it("an obsolete handback cannot suppress an unrelated queued completion on cold replay", async t => {
		const { open, exit, next, payload, sessionFile } = await handbackFixture(t, "foreground");
		const branch: unknown[] = [], first = open(payload.completionOwnerId, branch, undefined, sessionFile, true);
		const ordinary = first.notifier.deliver({ id: "other", runId: "other", sessionId: sessionFile, completionOwnerId: payload.completionOwnerId,
			state: "complete", success: true, summary: "independent" });
		const manual = first.notifier.deliver(payload);
		first.notifier.flush();
		assert.deepEqual(await Promise.all([ordinary, manual]), [true, true]);
		first.notifier.sessionShutdown("quit");
		first.close();
		await next();
		await exit();
		const replay = open("reopened", branch);
		replay.start();
		assert.equal(replay.sent.length, 1);
		assert.partialDeepStrictEqual(replay.sent[0], { message: { details: { runs: [{ runId: "other" }] } } });
	});

	it("a foreground journal cannot lend its receipt to a different async root", async t => {
		const { open, exit, payload, id, asyncDirRoot } = await handbackFixture(t, "foreground");
		await exit();
		const { checkTabDelivery } = await import("../../src/runs/background/result-delivery-ownership.ts");
		const { state } = open("restored");
		const otherRoot = path.join(tempDir, "another", path.basename(asyncDirRoot));
		assert.equal(checkTabDelivery({ ...payload, asyncDir: asyncDirRoot }, id, state, otherRoot), "unknown");
		assert.equal(checkTabDelivery(payload, id, state, asyncDirRoot), "verified");
		const { placedRunJournalDir } = await import("../../src/runs/shared/placed-run-owner.ts");
		const journal = path.join(placedRunJournalDir(), "bridge_manual.json");
		fs.renameSync(journal, path.join(placedRunJournalDir(), "different_bridge.json"));
		assert.equal(checkTabDelivery(payload, id, state, asyncDirRoot), "unknown", "the journal must belong to this bridge");
	});

	it("never accepts a retained handback a second time under an attached runner's task id", async t => {
		const { open, exit, payload, id, runId, resultsDir, indexed } = await handbackFixture(t, "background");
		const { resultFilePath, writeAsyncResultFile } = await import("../../src/runs/background/result-files.ts");
		await exit();
		writeAsyncResultFile(resultFilePath(resultsDir, runId), { ...payload, id: runId, runId });
		const reader = open("reopened");
		await reader.scan();
		assert.equal(reader.sent.length, 1, "only the private handback address can deliver");
		assert.equal(indexed(id), undefined);
		assert.ok(indexed(runId));
	});

	it("checks the private bridge, exact owner and latest control before a manual file or pending notice can wake", async t => {
		const { open, exit, payload, id, file, dir, asyncDirRoot, runId, bySession } = await handbackFixture(t, "background");
		const { checkTabDelivery } = await import("../../src/runs/background/result-delivery-ownership.ts");
		const { buildCompletionDetails, PENDING_NOTICE_ENTRY } = await import("../../src/runs/background/notify.ts");
		const branch = [{ type: "custom", customType: PENDING_NOTICE_ENTRY, data: { message: {
			customType: "subagent-notify", content: payload.summary, details: { runs: [buildCompletionDetails(payload)] },
		} } }];
		await exit();
		for (const reader of [open("wrong-uuid", branch, "another"), open("wrong-file", branch, undefined, "different-file")]) {
			reader.start();
			await reader.scan();
			assert.equal(reader.sent.length, 0);
		}
		const reader = open("restored");
		const verify = (value = payload) => checkTabDelivery(value, id, reader.state, asyncDirRoot);
		assert.equal(verify(), "verified");
		for (const patch of [{ completionOwnerId: "another" }, { completionOwnerProcess: { pid: process.pid } },
			{ completionOwnerProcess: undefined }, { results: [] }, { runId }, { mode: "workflow" }, { success: false }]) {
			assert.equal(verify({ ...payload, ...patch }), "unknown", JSON.stringify(patch));
		}
		const status = path.join(asyncDirRoot, runId, "status.json"), control = path.join(dir, "control.json");
		const changes: Array<[string, object]> = [
			[control, { state: "manual" }], [control, { requestId: "old" }], [control, { nativeSessionId: "other" }],
			[status, { state: "failed" }], [status, { herdrBridgeRunId: undefined }], [status, { completionOwnerProcess: { pid: process.pid } }],
			[path.join(dir, "receipt.json"), { acceptanceObserved: false }], [path.join(dir, "launch.json"), { terminalId: "term_def" }],
			[path.join(dir, "manifest.json"), { nativeSessionId: "different" }], [path.join(dir, "manifest.json"), { socketPath: "other" }],
			[path.join(dir, "launch.json"), { socket: "other" }], [control, { deliveryId: runId }], [control, { ok: false }],
			[path.join(dir, "manifest.json"), { pid: undefined }], [path.join(dir, "launch.json"), { launcherId: undefined }],
		];
		for (const [name, change] of changes) {
			const original = fs.readFileSync(name, "utf8");
			fs.writeFileSync(name, JSON.stringify({ ...JSON.parse(original), ...change }));
			assert.equal(verify({ ...payload, asyncDir: dir }), "unknown", `${path.basename(name)} ${JSON.stringify(change)}`);
			const replay = open("restored", [...branch]);
			replay.start();
			assert.equal(replay.sent.length, 0);
			replay.close();
			if (name === control && "state" in change) {
				await reader.scan(); // The indexed file can become visible before the final control write.
				assert.equal(reader.sent.length, 0);
				assert.equal(bySession(id), file);
			}
			fs.writeFileSync(name, original);
		}
		await reader.scan();
		assert.equal(reader.sent.length, 1);
		assert.equal(bySession(id), undefined);
		reader.close();
		const collision = path.join(asyncDirRoot, id);
		fs.mkdirSync(collision);
		fs.writeFileSync(path.join(collision, "status.json"), JSON.stringify({ runId: id, mode: "single" }));
		assert.equal(verify(), "unknown");
		const replay = open("restored", branch);
		replay.start();
		assert.equal(replay.sent.length, 0, "a pending notice cannot bypass a delivery id collision");
	});

	it("refuses colliding Windows checkout keys before either parallel task reaches placement", async () => {
		insideHerdr();
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			const result = await dispatchFixture().executePublic("parallel-conflict", {
				workflow: "parallel", args: { tasks: [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }] },
				async: false, machine: "local", taskWorktrees: { spec: "spec-1", baseCommit: "a".repeat(40), keys: ["api", "API"] },
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /taskWorktrees.*distinct/i);
			assert.equal(mockPi.callCount(), 0);
		}, false);
	});

	it("rejects an unsafe second checkout key before opening the first grant or contacting the host", async () => {
		insideHerdr();
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			for (const key of ["../ui", "CON", "ui.name"]) {
				const result = await dispatchFixture().executePublic("parallel-invalid", {
					workflow: "parallel", args: { tasks: [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }] },
					async: false, machine: "local", taskWorktrees: { spec: "spec-1", baseCommit: "a".repeat(40), keys: ["api", key] },
				}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
				assert.equal(result.isError, true);
				assert.match(result.content[0]?.text ?? "", /taskWorktrees.*key/i);
				assert.equal(mockPi.callCount(), 0);
			}
		}, false);
	});

	it("never drops explicit task isolation or combines it with native managed worktrees", async () => {
		const tasks = [{ agent: "worker", task: "first" }, { agent: "worker", task: "second" }];
		const taskWorktrees = { spec: "s1", baseCommit: "a".repeat(40), keys: ["api", "ui"] };
		for (const overrides of [{ machine: undefined }, { worktree: true }, { args: { tasks: [{ ...tasks[0], cwd: tempDir }, tasks[1]] } }, { args: { tasks: tasks.slice(1) } }, { reuseFrom: "old" }]) {
			const result = await dispatchFixture().executePublic("parallel-refusal", {
				workflow: "parallel", args: { tasks }, async: false, machine: "local", taskWorktrees, ...overrides,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /taskWorktrees/u);
			assert.equal(mockPi.callCount(), 0);
		}
	});

	it("asks for the missing Herdr TUI host instead of starting a background substitute", async () => {
		await refuse(/start Pi inside a Herdr TUI pane/iu, { async: true });
	});

	it("rejects unsupported native contracts instead of weakening them to fit a pane", async () => {
		insideHerdr();
		await refuse(/permission rules/iu, {}, { permissions: { write: "deny" } });
		await refuse(/permission rules/iu, { async: true }, {}, { permissions: { rules: { edit: "ask" } } });
		await refuse(/extensions/iu, {}, { extensions: ["private-path"] });
		await refuse(/fresh context/iu, { context: "fork" });
		await refuse(/tool budget/iu, { toolBudget: { hard: 1 } });
		await refuse(/managed worktrees/iu, { worktree: true });
		await refuse(/managed worktrees/iu, {}, {}, { worktree: true });
		await refuse(/native Pi children only/iu, {}, { runner: { type: "external-cli", adapter: "codex-exec", command: "codex" } });
	});

	it("reports incompatible execution modes before trying to reach the server", async () => {
		insideHerdr();
		await refuse(/fast mode/iu, { fast: true });
		await refuse(/fresh context/iu, { context: "profile" }, { defaultContext: "fork" });
		await refuse(/outputSchema/u, {}, { outputSchema: { type: "object" } });
		await refuse(/MCP direct tools/u, {}, { mcpDirectTools: ["secret-token"] });
		await refuse(/launcher/iu, { async: true }, { launcher: "secret-token" });
	});

	it("cannot move a nested delegation or its mandatory host extensions to a pane", async () => {
		insideHerdr();
		const runtime = { depth: 1, maxDepth: 2, fanoutChild: false };
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			await refuse(/nested delegation/iu, {}, {}, {}, undefined, runtime);
			await refuse(/extensions/iu, {}, {}, {}, undefined, {
				...runtime, requiredExtensions: [{ id: "host", path: path.join(tempDir, "private-path"), requireForAllRunners: true }],
			});
		}, false);
	});

	it("rejects a missing, nonlocal or mismatched Herdr control endpoint even inside another terminal", async () => {
		insideHerdr();
		process.env.REX_SESSION = "session:decoy";
		process.env.HC_TERMINAL_ID = "decoy";
		process.env.HERDR_SESSION = "wrong";
		await refuse(/Herdr session.*socket/iu);
		process.env.HERDR_SOCKET_PATH = "\\\\other\\pipe\\private-path";
		await refuse(/Herdr session.*socket/iu);
		delete process.env.HERDR_SOCKET_PATH;
		await refuse(/Herdr session.*socket/iu);
	});

	it("requires a live read-only control connection and keeps server errors private", async () => {
		insideHerdr();
		await refuse(/cannot read.*Herdr server.*reconnect/iu);
		await withServer({ error: { message: "secret-token private-path" } }, () => refuse(/cannot read.*Herdr server.*reconnect/iu));
	});

	it("refuses an unverified TUI release or protocol before creating a window", async () => {
		insideHerdr();
		for (const snapshot of [{ version: "0.9.5", protocol: 21 }, { version: "secret-token", protocol: 22 }]) {
			await withServer({ result: { type: "session_snapshot", snapshot } }, () => refuse(/Herdr TUI 0\.9\.5.*protocol 22/u));
		}
	});

	it("does not probe a host with incomplete parent selectors", async () => {
		insideHerdr();
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			for (const selector of ["HERDR_WORKSPACE_ID", "HERDR_TAB_ID"]) {
				insideHerdr();
				delete process.env[selector];
				await refuse(/parent workspace.*pane.*restart Pi/iu);
			}
		}, false);
	});

	it("requires one parent workspace, tab, pane and terminal, independent of the child directory", async () => {
		insideHerdr();
		const cwd = path.join(tempDir, "private-path 子目录");
		fs.mkdirSync(cwd);
		const snapshot = parentSnapshot(), pane = snapshot.panes[0]!;
		for (const mismatch of [
			{ workspaces: [] }, { tabs: [{ tab_id: "w1:t1", workspace_id: "w2" }] },
			{ panes: [{ ...pane, workspace_id: "w2" }] }, { panes: [{ ...pane, tab_id: "w1:t2" }] },
			{ panes: [{ ...pane, pane_id: "w1:p2" }] }, { panes: [pane, pane] },
			{ panes: [{ ...pane, terminal_id: "" }] }, { panes: [pane, { ...pane, pane_id: "w1:p2" }] },
		]) {
			await withServer({ result: { type: "session_snapshot", snapshot: { ...snapshot, ...mismatch } } },
				() => refuse(/parent workspace.*pane.*restart Pi/iu, { cwd }));
		}
	});

	it("reports a missing native parent identity without contacting the pane", async () => {
		insideHerdr();
		const ctx = makeMinimalCtx(tempDir);
		ctx.sessionManager.getSessionId = () => "";
		const reason = /parent Pi session.*restart Pi/iu;
		await withServer({ error: { message: "unexpected probe" } }, async () => {
			await refuse(reason, {}, {}, {}, ctx);
			await refuse(reason, { machine: undefined }, { machine: "local" }, {}, ctx);
			ctx.sessionManager.getSessionFile = () => path.join(tempDir, "private-path.jsonl");
			await refuse(reason, {}, {}, {}, ctx);
		}, false);
	});

	it("won't trust a recycled pane or conflicting parent Pi session reports", async () => {
		insideHerdr();
		const snapshot = parentSnapshot(), parent = snapshot.panes[0]!;
		const stale = { ...parent, agent_session: { ...parent.agent_session, value: "secret-token" } };
		const duplicate = { ...parent, pane_id: "w1:p2", terminal_id: "other" };
		for (const mismatch of [
			{ panes: [stale], agents: [stale] }, { agents: [stale] }, { agents: [] },
			{ panes: [{ ...parent, agent_session: null }] }, { agents: [{ ...parent, agent: "other" }] },
			{ agents: [{ ...parent, terminal_id: "other" }] }, { panes: [parent, duplicate], agents: [parent, duplicate] },
			{ panes: [{ ...parent, agent_session: { ...parent.agent_session, source: "other" } }] },
		]) {
			await withServer({ result: { type: "session_snapshot", snapshot: { ...snapshot, ...mismatch } } },
				() => refuse(/parent Pi session.*integration/iu, { async: true }));
		}
		const ctx = makeMinimalCtx(tempDir);
		ctx.sessionManager.getSessionFile = () => path.join(tempDir, "private-path.jsonl");
		await withServer({ result: { type: "session_snapshot", snapshot } },
			() => refuse(/parent Pi session.*integration/iu, {}, {}, {}, ctx));
	});

	it("refuses a lookalike control pipe without a Herdr server ownership marker even when Pi identities match", async () => {
		insideHerdr();
		const cwd = path.join(tempDir, "private-path 子目录");
		fs.mkdirSync(cwd);
		const snapshot = parentSnapshot();
		const unavailable = /cannot verify.*Herdr server.*owner/iu;
		await withServer({ result: { type: "session_snapshot", snapshot } }, () => refuse(unavailable, { cwd }));

		// Persisted Pi in the default Herdr session, with placement selected by the agent.
		delete process.env.HERDR_SESSION;
		process.env.HERDR_SOCKET_PATH = path.join(tempDir, "private-path", "herdr.sock");
		const ctx = makeMinimalCtx(tempDir), file = path.join(tempDir, "private-path.jsonl");
		ctx.sessionManager.getSessionFile = () => file;
		for (const parent of [...snapshot.panes, ...snapshot.agents]) {
			parent.agent_session = { ...parent.agent_session, kind: "path", value: file };
		}
		await withServer({ result: { type: "session_snapshot", snapshot } },
			() => refuse(unavailable, { async: true, machine: undefined, cwd }, { machine: "local" }, {}, ctx));
	});

	it("requires a real local working directory without disclosing the requested path", async () => {
		insideHerdr();
		const file = path.join(tempDir, "private-path 文件");
		fs.writeFileSync(file, "");
		for (const cwd of [file, "private-path missing", "C:private-path", "\\\\private-path\\share"]) {
			await refuse(/cwd.*existing local directory/iu, { cwd });
		}
	});
});
