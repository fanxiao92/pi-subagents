import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SocketRpcClient } from "../../src/runs/shared/herdr-connection.ts";
import { acquireTaskWorktree } from "../../src/runs/shared/worktree.ts";
import { readParallelHandoffManifest, taskHandoffPath } from "../../src/runs/shared/parallel-handoff.ts";
import type { SingleResult } from "../../src/shared/types.ts";
import { continuationFixture } from "../support/windows-herdr-continuation.ts";

// Opt in only. The Pi CLIs, Herdr TUI server, tool calls and Git checkouts are real.
// A loopback model supplies deterministic completions. No Pi events or results are injected.
const enabled = process.platform === "win32" && process.env.PI_SUBAGENTS_WINDOWS_HERDR_LIVE === "1";
const executable = (name: string) => execFileSync("where.exe", [name], { encoding: "utf8" }).split(/\r?\n/u)[0]!;
async function until<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
	const end = Date.now() + 60_000;
	do { const value = await read(); if (value) return value; await delay(100); } while (Date.now() < end);
	throw new Error(`Did not observe ${what}`);
}

// A missing writer, a reused PID or an inaccessible process is not proof of exit.
function writersExited(log: string, background: boolean, children: number): boolean {
	const expected = new Map([["parent", 1], ["child", children], ["runner", background ? children : 0]]);
	const pids = new Set<number>();
	for (const entry of log.trimEnd().split("\n")) {
		const match = /^(parent|child|runner):([1-9]\d*)$/u.exec(entry);
		if (!match || !expected.get(match[1]!)) return false;
		expected.set(match[1]!, expected.get(match[1]!)! - 1);
		const pid = Number(match[2]);
		if (pids.has(pid)) return false;
		pids.add(pid);
		if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
		try { process.kill(pid, 0); return false; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
	}
	return [...expected.values()].every(count => count === 0);
}

const scenarios = [
	"foreground", "background", "wrong-channel", "interrupted", "lost-result",
	"parallel", "parallel-background", "parallel-conflict", "parallel-interrupted",
	"idle-resume", "busy-follow-up",
] as const;
const host = process.env.PI_SUBAGENTS_WINDOWS_HERDR_HOST;
for (const scenario of scenarios) for (const shell of scenario === "foreground" || scenario === "parallel" ? ["PowerShell", "Git Bash"] : scenario === "parallel-interrupted" ? ["PowerShell"] : ["Git Bash"]) test(`Windows Herdr: ${shell} ${scenario} native delegation`, { skip: !enabled || (scenario.startsWith("parallel") && !host) }, async (t) => {
	const parallel = scenario.startsWith("parallel"), interrupted = scenario === "parallel-interrupted";
	const asyncBatch = scenario === "parallel-background";
	if (parallel) assert.ok(host && fs.statSync(host).isFile(), "Set PI_SUBAGENTS_WINDOWS_HERDR_HOST to the isolated pi-herdr-subagents src/index.js");
	const continuation = scenario === "idle-resume" || scenario === "busy-follow-up";
	const background = scenario === "background" || continuation, fault = scenario === "wrong-channel" || scenario === "interrupted";
	const herdr = executable("herdr.exe"), git = executable("git.exe");
	assert.equal(execFileSync(herdr, ["--version"], { encoding: "utf8" }).trim(), "herdr 0.9.5");
	const gitRoot = path.resolve(execFileSync(git, ["--exec-path"], { encoding: "utf8" }).trim(), "../../..");
	const terminal = shell === "PowerShell" ? executable("pwsh.exe") : path.join(gitRoot, "usr", "bin", "bash.exe");
	assert.ok(fs.existsSync(terminal));
	const integration = execFileSync("gh", ["api", "repos/herdrdev/herdr/git/blobs/276c964daf6a61f593ab3a8d3f7c1e0ed626d1b1", "-H", "Accept: application/vnd.github.raw+json"]);
	assert.equal(createHash("sha1").update(`blob ${integration.length}\0`).update(integration).digest("hex"), "276c964daf6a61f593ab3a8d3f7c1e0ed626d1b1");
	const session = `psa-${randomUUID().slice(0, 12)}`, root = fs.realpathSync.native(fs.mkdtempSync(path.resolve(parallel ? os.tmpdir() : "node_modules", "psa-live-")));
	const original = fs.lstatSync(root, { bigint: true }), writers = path.join(root, "writers.log");
	const ownerFile = path.join(root, ".fixture-owner"), nonce = randomUUID();
	fs.writeFileSync(ownerFile, nonce, { flag: "wx" });
	const retain = (reason: string) => t.diagnostic(`retained ${path.basename(root)}: ${reason}`);
	t.diagnostic(`isolated ${session} (${path.basename(root)})`);
	t.after(() => { if (!("passed" in t) || t.passed !== true) retain("test failed or success not confirmed"); });
	const bin = path.join(root, "bin"), parent = path.join(root, "parent 父"), child = path.join(root, "child 子"), agent = path.join(root, "pi agent");
	const config = path.join(root, "herdr"), socket = path.join(config, "sessions", session, "herdr.sock");
	for (const dir of [config, bin, parent, child, path.join(agent, "agents")]) fs.mkdirSync(dir, { recursive: true });
	const system = process.env.SystemRoot!, cmd = path.join(system, "System32");
	// Allowlist: never inherit the invoking pane, provider variables, real Pi directory or a system pi executable.
	const env = { SystemRoot: system, WINDIR: system, ComSpec: path.join(cmd, "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD",
		PATH: [bin, path.dirname(process.execPath), path.dirname(git), path.dirname(terminal), system, cmd, path.join(cmd, "WindowsPowerShell", "v1.0")].join(";"),
		HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root,
		TEMP: root, TMP: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL",
		...(parallel ? { PI_HERDR_MAX_PANES: "2", PI_HERDR_STATUS: "0" } : {}),
		HERDR_CONFIG_PATH: path.join(config, "config.toml"), HERDR_SESSION: session, TERM: "xterm-256color", PSA_BIN: bin };
	// Pass PATH explicitly at pane creation. Otherwise portable-pty reloads the registry PATH.
	const cli = path.resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
	// Negative cases replace only the isolated child process, never the parent/runner or its event stream.
	const stub = path.join(bin, "interrupted.cjs"), attempts = path.join(root, "starts.txt");
	if (fault) fs.writeFileSync(stub, `const fs = require('node:fs'), path = require('node:path');
const dir = process.env.PI_SUBAGENTS_HERDR_RUNTIME_DIR;
fs.appendFileSync(${JSON.stringify(writers)}, 'child:' + process.pid + '\\n');
fs.appendFileSync(${JSON.stringify(attempts)}, 'start\\n');
if (${scenario === "wrong-channel"}) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
  protocol: 1, windowsBridge: 1, packageVersion: '0.90.0', piVersion: '1.2.0', runId: process.env.PI_SUBAGENTS_HERDR_RUN_ID,
  socketPath: ${JSON.stringify(`\\\\.\\pipe\\${socket}`)}, nativeSessionId: 'decoy', pid: process.pid
}), {flag:'wx'});
process.exitCode = 7;`);
	const interrupt = fault ? `if defined PI_SUBAGENTS_HERDR_BRIDGE (\r\n"${process.execPath}" "${stub}"\r\nexit /b 7\r\n)\r\n` : "";
	fs.writeFileSync(path.join(bin, "pi.cmd"), `@echo off\r\n${interrupt}"${process.execPath}" "${cli}" --offline --no-approve --no-context-files %*\r\n`);
	fs.writeFileSync(env.HERDR_CONFIG_PATH, `onboarding = false\n[terminal]\ndefault_shell = ${JSON.stringify(terminal)}\nshell_mode = "non_login"\n[update]\nversion_check = false\nmanifest_check = false\n`);
	for (const cwd of [parent, child]) execFileSync(git, ["init", "-q"], { cwd, env });
	const proof = randomUUID(), followUp = randomUUID(), reply = path.join(root, "reply.txt");
	fs.writeFileSync(path.join(child, "proof.txt"), proof);
	execFileSync(git, ["add", "proof.txt"], { cwd: child, env });
	execFileSync(git, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"], { cwd: child, env });
	const gitIn = (cwd: string, ...args: string[]) => execFileSync(git, args, { cwd, env, encoding: "utf8" }).trim();
	const source = path.join(parent, "app 子"), keys = ["api", "ui"], started = new Set<string>();
	const file = "same.txt";
	if (parallel) {
		fs.mkdirSync(source);
		fs.writeFileSync(path.join(source, file), "original");
		gitIn(source, "add", file);
		gitIn(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
	}
	const parentState = () => [gitIn(parent, "rev-parse", "HEAD"), gitIn(parent, "symbolic-ref", "HEAD"), gitIn(parent, "status", "--porcelain", "--untracked-files=all"), fs.readFileSync(path.join(source, file), "utf8")];
	const baseline = parallel ? parentState() : [];
	const conflict = scenario === "parallel-conflict" ? await acquireTaskWorktree({
		cwd: source, spec: "s1", task: "ui", baseCommit: baseline[0]!, runId: randomUUID(), parentSessionId: randomUUID(),
		baseDir: path.join(root, "worktrees"),
	}) : undefined;
	const priorGrant = conflict && fs.readFileSync(conflict.handoffPath, "utf8");
	if (scenario === "parallel" && shell === "PowerShell") {
		const dir = path.join(agent, "extensions", "subagent");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ asyncByDefault: false }));
	}
	const integrationFile = path.join(agent, "herdr-agent-state.ts");
	fs.writeFileSync(integrationFile, integration);
	const observer = path.join(agent, "observer.ts"), observed = path.join(root, "observed.jsonl");
	const readEvents = () => fs.existsSync(observed) ? fs.readFileSync(observed, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
	const fixture = continuation ? continuationFixture(parent, child, scenario === "busy-follow-up", readEvents, until) : undefined;
	fs.writeFileSync(observer, `import { appendFileSync } from 'node:fs';
export default function(pi) {
  if (process.argv[1] !== ${JSON.stringify(cli)}) throw new Error('Wrong test Pi executable');
  const writer = (role, pid) => appendFileSync(${JSON.stringify(writers)}, role + ':' + pid + '\\n');
  writer(process.env.PI_SUBAGENTS_HERDR_BRIDGE ? 'child' : 'parent', process.pid);
  const record = value => appendFileSync(${JSON.stringify(observed)}, JSON.stringify(value) + '\\n');
  if (${parallel}) pi.on('session_start', (_, ctx) => record({status:'session', id:ctx.sessionManager.getSessionId(), pane:process.env.HERDR_PANE_ID, cwd:process.cwd()}));
  if (process.env.PI_SUBAGENTS_HERDR_BRIDGE) {
    pi.on('message_end', ({message}) => {
      if (message.role === 'assistant' && message.content.some(c => c.text === 'interactive ${followUp}')) appendFileSync(${JSON.stringify(reply)}, 'seen');
    });
    if (${scenario === "lost-result"} || (${interrupted} && process.cwd() === ${JSON.stringify(path.join(root, "worktrees", path.basename(parent), "s1", "api", path.basename(source)))})) pi.on('before_agent_start', () => {
      // The dedicated test child disappears after consuming the prompt, before any model call.
      appendFileSync(${JSON.stringify(attempts)}, 'received\\n');
      process.exit(7);
    });
    return;
  }
  ${fixture?.observer ?? ""}
  if (${parallel}) pi.events.on('subagents:rpc:v1:request', ({method, requestId}) => { if (method === 'status' && !requestId.startsWith('probe-')) record({status:'host-probe'}); });
  pi.events.on('task:subagent:lifecycle', ({id, status, herdrTab, workflowKey}) => record({id, status, herdrTab, workflowKey}));
  if (${asyncBatch}) pi.events.on('subagent:async-complete', ({runId, mode, state, summary, results}) => {
    if (mode === 'workflow') record({id:runId, status:'batch', state, summary, results:results?.map(({workflowKey,runId,nativeMachine,output}) => ({workflowKey,runId,nativeMachine,output}))});
  });
  pi.events.on('subagent:async-started', ({id, pid, herdrTab, workflowKey, mode}) => {
    if (mode === 'workflow') return record({id, status:'coordinator'});
    writer('runner', pid);
    record({id, status: 'queued', herdrTab, workflowKey});
    if (${continuation}) return;
    let n = 0;
    const timer = setInterval(() => {
      const requestId = 'probe-' + id + '-' + (++n);
      const off = pi.events.on('subagents:rpc:v1:reply:' + requestId, reply => {
        off();
        const roots = reply.data?.asyncSnapshot?.runs ?? [];
        const run = roots.find(run => run.id === id) ?? roots.flatMap(r => r.children ?? []).find(step => step.runId === id);
        if (run) record({id, status: run.state, herdrTab: run.herdrTab, workflowKey});
        if (run && !['queued','running'].includes(run.state)) clearInterval(timer);
      });
      pi.events.emit('subagents:rpc:v1:request', {version: 1, requestId, method: 'status', params: {}});
      if (n >= 240) clearInterval(timer);
    }, 250);
  });
  pi.on('tool_execution_end', event => {
    if (event.toolName === 'subagent') record({status: 'result', machine: event.result?.details?.results?.[0]?.nativeMachine,
      results: ${parallel} ? event.result?.details?.results?.map(({workflowKey,runId,nativeMachine}) => ({workflowKey,runId,nativeMachine})) : undefined});
  });
}`);
	fs.writeFileSync(path.join(agent, "agents", "tabcheck.md"), `---\nname: tabcheck\ndescription: Check local evidence\ntools: ${parallel ? "bash" : "read"}\n---\nReturn the requested evidence.`);
	const extension = path.resolve(process.env.PI_SUBAGENTS_WINDOWS_HERDR_EXTENSION ?? "index.ts");
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "local", defaultThinkingLevel: "off", defaultProjectTrust: "never", extensions: [integrationFile, extension, observer, ...(parallel ? [path.resolve(host!)] : [])], subagents: { asyncByDefault: false } }));
	const completed = (e: { status: string }) => e.status === "completed" || e.status === "complete";
	let parentResult: string | undefined, readResult: string | undefined, dispatches = 0;
	const model = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { messages, tools } = JSON.parse(body);
		const isParent = tools?.some((tool: { function: { name: string } }) => tool.function.name === "subagent");
		const last = messages.at(-1);
		const tool = isParent ? "subagent" : parallel ? "bash" : "read";
		const key = keys.find(k => JSON.stringify(messages).includes(`${k}-${proof}`));
		const args = parallel ? isParent ? {
			tasks: keys.map(k => ({ agent: "tabcheck", task: `Commit ${k}-${proof} in ${file}` })), cwd: source, async: asyncBatch, output: false,
			options: { machine: "local", acceptance: false, taskWorktrees: { spec: "s1", baseCommit: baseline[0], keys } },
		} : { command: `echo ${key}-${proof} > ${file} && git add ${file} && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm ${key} && git rev-parse HEAD` }
			: isParent ? { agent: "tabcheck", task: "Read proof.txt once", cwd: child, async: background, options: { machine: "local", acceptance: false } } : { path: "proof.txt" };
		let delta: object;
		if (fixture) {
			delta = await fixture.respond(isParent, messages);
		} else if (!isParent && last.role === "user" && JSON.stringify(last.content).includes(followUp)) {
			delta = { content: `interactive ${followUp}` };
		} else if (parallel && !isParent && last.role === "tool") {
			const head = JSON.stringify(last.content).match(/[0-9a-f]{40}/u)?.[0];
			// Do not tell the parent a SHA: only the native result can supply Git identity.
			// A long report must not push either checkout out of the workflow summary preview.
			const report = asyncBatch && key === "api" ? " details".repeat(160) : "";
			delta = { content: head ? `committed ${key}${report}` : `commit failed ${key}` };
		} else if (parallel && !isParent && (!key || started.has(key))) {
			delta = { content: "unexpected writer" };
		} else if (last.role === "tool" || (isParent && dispatches > 0)) {
			if (isParent) parentResult = JSON.stringify(last.content); else readResult = JSON.stringify(last.content);
			delta = { content: isParent ? "observed" : readResult?.includes(proof) ? `verified ${proof}` : "invalid evidence" };
		} else {
			if (isParent) dispatches++;
			if (parallel && !isParent) {
				started.add(key!);
				// Both Pis must be in flight; settle the second through the real bridge first.
				if (!interrupted) await until(() => res.destroyed || (started.size === 2 && (key === "ui" || readEvents().some(e => e.workflowKey === "task-2" && completed(e)))), "both writers and reverse completion");
				if (res.destroyed) return;
			}
			delta = { tool_calls: [{ index: 0, id: `call_${tool}`, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] };
		}
		res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
		for (const [fragment, reason] of [[{ role: "assistant", ...delta }, null], [{}, "content" in delta ? "stop" : "tool_calls"]]) {
			res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "local", choices: [{ index: 0, delta: fragment, finish_reason: reason }] })}\n\n`);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>(resolve => { model.close(() => resolve()); model.closeAllConnections(); }));
	const addr = model.address(); assert.ok(addr && typeof addr === "object");
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, api: "openai-completions", apiKey: "offline-fixture", models: [{ id: "local" }] } } }));
	const server = spawn(herdr, ["--session", session, "server"], { env, cwd: parent, windowsHide: true, stdio: "ignore" });
	await until(() => { assert.equal(server.exitCode, null); return fs.existsSync(socket); }, "a private Herdr socket marker");
	const marker = fs.readFileSync(socket, "utf8");
	assert.equal(marker.split(":")[0], String(server.pid));
	t.after(async () => {
		if (fs.existsSync(socket) && fs.readFileSync(socket, "utf8") === marker && server.exitCode === null) {
			execFileSync(herdr, ["--session", session, "server", "stop"], { cwd: parent, env, windowsHide: true });
			await until(() => !fs.existsSync(socket) && (server.exitCode !== null || server.signalCode !== null), "isolated server shutdown");
		}
		if (parallel) {
			assert.equal(server.exitCode, 0);
			assert.equal(fs.existsSync(socket), false);
			return retain("parallel Git and session evidence");
		}
		if (!("passed" in t) || t.passed !== true) return;
		if (server.exitCode !== 0 || fs.existsSync(socket)) return retain("server exit not confirmed");
		// Never enumerate or recover other psa-live-* directories, including previous failures.
		let reason = "fixture ownership changed or could not be verified";
		try {
			const current = fs.lstatSync(root, { bigint: true });
			if (!current.isDirectory() || current.ino === 0n || current.dev !== original.dev || current.ino !== original.ino
				|| fs.realpathSync.native(root) !== root || !fs.lstatSync(ownerFile).isFile() || fs.readFileSync(ownerFile, "utf8") !== nonce) return retain(reason);
			reason = "Pi, stub or background writer exit not confirmed";
			if (!fs.lstatSync(writers).isFile() || !writersExited(fs.readFileSync(writers, "utf8"), background, continuation ? 2 : 1)) return retain(reason);
			reason = "fixture cleanup could not finish";
			fs.rmSync(root, { recursive: true });
			t.diagnostic(`cleaned ${path.basename(root)} after server and writer exit`);
		} catch { retain(reason); }
	});
	const rpc = new SocketRpcClient(`\\\\.\\pipe\\${socket}`);
	const snapshot = async () => (await rpc.call<{ snapshot: { version: string; protocol: number; focused_pane_id: string; workspaces: unknown[]; panes: unknown[]; tabs: { tab_id: string; label?: string; workspace_id: string }[]; agents: { terminal_id: string; pane_id: string; name?: string; agent_session?: object; agent: string; tab_id: string; workspace_id: string }[] } }>("session.snapshot")).snapshot;
	const before = await snapshot();
	assert.equal(before.version, "0.9.5"); assert.equal(before.protocol, 22);
	const launch = { cwd: parent, env: { PATH: env.PATH, PI_CODING_AGENT_DIR: agent } };
	// Exercise Herdr's real 9 -> A transition before taking the baseline, without launching extra Pis.
	if (scenario === "background") for (let i = 0; i < 9; i++) await rpc.call("workspace.create", { ...launch, focus: false });
	const created = await rpc.call<{ root_pane: { pane_id: string; workspace_id: string } }>("workspace.create", { ...launch, focus: true });
	const pane = created.root_pane.pane_id;
	const letteredChild = scenario === "foreground" && shell === "Git Bash";
	const check = `if ((Get-Command pi -ErrorAction SilentlyContinue).Source -eq (Join-Path $env:PSA_BIN 'pi.cmd')) { 'isolated' } else { 'other' }`;
	const command = `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$r = ${check}; [IO.File]::WriteAllText((Join-Path $env:PSA_BIN 'probe'), $r)`, "utf16le").toString("base64")}`;
	execFileSync(herdr, ["--session", session, "pane", "run", pane, command], { cwd: parent, env, windowsHide: true });
	const probe = path.join(bin, "probe");
	await until(() => fs.existsSync(probe), "private shell resolution");
	assert.equal(fs.readFileSync(probe, "utf8"), "isolated", "Herdr resolved pi outside the isolated test bin; not launching");
	await until(async () => {
		try { return await rpc.call("agent.start", { name: "parent", kind: "pi", pane_id: pane, args: [] }); }
		catch (error) { if ((error as { code?: string }).code !== "agent_pane_busy") throw error; return undefined; }
	}, "available private shell");
	const owner = await until(async () => (await snapshot()).agents.find(a => a.pane_id === pane && a.agent_session), "interactive parent Pi identity");
	await rpc.call("agent.wait", { target: pane, until: ["idle"], timeout_ms: 45_000 }, 60_000);
	if (letteredChild) for (let i = 0; i < 8; i++) await rpc.call("tab.create", { ...launch, workspace_id: owner.workspace_id, focus: false });
	const ready = async (pi: typeof owner, target = pi.pane_id) => {
		const { agent } = await rpc.call<{ agent: typeof owner & { interactive_ready?: boolean; agent_status: string } }>("agent.get", { target });
		assert.equal(agent.terminal_id, pi.terminal_id);
		assert.equal(agent.name, pi.name);
		assert.equal(agent.agent, "pi");
		return agent.interactive_ready && ["idle", "done"].includes(agent.agent_status);
	};
	// An idle status can precede interactive readiness. Never retry a prompt of uncertain ownership.
	const initial = await until(async () => {
		const current = await snapshot();
		const active = current.agents.find(a => a.pane_id === pane && a.name === "parent");
		if (!active) return;
		assert.equal(active.terminal_id, owner.terminal_id);
		assert.deepEqual(active.agent_session, owner.agent_session);
		if (await ready(active, "parent")) return current;
	}, "named interactive parent Pi on the original terminal");
	assert.equal(initial.focused_pane_id, pane);
	const text = fixture?.prompt ?? (parallel ? "Delegate both changes together." : "Delegate one evidence check.");
	await rpc.call("agent.prompt", { target: pane, text });
	if (fixture) {
		await fixture.verify(t);
		const after = await snapshot();
		assert.equal(after.focused_pane_id, pane);
		const tabs = after.tabs.filter(tab => !initial.tabs.some(prior => prior.tab_id === tab.tab_id));
		assert.equal(tabs.length, 2);
		for (const tab of tabs) {
			assert.equal(tab.workspace_id, owner.workspace_id);
			assert.ok(after.agents.some(a => a.tab_id === tab.tab_id && a.agent === "pi" && a.agent_session));
		}
		return;
	}
	let samples = 0;
	const result = await until(async () => {
		if (parallel) {
			const view = await snapshot();
			assert.equal(view.focused_pane_id, pane);
			assert.equal(view.workspaces.length, initial.workspaces.length);
			assert.ok(view.panes.length <= initial.panes.length + 2 && view.tabs.length <= initial.tabs.length + 2);
			samples++;
		}
		if (asyncBatch && parentResult) {
			const events = readEvents();
			const coordinator = events.find(e => e.status === "coordinator");
			if (coordinator) return events.find(e => e.id === coordinator.id && e.status === "batch")?.summary as string | undefined;
		}
		return parentResult;
	}, "parent Pi subagent tool result");
	if (parallel) {
		assert.equal(dispatches, 1, result.slice(0, 300));
		const after = await snapshot(), events = readEvents();
		const log = fs.readFileSync(path.join(path.dirname(socket), "herdr-server.log"), "utf8");
		assert.equal(log.includes('method="pane.split"'), false, "an observer requested a duplicate split");
		assert.equal(log.match(/event="pane\.spawned"/gu)?.length, conflict ? 1 : 3);
		assert.equal(after.focused_pane_id, pane);
		assert.equal(after.workspaces.length, initial.workspaces.length);
		for (const key of keys) {
			const grant = readParallelHandoffManifest(taskHandoffPath(path.join(parent, ".git"), "s1", key));
			assert.ok(grant?.groups[0]?.taskWorktree?.writerId, "a tool receipt or interruption must not release a grant");
		}
		if (conflict) {
			assert.match(result, /task-2 checkout unavailable.*No children launched/iu);
			assert.equal(started.size, 0);
			assert.equal(after.tabs.length, initial.tabs.length);
			assert.equal(after.panes.length, initial.panes.length);
			assert.equal(events.filter(e => e.status === "queued" || e.status === "started").length, 0);
			assert.equal(fs.readFileSync(conflict.handoffPath, "utf8"), priorGrant);
			assert.equal(gitIn(conflict.cwd, "rev-parse", "HEAD"), baseline[0]);
			assert.deepEqual(parentState(), baseline);
			return;
		}
		if (interrupted) {
			assert.ok(fs.existsSync(attempts), result.slice(0, 300));
			assert.equal(fs.readFileSync(attempts, "utf8"), "received\n");
			assert.deepEqual([...started], ["ui"]);
			assert.match(result, /task-1.*(?:unknown|failed)/iu);
			assert.doesNotMatch(result, /task-2 \(tabcheck\) failed|retry the same call/iu);
			assert.equal(events.filter(e => e.status === "queued").length, 2);
			assert.deepEqual(events.filter(completed).map(e => e.workflowKey), ["task-2"]);
			const api = path.join(root, "worktrees", path.basename(parent), "s1", "api");
			const ui = path.join(root, "worktrees", path.basename(parent), "s1", "ui");
			assert.equal(gitIn(api, "rev-parse", "HEAD"), baseline[0]);
			assert.equal(gitIn(api, "status", "--porcelain"), "");
			assert.equal(gitIn(ui, "show", `HEAD:app 子/${file}`), `ui-${proof}`);
			const sibling = events.find(completed).herdrTab;
			assert.ok(result.includes(`task-2 ${events.find(completed).id} `) && result.includes(`@${gitIn(ui, "rev-parse", "HEAD")}`), "parent must not lose sibling evidence on failure");
			assert.ok(after.agents.some(a => a.terminal_id === sibling.terminalId && a.pane_id === sibling.paneId && a.agent_session));
			assert.equal(after.tabs.length, initial.tabs.length + 2);
			assert.deepEqual(parentState(), baseline);
			return;
		}
		assert.equal(started.size, 2, result.slice(0, 300));
		assert.equal(after.tabs.length, initial.tabs.length + 2);
		assert.equal(after.panes.length, initial.panes.length + 2);
		assert.ok(events.some(e => e.status === "host-probe"));
		assert.deepEqual(events.filter(completed).map(e => e.workflowKey), ["task-2", "task-1"]);
		const results: (SingleResult & { output?: string })[] = events.find(e => e.status === (asyncBatch ? "batch" : "result"))?.results;
		assert.equal(results?.length, 2, result.slice(0, 300));
		const sessions = events.filter(e => e.status === "session");
		assert.equal(new Set(sessions.map(e => e.id)).size, 3);
		assert.equal(new Set(results.map(r => r.runId)).size, 2);
		assert.equal(new Set(results.map(r => r.nativeMachine?.finalGit?.branch)).size, 2);
		assert.equal(new Set(results.map(r => r.nativeMachine?.receipt?.nativeSessionId)).size, 2);
		assert.equal(gitIn(parent, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length, 3);
		for (const [index, key] of keys.entries()) {
			const workflowKey = `task-${index + 1}`;
			const { runId, nativeMachine: machine, output } = results.find(r => r.workflowKey === workflowKey)!;
			const grant = readParallelHandoffManifest(taskHandoffPath(path.join(parent, ".git"), "s1", key));
			assert.equal(grant?.runId, runId);
			const tab = events.find(e => e.herdrTab?.state === "attached" && e.id === runId && e.workflowKey === workflowKey)?.herdrTab;
			const pi = after.agents.find(a => a.agent === "pi" && a.pane_id === tab?.paneId && a.terminal_id === tab.terminalId && a.tab_id === tab.tabId && a.workspace_id === owner.workspace_id);
			assert.ok(pi?.agent_session);
			const actual = sessions.find(e => e.pane === pi.pane_id);
			assert.ok(machine?.receipt, `missing native receipt for ${workflowKey} ${runId}`);
			assert.equal(machine.receipt.state, "settled");
			assert.equal(machine.receipt.runId, runId);
			assert.equal(machine.receipt.nativeSessionId, actual.id);
			assert.equal(machine.receipt.parentSessionId, sessions.find(e => e.pane === pane).id);
			const cwd = path.join(root, "worktrees", path.basename(parent), "s1", key, path.basename(source));
			assert.equal(actual.cwd, cwd);
			const head = gitIn(cwd, "rev-parse", "HEAD"), branch = gitIn(cwd, "branch", "--show-current");
			assert.equal(machine.initialGit?.head, baseline[0]);
			assert.equal(machine.initialGit?.branch, branch);
			assert.equal(machine.finalGit?.head, head);
			assert.equal(machine.finalGit?.branch, branch);
			assert.equal(gitIn(cwd, "rev-parse", "HEAD^"), baseline[0]);
			assert.equal(gitIn(cwd, "show", `HEAD:./${file}`), `${key}-${proof}`);
			assert.equal(gitIn(cwd, "status", "--porcelain"), "");
			assert.ok((asyncBatch ? output : result)?.includes(`committed ${key}`), result.slice(0, 300));
			assert.ok(result.includes(`${workflowKey} ${runId} ${actual.id} ${branch}@${head}`), "parent must receive native evidence independent of child text");
			await until(() => ready(pi), "interactive child");
			await rpc.call("agent.prompt", { target: pi.pane_id, text: `Confirm ${followUp}` });
			await until(() => fs.existsSync(reply) && fs.readFileSync(reply, "utf8") === "seen".repeat(index + 1), "interactive reply");
			t.diagnostic(`${key} ${runId} ${actual.id} ${pi.tab_id} ${pi.pane_id} ${branch} ${head}`);
		}
		assert.deepEqual(parentState(), baseline);
		assert.equal((await snapshot()).focused_pane_id, pane);
		t.diagnostic(`${samples} focus/layout samples; parent clean at ${baseline[0]}`);
		return;
	}
	if (scenario === "lost-result") {
		assert.equal(fs.readFileSync(attempts, "utf8"), "received\n");
		assert.equal(dispatches, 1);
		assert.equal(readResult, undefined);
		assert.equal((await snapshot()).tabs.length, initial.tabs.length + 1);
		const events = readEvents();
		assert.deepEqual(events.map(e => e.status), ["started", "failed", "result"]);
		// Pi strips tool details on errors, so the caller must see the receipt in the diagnostic.
		assert.match(result, /1_[a-f0-9]+.*accepted.*result unknown.*do not redispatch/iu);
		assert.ok(!result.includes(child) && !result.includes("proof.txt"));
		return;
	}
	if (fault) {
		assert.equal(fs.readFileSync(attempts, "utf8"), "start\n");
		assert.equal(dispatches, 1);
		assert.equal(readResult, undefined);
		const after = await snapshot();
		assert.equal(after.focused_pane_id, initial.focused_pane_id);
		assert.equal(after.tabs.length, initial.tabs.length + 1);
		assert.ok(readEvents().some(e => e.status === "failed"));
		assert.match(result.split("Output artifact")[0]!, /Windows Pi bridge.*retained Tab.*do not redispatch/iu);
		return;
	}
	if (background) {
		assert.ok(readEvents().some(e => e.status === "queued"), result.slice(0, 180));
		const terminal = await until(() => readEvents().find(e => ["complete", "failed", "partial", "stopped"].includes(e.status)), "native async status");
		assert.equal(terminal.status, "complete");
	} else assert.ok(result.includes(`verified ${proof}`), result.slice(0, 180));
	assert.equal(dispatches, 1);
	assert.ok(readResult?.includes(proof));
	const after = await snapshot();
	assert.equal(after.focused_pane_id, initial.focused_pane_id);
	const tabs = after.tabs.filter(tab => !initial.tabs.some(prior => prior.tab_id === tab.tab_id));
	assert.equal(tabs.length, 1);
	assert.equal(tabs[0]!.workspace_id, owner.workspace_id);
	assert.match(tabs[0]!.label ?? "", /^subagent-[a-f0-9]{8}$/u);
	const pi = after.agents.find(a => a.agent === "pi" && a.tab_id === tabs[0]!.tab_id && a.agent_session);
	assert.ok(pi);
	if (background) assert.equal(owner.workspace_id, "wA");
	if (letteredChild) {
		assert.equal(pi.tab_id, `${owner.workspace_id}:tA`);
		assert.equal(pi.pane_id, `${owner.workspace_id}:pA`);
	}
	t.diagnostic(`native ${pi.tab_id} ${pi.pane_id}, one additional Tab, focus unchanged`);
	assert.match(pi.name ?? "", /^pi-[a-f0-9_-]+$/u);
	assert.equal(after.agents.filter(a => a.name === pi.name).length, 1);
	assert.equal(after.tabs.length, initial.tabs.length + 1);
	const events = readEvents();
	if (background) {
		assert.deepEqual(events[0].herdrTab, { state: "launching" });
		assert.ok(events.some(e => e.status === "running" && e.herdrTab?.state === "launching"));
		assert.deepEqual(events.at(-1).herdrTab, { state: "attached", workspaceId: owner.workspace_id, tabId: pi.tab_id, paneId: pi.pane_id, terminalId: pi.terminal_id });
		return;
	}
	assert.deepEqual(events.map(event => event.status), ["started", "completed", "result"]);
	assert.equal(events[0].id, events[1].id);
	assert.deepEqual(events[0].herdrTab, { state: "launching" });
	assert.deepEqual(events[1].herdrTab, { state: "attached", workspaceId: owner.workspace_id, tabId: pi.tab_id, paneId: pi.pane_id, terminalId: pi.terminal_id });
	const machine = events[2].machine;
	const head = execFileSync(git, ["rev-parse", "HEAD"], { cwd: child, env, encoding: "utf8" }).trim();
	assert.equal(machine.initialGit.head, head);
	assert.equal(machine.finalGit.head, head);
	assert.equal(machine.receipt?.state, "settled");
	assert.match(machine.receipt.requestId, /^1_[a-f0-9]+$/u);
	assert.ok(machine.receipt.nativeSessionId);
	assert.notEqual(machine.receipt.nativeSessionId, machine.receipt.parentSessionId);
	assert.equal(machine.receipt.runId, events[0].id);
	assert.equal(machine.receipt.acceptanceObserved, true);
	// A terminal id or idle state alone doesn't prove that the retained Pi is interactive.
	await until(() => ready(pi), "interactive child");
	await rpc.call("agent.prompt", { target: pi.pane_id, text: `Confirm ${followUp}` });
	await until(() => fs.existsSync(reply), "interactive child follow-up");
	assert.equal(fs.readFileSync(reply, "utf8"), "seen");
	assert.deepEqual(readEvents(), events, "a new interactive turn cannot rewrite the parent's completed result");
	const retained = await snapshot();
	assert.equal(retained.focused_pane_id, initial.focused_pane_id);
	assert.ok(retained.agents.some(a => a.terminal_id === pi.terminal_id && a.tab_id === pi.tab_id && a.pane_id === pi.pane_id));
});
