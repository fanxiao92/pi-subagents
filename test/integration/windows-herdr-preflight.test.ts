import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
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
