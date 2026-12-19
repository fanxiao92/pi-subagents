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
import { recoveryCases, recoveryFixture } from "../support/windows-herdr-recovery.ts";
import { startupProbe } from "../support/windows-herdr-startup.ts";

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
function writersExited(log: string, background: boolean, children: number, reopened = false): boolean {
	const expected = new Map([["parent", reopened ? 2 : 1], ["child", children], ["runner", background ? children : 0]]);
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

test("recovery writer accounting requires both distinct parent processes to have exited only on reopen", t => {
	t.mock.method(process, "kill", ((pid: number, signal?: NodeJS.Signals | 0) => {
		assert.equal(signal, 0);
		if (pid === 55) return true;
		throw Object.assign(new Error("exited"), { code: "ESRCH" });
	}) as typeof process.kill);
	const log = "parent:11\nrunner:22\nchild:33\n";
	assert.equal(writersExited(log, true, 1), true);
	assert.equal(writersExited(log + "parent:44\n", true, 1, true), true);
	assert.equal(writersExited(log + "parent:44\n", true, 1), false);
	for (const extra of ["", "parent:11\n", "parent:55\n", "parent:44\nparent:66\n"]) {
		assert.equal(writersExited(log + extra, true, 1, true), false);
	}
});

const scenarios = [
	"foreground", "background", "wrong-channel", "interrupted", "lost-result",
	"lost-tool", "decision", "refused", "aborted", "failed",
	"parallel", "parallel-background", "parallel-conflict", "parallel-interrupted", "parallel-integration",
	"idle-resume", "busy-follow-up", ...recoveryCases,
] as const;
const host = process.env.PI_SUBAGENTS_WINDOWS_HERDR_HOST;
for (const scenario of scenarios) for (const shell of scenario === "foreground" || scenario === "parallel" ? ["PowerShell", "Git Bash"] : scenario === "parallel-interrupted" ? ["PowerShell"] : ["Git Bash"]) test(`Windows Herdr: ${shell} ${scenario} native delegation`, { skip: !enabled || (scenario.startsWith("parallel") && scenario !== "parallel-integration" && !host) }, async (t) => {
	const parallel = scenario.startsWith("parallel"), interrupted = scenario === "parallel-interrupted";
	const asyncBatch = scenario === "parallel-background", integrating = scenario === "parallel-integration";
	const withHost = (parallel && !integrating) || (!!host && recoveryCases.some(name => name === scenario));
	if (withHost) {
		assert.ok(host && fs.statSync(host).isFile(), "Set PI_SUBAGENTS_WINDOWS_HERDR_HOST to the isolated pi-herdr-subagents src/index.js");
		t.diagnostic(`host ${path.resolve(host)}`);
	}
	const refused = scenario === "refused", aborted = scenario === "aborted", decision = scenario === "decision" || refused || aborted;
	const continuation = scenario === "idle-resume" || scenario === "busy-follow-up";
	const background = scenario === "background" || scenario === "lost-tool" || continuation || recoveryCases.some(name => name === scenario);
	const fault = scenario === "wrong-channel" || scenario === "interrupted";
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
		...(withHost || integrating ? { PI_HERDR_MAX_PANES: "2", PI_HERDR_STATUS: "0" } : {}),
		...(integrating ? { GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } : {}),
		HERDR_CONFIG_PATH: path.join(config, "config.toml"), HERDR_SESSION: session, TERM: "xterm-256color", PSA_BIN: bin };
	// Pass PATH explicitly at pane creation. Otherwise portable-pty reloads the registry PATH.
	// An isolated built package may be tested against another Pi without changing the repository's dependencies.
	const build = process.env.PI_SUBAGENTS_WINDOWS_HERDR_BUILD;
	const cli = path.resolve(build ? path.dirname(build) : ".", "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
	const entry = build ? path.resolve(build, "bundle/index.js") : path.resolve(process.env.PI_SUBAGENTS_WINDOWS_HERDR_EXTENSION ?? "index.ts");
	assert.ok(fs.existsSync(cli) && fs.existsSync(entry));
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
	const probeStartup = integrating ? startupProbe(root, cli, agent) : undefined;
	const cmdTrace = probeStartup ? `>>"${path.join(root, "shell-start.log")}" echo pi.cmd\r\n` : "";
	const preload = probeStartup ? `--require "${probeStartup.preload}" ` : "";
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
	if (integrating || (scenario === "parallel" && shell === "PowerShell")) {
		const dir = path.join(agent, "extensions", "subagent");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ asyncByDefault: false, ...(integrating ? { authorityPolicy: { discardWorktree: "auto" } } : {}) }));
	}
	const integrationFile = path.join(agent, "herdr-agent-state.ts");
	fs.writeFileSync(integrationFile, integration);
	const observer = path.join(agent, "observer.ts"), observed = path.join(root, "observed.jsonl");
	const readEvents = () => fs.existsSync(observed) ? fs.readFileSync(observed, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
	const fixture = continuation ? continuationFixture(parent, child, scenario === "busy-follow-up", readEvents, until) : undefined;
	const recovery = recoveryFixture(scenario, root, child, parent, proof, cli, readEvents, until, withHost);
	fs.writeFileSync(path.join(bin, "pi.cmd"), recovery?.launch ?? `@echo off\r\n${interrupt}${cmdTrace}"${process.execPath}" ${preload}"${cli}" --offline --no-approve --no-context-files %*\r\n`);
	fs.writeFileSync(observer, `import { appendFileSync, existsSync } from 'node:fs';
export default function(pi) {
  if (process.argv[1] !== ${JSON.stringify(cli)}) throw new Error('Wrong test Pi executable');
  const writer = (role, pid) => appendFileSync(${JSON.stringify(writers)}, role + ':' + pid + '\\n');
  const record = value => appendFileSync(${JSON.stringify(observed)}, JSON.stringify(value) + '\\n');
  if (!globalThis.__recordedWriter) writer(process.env.PI_SUBAGENTS_HERDR_BRIDGE ? 'child' : 'parent', process.pid);
  globalThis.__recordedWriter = true;
  if (${integrating}) record({status:'observer', at:Date.now(), pane:process.env.HERDR_PANE_ID, pid:process.pid});
  if (${parallel}) pi.on('session_start', (_, ctx) => record({status:'session', at:Date.now(), id:ctx.sessionManager.getSessionId(), pane:process.env.HERDR_PANE_ID, cwd:process.cwd(), pid:process.pid, file:ctx.sessionManager.getSessionFile()}));
  if (process.env.PI_SUBAGENTS_HERDR_BRIDGE) {
    ${recovery?.childObserver ?? ""}
    pi.on('message_end', ({message}) => {
      if (message.role === 'assistant' && message.content.some(c => c.text === 'interactive ${followUp}')) appendFileSync(${JSON.stringify(reply)}, 'seen');
    });
    // Ask Pi for one real automatic continuation. The first clean stop has no proof.
    let continued = false;
    if (${scenario === "decision"}) pi.on('agent_before_settle', event => {
      if (continued || event.outcome !== 'completed') return;
      continued = true;
      return { entries: [...event.entries, { type: 'custom_message', customType: 'finish-evidence',
        content: 'Now report the evidence ${followUp}', display: true }], continue: true };
    });
    const loseWriter = ${interrupted} && process.cwd() === ${JSON.stringify(path.join(root, "worktrees", path.basename(parent), "s1", "api", path.basename(source)))};
    if (${scenario === "lost-result" || scenario === "lost-tool"} || loseWriter) pi.on('${scenario === "lost-tool" ? "tool_execution_start" : "before_agent_start"}', () => {
      // Only the dedicated test child exits, before the first model call or during its read.
      appendFileSync(${JSON.stringify(attempts)}, 'received\\n');
      process.exit(7);
    });
    return;
  }
  ${recovery?.observer ?? fixture?.observer ?? ""}
  if (${decision}) {
    let question;
    pi.on('message_start', ({message}, ctx) => {
      if (message.customType === 'subagent-notify') {
        for (const run of message.details.runs) record({status: 'notice', runId: run.runId, outcome: run.status,
          parent: ctx.sessionManager.getSessionId(), receipt: run.nativeMachine?.receipt});
      }
      if (message.customType !== 'subagent_supervisor_request') return;
      const {requestId, runId, turnId} = message.details;
      question = requestId;
      record({status: 'question', requestId, runId, turnId, parent: ctx.sessionManager.getSessionId()});
    });
    pi.events.on('herdr:blocked', ({active}) => record({status: 'block', active}));
    pi.on('agent_settled', () => {
      if (question) record({status: 'parent-settled', requestId: question});
    });
  }
  if (${parallel}) pi.events.on('subagents:rpc:v1:request', ({method, requestId}) => { if (method === 'status' && !requestId.startsWith('probe-')) record({status:'host-probe'}); });
  pi.events.on('task:subagent:lifecycle', ({id, status, herdrTab, workflowKey}) => record({id, status, herdrTab, workflowKey}));
  if (${asyncBatch}) pi.on('message_start', ({message}, ctx) => {
    if (message.customType === 'subagent-notify') record({status:'batch-notice', parent:ctx.sessionManager.getSessionId(), runs:message.details.runs});
  });
  if (${asyncBatch}) pi.events.on('subagent:async-complete', ({runId, mode, state, summary, results}) => {
    if (mode === 'workflow') record({id:runId, status:'batch', state, summary, results:results?.map(({workflowKey,runId,nativeMachine,output}) => ({workflowKey,runId,nativeMachine,output}))});
  });
  pi.events.on('subagent:async-started', ({id, pid, herdrTab, workflowKey, mode}) => {
    if (mode === 'workflow') return record({id, status:'coordinator'});
    writer('runner', pid);
    record({id, status: 'queued', herdrTab, workflowKey});
    if (${continuation || !!recovery}) return;
    let n = 0;
    const timer = setInterval(() => {
      const requestId = 'probe-' + id + '-' + (++n);
      const off = pi.events.on('subagents:rpc:v1:reply:' + requestId, reply => {
        off();
        const roots = reply.data?.asyncSnapshot?.runs ?? [];
        const run = roots.find(run => run.id === id) ?? roots.flatMap(r => r.children ?? []).find(step => step.runId === id);
        if (run) record({id, status: run.state, herdrTab: run.herdrTab, workflowKey});
        if (run && !['queued','running'].includes(run.state)) {
          clearInterval(timer);
          // The fleet summary has no error body. Ask the parent for this run's actual diagnostic.
          if (${scenario === "lost-tool"} && run.state === 'failed') {
            const target = 'detail-' + requestId;
            const remove = pi.events.on('subagents:rpc:v1:reply:' + target, detail => {
              remove();
              record({id, status: 'diagnostic', text: detail.data?.text});
            });
            pi.events.emit('subagents:rpc:v1:request', {version: 1, requestId: target, method: 'status', params: {id}});
          }
        }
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
	const tools = parallel ? "bash" : decision ? "read, contact_supervisor" : "read";
	fs.writeFileSync(path.join(agent, "agents", "tabcheck.md"), `---\nname: tabcheck\ndescription: Check local evidence\ntools: ${tools}\n---\nReturn the requested evidence.`);
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "local", defaultThinkingLevel: "off", defaultProjectTrust: "never", extensions: [integrationFile, entry, observer, ...(withHost ? [path.resolve(host!)] : [])], subagents: { asyncByDefault: false } }));
	const completed = (e: { status: string }) => e.status === "completed" || e.status === "complete";
	let parentResult: string | undefined, readResult: string | undefined, dispatches = 0;
	const question = `Read the checkout? ${randomUUID()}`, answer = refused ? JSON.stringify({ decision: "deny", reason: "checkout not approved" }) : `Proceed ${randomUUID()}`;
	let asks = 0, replies = 0, continued = 0, failures = 0, waiting = false, turnId: string | undefined, runId: string | undefined;
	let questionId: string | undefined, automatic = 0;
	let operation: { op: string; checkout: object } | undefined, response: string | undefined, serial = 0;
	const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `call_${name}${operation ? ++serial : ""}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
	const model = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { messages, tools } = JSON.parse(body);
		const isParent = tools?.some((tool: { function: { name: string } }) => tool.function.name === "subagent");
		const last = messages.at(-1);
		const tool = isParent ? "subagent" : parallel ? "bash" : "read";
		const key = keys.find(k => JSON.stringify(messages).includes(`${k}-${proof}`));
		const targetFile = integrating ? `${key}.txt` : file;
		const args = parallel ? isParent ? {
			tasks: keys.map(k => ({ agent: "tabcheck", task: `Commit ${k}-${proof} in ${integrating ? `${k}.txt` : file}` })), cwd: source, async: asyncBatch, output: false,
			options: { machine: "local", acceptance: false, taskWorktrees: { spec: "s1", baseCommit: baseline[0], keys } },
		} : { command: `echo ${key}-${proof} > ${targetFile} && git add ${targetFile} && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm ${key} && git rev-parse HEAD` }
			: isParent ? { agent: "tabcheck", task: "Read proof.txt once", cwd: child, async: background, options: { machine: "local", acceptance: false } } : { path: "proof.txt" };
		let delta: object;
		const history = JSON.stringify(messages);
		if (scenario === "failed" && !isParent && last.role === "tool") {
			readResult = JSON.stringify(last.content);
			failures++;
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Fixture model rejected continuation", type: "invalid_request_error" } }));
			return;
		}
		if (operation && isParent) {
			const declared = tools.some((t: { function: { name: string } }) => t.function.name === "subagent_worktree");
			if (last.role === "user" && !declared) delta = call("tool_search", { query: "subagent_worktree" });
			else if (declared && (last.role === "user" || last.tool_call_id?.startsWith("call_tool_search"))) delta = call("subagent_worktree", operation);
			else { response = JSON.stringify(last.content); delta = { content: "observed operation" }; }
		} else if (recovery) {
			delta = await recovery.respond(isParent, messages);
		} else if (fixture) {
			delta = await fixture.respond(isParent, messages);
		} else if (scenario === "decision" && !isParent && history.includes(followUp)) {
			automatic++;
			delta = { content: readResult?.includes(proof) ? `verified ${proof}` : "invalid evidence" };
		} else if (decision && !isParent && last.role === "user" && !asks) {
			asks++;
			delta = call("contact_supervisor", { reason: "need_decision", message: question });
		} else if (decision && isParent && history.includes(question) && !turnId) {
			questionId = history.match(/sup_[a-f0-9]{32}/u)?.[0];
			turnId = history.match(/Turn: (1_[a-f0-9]+)/u)?.[1];
			runId = history.match(/Run: ([a-zA-Z0-9_-]+)/u)?.[1];
			waiting = !readResult && !continued && !!questionId && !!turnId && !!runId;
			if (aborted) delta = { content: "Waiting for an operator decision" };
			else {
				replies++;
				delta = call("subagent_reply", { replyTo: questionId, message: answer });
			}
		} else if (decision && !isParent && last.role === "tool" && (refused || aborted || JSON.stringify(last.content).includes(answer))) {
			continued++;
			delta = refused || aborted ? { content: "done" } : call("read", { path: "proof.txt" });
		} else if (decision && isParent && replies && last.tool_call_id === "call_subagent_reply") {
			delta = call("subagent_wait", { id: runId });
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
			delta = { content: isParent ? "observed" : decision ? "intermediate stop" : readResult?.includes(proof) ? `verified ${proof}` : "invalid evidence" };
		} else {
			if (isParent) dispatches++;
			if (parallel && !isParent) {
				started.add(key!);
				// Both Pis must be in flight; settle the second through the real bridge first.
				if (!interrupted) await until(() => res.destroyed || (started.size === 2 && (key === "ui" || readEvents().some(e => e.workflowKey === "task-2" && completed(e)))), "both writers and reverse completion");
				if (res.destroyed) return;
			}
			delta = call(tool, args);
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
		if (recovery && !t.passed) { server.unref(); return retain("unverified recovery; preserve isolated server"); }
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
		if (process.env.PI_SUBAGENTS_WINDOWS_HERDR_KEEP === "1") return retain("requested evidence");
		// Never enumerate or recover other psa-live-* directories, including previous failures.
		let reason = "fixture ownership changed or could not be verified";
		try {
			const current = fs.lstatSync(root, { bigint: true });
			if (!current.isDirectory() || current.ino === 0n || current.dev !== original.dev || current.ino !== original.ino
				|| fs.realpathSync.native(root) !== root || !fs.lstatSync(ownerFile).isFile() || fs.readFileSync(ownerFile, "utf8") !== nonce) return retain(reason);
			reason = "Pi, stub or background writer exit not confirmed";
			if (!fs.lstatSync(writers).isFile() || !writersExited(fs.readFileSync(writers, "utf8"), background, continuation ? 2 : 1, scenario === "offline-result")) return retain(reason);
			reason = "fixture cleanup could not finish";
			fs.rmSync(root, { recursive: true });
			t.diagnostic(`cleaned ${path.basename(root)} after server and writer exit`);
		} catch { retain(reason); }
	});
	const rpc = new SocketRpcClient(`\\\\.\\pipe\\${socket}`);
	const snapshot = async () => (await rpc.call<{ snapshot: { version: string; protocol: number; focused_pane_id: string; workspaces: unknown[]; panes: unknown[]; tabs: { tab_id: string; label?: string; workspace_id: string }[]; agents: { terminal_id: string; pane_id: string; name?: string; interactive_ready?: boolean; launch_pending?: boolean; agent_session?: { value: string }; agent: string; tab_id: string; workspace_id: string }[] } }>("session.snapshot")).snapshot;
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
	// Idle can precede interactive readiness. Check both the name and the original pane before one submission.
	let lastProbe = "";
	const ready = async (pi: typeof owner, target = pi.pane_id) => {
		const { agent } = await rpc.call<{ agent: typeof owner & { agent_status: string } }>("agent.get", { target });
		assert.equal(agent.pane_id, pi.pane_id);
		assert.equal(agent.terminal_id, pi.terminal_id);
		assert.equal(agent.name, pi.name);
		assert.equal(agent.agent, "pi");
		assert.deepEqual(agent.agent_session, pi.agent_session);
		const probe = `${agent.name} on ${agent.pane_id}, ready=${!!agent.interactive_ready}, pending=${!!agent.launch_pending}`;
		if (probe !== lastProbe) t.diagnostic(lastProbe = probe);
		return agent.interactive_ready && !agent.launch_pending && ["idle", "done"].includes(agent.agent_status);
	};
	const initial = await until(async () => {
		const current = await snapshot();
		const active = current.agents.find(a => a.pane_id === pane && a.name === "parent");
		if (!active) return;
		assert.equal(active.terminal_id, owner.terminal_id);
		assert.deepEqual(active.agent_session, owner.agent_session);
		if (await ready(active, "parent")) return current;
	}, "the same named parent ready to accept one prompt");
	assert.equal(initial.focused_pane_id, pane);
	const text = fixture?.prompt ?? (parallel ? "Delegate both changes together." : "Delegate one evidence check.");
	await rpc.call("agent.prompt", { target: pane, text });
	if (recovery) {
		await recovery.verify(t, initial, snapshot, owner, () => rpc.call("agent.prompt", { target: pane, text: "/reload" }));
		const log = fs.readFileSync(path.join(path.dirname(socket), "herdr-server.log"), "utf8");
		assert.equal(log.includes('method="pane.split"'), false);
		assert.equal(log.match(/event="pane\.spawned"/gu)?.length, 2);
		return;
	}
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
	if (parallel) {
		let samples = 0;
		const result = await until(async () => {
			const view = await snapshot();
			probeStartup?.sample(view.agents, pane);
			assert.equal(view.focused_pane_id, pane);
			assert.equal(view.workspaces.length, initial.workspaces.length);
			assert.ok(view.panes.length <= initial.panes.length + 2 && view.tabs.length <= initial.tabs.length + 2);
			samples++;
			if (asyncBatch && parentResult) {
				const events = readEvents();
				const coordinator = events.find(e => e.status === "coordinator");
				if (coordinator) return events.find(e => e.id === coordinator.id && e.status === "batch")?.summary as string | undefined;
			}
			return parentResult;
		}, "parent Pi subagent tool result");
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
		if (withHost) assert.ok(events.some(e => e.status === "host-probe"));
		assert.deepEqual(events.filter(completed).map(e => e.workflowKey), ["task-2", "task-1"]);
		const results: (SingleResult & { output?: string })[] = events.find(e => e.status === (asyncBatch ? "batch" : "result"))?.results;
		assert.equal(results?.length, 2, result.slice(0, 300));
		const sessions = events.filter(e => e.status === "session");
		assert.equal(new Set(sessions.map(e => e.id)).size, 3);
		assert.equal(new Set(results.map(r => r.runId)).size, 2);
		assert.equal(new Set(results.map(r => r.nativeMachine?.finalGit?.branch)).size, 2);
		assert.equal(new Set(results.map(r => r.nativeMachine?.receipt?.nativeSessionId)).size, 2);
		assert.equal(gitIn(parent, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length, 3);
		const writers = [];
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
			assert.equal(gitIn(cwd, "show", `HEAD:./${integrating ? `${key}.txt` : file}`), `${key}-${proof}`);
			assert.equal(gitIn(cwd, "status", "--porcelain"), "");
			assert.ok((asyncBatch ? output : result)?.includes(`committed ${key}`), result.slice(0, 300));
			assert.ok(result.includes(`${workflowKey} ${runId} ${actual.id} ${branch}@${head}`), "parent must receive native evidence independent of child text");
			await until(() => ready(pi), "interactive child");
			if (integrating) {
				assert.ok(result.includes(`request=${machine.receipt.requestId}`), "parent needs the exact turn for release");
				writers.push({ key, pi, actual, head, branch, runId, cwd, requestId: machine.receipt.requestId });
				continue;
			}
			await rpc.call("agent.prompt", { target: pi.pane_id, text: `Confirm ${followUp}` });
			await until(() => fs.existsSync(reply) && fs.readFileSync(reply, "utf8") === "seen".repeat(index + 1), "interactive reply");
			t.diagnostic(`${key} ${runId} ${actual.id} ${pi.tab_id} ${pi.pane_id} ${pi.terminal_id} ${machine.receipt.requestId} ${branch} ${head}`);
		}
		if (asyncBatch) {
			const notices = readEvents().filter(e => e.status === "batch-notice");
			assert.equal(notices.length, 1);
			assert.equal(notices[0].parent, sessions.find(e => e.pane === pane).id);
			const [coordinator] = notices[0].runs;
			assert.equal(notices[0].runs.length, 1);
			assert.equal(coordinator.runId, events.find(e => e.status === "coordinator").id);
			assert.equal(coordinator.childRuns.length, 2);
			for (const child of results) {
				const receipt = coordinator.childRuns.find((r: SingleResult) => r.workflowKey === child.workflowKey)?.nativeMachine?.receipt;
				assert.deepEqual(receipt, child.nativeMachine?.receipt);
			}
			t.diagnostic(`parent=${notices[0].parent} coordinator=${coordinator.runId} dispatch=1 notices=1 children=2 order=task-2,task-1`);
		}
		assert.deepEqual(parentState(), baseline);
		assert.equal((await snapshot()).focused_pane_id, pane);
		t.diagnostic(`${samples} focus/layout samples; parent clean at ${baseline[0]}`);
		if (integrating) {
			const manage = async (op: string, checkout: object) => {
				await until(() => ready(owner), "parent ready for task operation");
				operation = { op, checkout };
				response = undefined;
				await rpc.call("agent.prompt", { target: pane, text: `Perform the authorized ${op} check ${randomUUID()}` });
				const text = await until(() => response, `parent Pi ${op} result`);
				operation = undefined;
				t.diagnostic(`${op}: ${text.slice(0, 420)}`);
				return text;
			};
			const integrationBranch = "integrate/test", baseCommit = baseline[0]!;
			let expectedHead = baseCommit;
			for (const { key, head: commit, runId } of writers) {
				const merged = await manage("integrate", { spec: "s1", task: key, runId, baseCommit, commit, integrationBranch, expectedHead, authorized: true, createIntegration: key === "api", policy: "no-ff" });
				assert.match(merged, /Integrated s1/u);
				assert.equal(gitIn(parent, "show", "-s", "--format=%P", integrationBranch), `${expectedHead} ${commit}`);
				expectedHead = gitIn(parent, "rev-parse", integrationBranch);
				assert.ok(merged.includes(expectedHead));
			}
			for (const { key, head: commit, runId, requestId, pi, actual, branch, cwd } of writers) {
				const checkout = { spec: "s1", task: key, runId, requestId, baseCommit, commit, integrationBranch, expectedHead, authorized: true };
				const busy = await manage("release", checkout);
				assert.match(busy, /writer.*active/iu);
				assert.match(busy, /window.*active/iu);
				assert.ok(fs.existsSync(cwd));
				assert.ok(await ready(pi));
				await rpc.call("agent.prompt", { target: pi.pane_id, text: "/quit" });
				assert.ok(Number.isSafeInteger(actual.pid) && actual.pid > 0);
				await until(() => {
					try { process.kill(actual.pid, 0); return false; }
					catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
				}, "writer process exit");
				const view = await snapshot();
				if (view.tabs.some(tab => tab.tab_id === pi.tab_id)) {
					assert.match(await manage("release", checkout), /window.*active/iu);
					const current = await snapshot();
					const owned = current.panes.filter((p: any) => p.tab_id === pi.tab_id) as { pane_id: string; terminal_id: string }[];
					assert.equal(current.focused_pane_id, pane);
					assert.equal(owned.length, 1);
					assert.equal(owned[0]?.pane_id, pi.pane_id);
					assert.equal(owned[0]?.terminal_id, pi.terminal_id);
					assert.ok(!current.agents.some(a => a.pane_id === pi.pane_id && a.agent_session));
					await rpc.call("pane.close", { pane_id: pi.pane_id });
				}
				await until(async () => !(await snapshot()).tabs.some(tab => tab.tab_id === pi.tab_id), "fixture Tab exit");
				assert.match(await manage("release", checkout), /Released s1/u);
				assert.equal(fs.existsSync(path.dirname(cwd)), false);
				assert.equal(gitIn(parent, "rev-parse", branch), commit);
				assert.equal(gitIn(parent, "show", `${integrationBranch}:app 子/${key}.txt`), `${key}-${proof}`);
				assert.ok(fs.statSync(actual.file).size > 0);
				assert.ok(fs.existsSync(taskHandoffPath(path.join(parent, ".git"), "s1", key)));
				assert.match(await manage("release", checkout), /already released/iu);
				t.diagnostic(`${key}: writer ${actual.pid} exited, ${pi.tab_id} gone, ${branch}@${commit} and transcript retained`);
			}
			assert.deepEqual(parentState(), baseline);
			assert.equal(gitIn(parent, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length, 2);
			assert.equal((await snapshot()).focused_pane_id, pane);
		}
		return;
	}
	const runDirectory = () => {
		const runs = path.join(agent, "pi-subagents", "herdr-runs");
		const dirs = fs.readdirSync(runs, { withFileTypes: true }).filter(d => d.isDirectory());
		assert.equal(dirs.length, 1);
		return path.join(runs, dirs[0]!.name);
	};
	const readReceipt = () => JSON.parse(fs.readFileSync(path.join(runDirectory(), "receipt.json"), "utf8"));
	if (aborted) {
		await until(() => waiting, "parent received the unanswered decision");
		await until(() => readEvents().some(e => e.status === "parent-settled" && e.requestId === questionId), "parent paused for the operator");
		const pending = readReceipt();
		assert.equal(pending.state, "waiting");
		assert.equal(pending.requestId, turnId);
		assert.equal(pending.runId, runId);
		assert.equal(pending.supervisorRequestId, questionId);
		assert.deepEqual(readEvents().filter(e => e.status === "block").map(e => e.active), [true]);
		const launch = JSON.parse(fs.readFileSync(path.join(runDirectory(), "launch.json"), "utf8"));
		const childPi = (await snapshot()).agents.find(a => a.agent === "pi" && a.pane_id === launch.paneId && a.tab_id === launch.tabId
			&& a.workspace_id === owner.workspace_id && a.terminal_id === launch.terminalId && a.pane_id !== pane && a.agent_session);
		assert.ok(childPi);
		await rpc.call("agent.send_keys", { target: childPi.pane_id, keys: ["esc"] });
	}
	const result = await until(() => {
		if (!decision) return parentResult;
		// The wait tool can report a generic outcome before Pi drains the native follow-up.
		if (runId && turnId && parentResult?.includes(runId) && parentResult.includes(turnId)) return parentResult;
	}, "parent Pi subagent tool result");
	if (scenario === "failed") {
		assert.equal(dispatches, 1);
		assert.equal(failures, 1);
		assert.ok(readResult?.includes(proof));
		const receipt = readReceipt(), events = readEvents();
		assert.equal(receipt.state, "failed");
		assert.equal(receipt.reason, "provider error");
		assert.equal(receipt.runId, events[0].id);
		assert.deepEqual(events.map(e => e.status), ["started", "failed", "result"]);
		assert.ok(result.includes(receipt.requestId) && /failed.*Tab.*do not redispatch/iu.test(result));
		const after = await snapshot();
		assert.equal(after.tabs.length, initial.tabs.length + 1);
		assert.ok(after.agents.some(a => a.agent === "pi" && a.pane_id === events[1].herdrTab.paneId && a.agent_session));
		t.diagnostic(`provider failure after reading evidence, ${receipt.requestId}, Pi retained`);
		return;
	}
	if (scenario === "lost-tool") {
		const terminal = await until(() => readEvents().find(e => ["complete", "failed", "partial", "stopped"].includes(e.status)), "native async outcome after child loss");
		assert.equal(terminal.status, "failed");
		assert.equal(fs.readFileSync(attempts, "utf8"), "received\n");
		assert.equal(dispatches, 1);
		assert.equal(readResult, undefined);
		assert.equal((await snapshot()).tabs.length, initial.tabs.length + 1);
		const receipt = readReceipt();
		assert.equal(receipt.runId, terminal.id);
		assert.equal(receipt.state, "unknown");
		const diagnostic = await until(() => readEvents().find(e => e.status === "diagnostic" && e.id === terminal.id), "the parent run diagnostic");
		assert.ok(diagnostic.text?.includes(receipt.requestId) && /accepted.*result unknown.*do not redispatch/iu.test(diagnostic.text), "parent must see the uncertain request and no-retry warning");
		t.diagnostic(`background child lost during read, ${receipt.requestId}, unknown, Tab retained`);
		return;
	}
	if (scenario === "lost-result") {
		assert.equal(fs.readFileSync(attempts, "utf8"), "received\n");
		assert.equal(dispatches, 1);
		assert.equal(readResult, undefined);
		assert.equal((await snapshot()).tabs.length, initial.tabs.length + 1);
		const events = readEvents();
		assert.deepEqual(events.map(e => e.status), ["started", "failed", "result"]);
		const receipt = readReceipt();
		assert.equal(receipt.runId, events[0].id);
		assert.equal(receipt.state, "unknown");
		assert.equal(receipt.acceptanceObserved, true);
		assert.ok(result.includes(receipt.requestId));
		t.diagnostic(`accepted ${receipt.requestId}, child exited with no result, Tab retained`);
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
	if (decision) {
		assert.deepEqual({ asks, replies, waiting, continued, dispatches }, { asks: 1, replies: aborted ? 0 : 1, waiting: true, continued: refused || aborted ? 0 : 1, dispatches: 1 });
		assert.equal(readEvents()[0].id, runId);
		const receipt = readReceipt();
		assert.equal(receipt.requestId, turnId);
		assert.equal(receipt.runId, runId);
		assert.equal(receipt.state, aborted || refused ? scenario : "settled");
		assert.equal(receipt.supervisorRequestId, questionId);
		const events = readEvents();
		assert.deepEqual(events.filter(e => e.status === "notice"), [
			{ status: "notice", runId, outcome: refused || aborted ? "failed" : "completed", parent: receipt.parentSessionId, receipt },
		], "the original parent must receive exactly one notification with the matching decision receipt");
		assert.deepEqual(events.filter(e => e.status === "question"), [
			{ status: "question", requestId: questionId, runId, turnId, parent: receipt.parentSessionId },
		]);
		assert.deepEqual(events.filter(e => e.status === "block").map(e => e.active), aborted ? [true, false] : [],
			"only an unanswered decision at parent settlement holds Herdr blocked, until child cancellation");
		assert.equal(automatic, scenario === "decision" ? 1 : 0);
		if (refused || aborted) {
			assert.equal(readResult, undefined);
			assert.ok(result.includes(scenario), `parent must see ${scenario}`);
			assert.match(result, /do not redispatch/iu);
			assert.ok(readEvents().some(e => e.status === "failed"));
		} else {
			assert.ok(result.includes(`verified ${proof}`) && readResult?.includes(proof));
			assert.equal(readEvents().filter(event => event.status === "completed").length, 1);
		}
		const after = await snapshot();
		assert.equal(after.tabs.length, initial.tabs.length + 1);
		assert.equal(after.focused_pane_id, initial.focused_pane_id);
		assert.ok(after.agents.some(a => a.agent === "pi" && a.pane_id !== pane && a.agent_session));
		t.diagnostic(`${replies} supervisor replies, same run and turn ${turnId}, ${receipt.state}, child Pi retained`);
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
