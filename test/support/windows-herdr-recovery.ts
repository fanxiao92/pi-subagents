import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { SubagentNotifyDetails } from "../../src/runs/background/notify.ts";

export const recoveryCases = ["lost-acceptance", "running-reload", "offline-result"] as const;
type Observation = { status: string; id?: string; parent?: string; child?: string; pid?: number; runs?: SubagentNotifyDetails[] };
type Agent = { pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; name?: string; agent_session?: object };
type Snapshot = { focused_pane_id: string; agents: Agent[]; tabs: { tab_id: string }[] };

/** The only fault injection is a lost transport or the isolated parent exiting.
 * No task, acceptance, result or completion event is synthesized by this fixture. */
export function recoveryFixture(scenario: string, root: string, child: string, parent: string, proof: string, cli: string,
	events: () => Observation[], until: (read: () => boolean, what: string) => Promise<boolean>) {
	if (!recoveryCases.some(name => name === scenario)) return;
	const offline = scenario === "offline-result", reload = scenario === "running-reload";
	const id = randomUUID(), trace = path.join(root, "transport.jsonl"), preload = path.join(root, "bin", "disconnect.cjs");
	const cut = path.join(root, "disconnect"), handled = randomUUID();
	fs.writeFileSync(path.join(parent, `${proof}.txt`), handled);
	fs.writeFileSync(preload, `const fs = require('node:fs'), net = require('node:net');
const child = !!process.env.PI_SUBAGENTS_HERDR_BRIDGE;
const runner = process.argv.some(a => /subagent-runner-bootstrap\\.[cm]?[jt]s$/.test(a));
const record = status => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({status, pid:process.pid})+'\\n');
if (child || runner) {
  const write = net.Socket.prototype.write;
  let dropped = false;
  net.Socket.prototype.write = function(data, ...args) {
    if (child && Buffer.isBuffer(data) && data[0] === 123) {
      let frame;
      try { frame = JSON.parse(data.toString()); } catch {}
      if (frame?.runId === process.env.PI_SUBAGENTS_HERDR_RUN_ID && frame.type === 'accepted' && frame.operation === 'prompt') {
        if (${scenario === "lost-acceptance"} && !dropped) {
          dropped = true;
          record('cut-before-ack');
          this.destroy();
          return false;
        }
        record('accepted');
      }
    }
    if (runner && typeof data === 'string' && data.includes('"method":"events.subscribe"')) {
      record('subscribe');
      if (${reload} && !dropped) {
        const file = ${JSON.stringify(cut)};
        const disconnect = () => {
          if (dropped || !fs.existsSync(file)) return;
          dropped = true;
          fs.unwatchFile(file);
          record('cut-control');
          this.destroy();
        };
        fs.watchFile(file, {interval: 50, persistent: false}, disconnect);
      }
    }
    if (runner && typeof data === 'string' && data.includes('"method":"session.snapshot"')) record('snapshot');
    return write.call(this, data, ...args);
  };
}`);
	const command = `"${process.execPath}" "${cli}" --offline --no-approve --no-context-files`;
	const start = `${command} --session-id ${id}`;
	// Resolve in cmd (not its batch-file code page), then avoid Node's quoted backslash escapes.
	const launch = `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "preload=%~dp0disconnect.cjs"\r\nset NODE_OPTIONS=--require="%preload:\\=/%"\r\nif defined PI_SUBAGENTS_HERDR_BRIDGE (\r\n${command} %*\r\nexit /b\r\n)\r\n${start}\r\n${offline ? `if exist "%~dp0..\\resume" ${start}\r\n` : ""}`;
	const observe = (status: string) => events().filter(e => e.status === status);
	const transports = (): Observation[] => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
	const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
	let delegated = 0, reads = 0, processed = 0, waiting = false, busy = false, error: unknown;
	const gate = Promise.withResolvers<void>();
	const check = () => {
		if (error) throw error;
		assert.equal(observe("error").length + observe("failed").length, 0, "native operation failed");
	};
	return {
		launch,
		childObserver: `pi.on('session_start', (_, ctx) => record({status:'child', child:ctx.sessionManager.getSessionId(), pid:process.pid}));`,
		observer: `
  pi.on('session_start', (event, ctx) => record({status:'bind', parent:ctx.sessionManager.getSessionId(), reason:event.reason, pid:process.pid}));
  pi.on('agent_settled', (_, ctx) => { if (ctx.isIdle() && !ctx.hasPendingMessages()) record({status:'idle'}); });
  pi.on('tool_execution_end', e => {
    if (e.isError) record({status:'error'});
    if (e.toolName === 'read' && e.result.content[0].text.trim() === '${handled}') record({status:'processed',pid:process.pid});
  });
  pi.on('message_start', ({message},ctx) => {
    if (message.customType === 'subagent-notify') record({status:'notice', parent:ctx.sessionManager.getSessionId(), runs:message.details.runs, pid:process.pid});
  });
  pi.events.on('subagent:async-complete', ({id,state}) => {
    record({id,status:state});
    if (${offline} && state === 'complete' && !existsSync(${JSON.stringify(path.join(root, "resume"))})) {
      // The busy parent has accepted a real follow-up but has not started it. Lose
      // just this disposable Pi; the same shell then reopens the original session.
      appendFileSync(${JSON.stringify(path.join(root, "resume"))}, 'once');
      process.exit(0);
    }
  });`,
		async respond(isParent: boolean, messages: Array<{ role: string; content: unknown }>) {
			try {
				const last = messages.at(-1)!, text = JSON.stringify(last.content);
				if (!isParent) {
					if (last.role !== "tool") {
						assert.equal(++reads, 1, "child prompt must not be repeated");
						return call("read", { path: "proof.txt" });
					}
					assert.ok(text.includes(proof));
					waiting = true;
					await gate.promise;
					return { content: `verified ${proof}` };
				}
				if (text.includes(`verified ${proof}`)) {
					assert.equal(++processed, 1, "a result caused another parent action");
					return call("read", { path: `${proof}.txt` });
				}
				if (text.includes(handled)) return { content: "Processed." };
				if (last.role === "tool") {
					if (offline) {
						busy = true;
						await until(() => observe("complete").length > 0, "native completion while parent is busy");
					}
					return { content: "Delegated." };
				}
				assert.equal(++delegated, 1, "unexpected dispatch after recovery");
				return call("subagent", { agent: "tabcheck", task: "Read proof.txt once", cwd: child, async: true, options: { machine: "local", acceptance: false } });
			} catch (cause) { error ??= cause; return { content: "Fixture stopped." }; }
		},
		async verify(t: TestContext, initial: Snapshot, snapshot: () => Promise<Snapshot>, owner: Agent, reloadParent: () => Promise<unknown>) {
			try {
				await until(() => { check(); return waiting && (offline ? busy : observe("idle").length > 0); }, "real child read and parent state");
				const active = await snapshot();
				const original = active.agents.find(a => a.name?.startsWith("pi-") && a.workspace_id === owner.workspace_id);
				assert.ok(original?.agent_session);
				assert.equal(active.tabs.length, initial.tabs.length + 1);
				assert.equal(observe("queued").length, 1);
				if (reload) {
					assert.ok(transports().some(e => e.status === "subscribe"));
					fs.writeFileSync(cut, "once", { flag: "wx" });
					await until(() => { check(); return transports().filter(e => e.status === "subscribe").length === 2; }, "renewed Herdr subscription");
					assert.deepEqual(active.agents.find(a => a.pane_id === owner.pane_id)?.agent_session, owner.agent_session);
					await reloadParent();
					await until(() => { check(); return observe("bind").length === 2; }, "parent extension reload");
				}
				gate.resolve();
				await until(() => { check(); return observe("processed").length > 0 && events().at(-1)?.status === "idle"; }, "automatic parent action after recovery");
				const after = await snapshot(), bindings = observe("bind"), notices = observe("notice"), runs = notices.flatMap(event => event.runs ?? []);
				const sequence = transports().map(e => e.status);
				assert.deepEqual([delegated, reads, processed, observe("processed").length, observe("queued").length, notices.length, runs.length], [1, 1, 1, 1, 1, 1, 1]);
				assert.equal(bindings.length, offline || reload ? 2 : 1);
				assert.ok(bindings.every(b => b.parent === id));
				assert.equal(notices[0]!.parent, id);
				assert.equal(notices[0]!.pid, bindings.at(-1)!.pid);
				assert.equal(new Set(bindings.map(b => b.pid)).size, offline ? 2 : 1);
				assert.equal(observe("child").length, 1);
				const receipt = runs[0]!.nativeMachine?.receipt;
				assert.equal(receipt?.nativeSessionId, observe("child")[0]!.child);
				assert.equal(receipt?.runId, observe("queued")[0]!.id);
				assert.equal(receipt?.parentSessionId, id);
				assert.equal(receipt?.state, "settled");
				assert.ok(receipt.acceptanceObserved);
				assert.match(receipt.requestId, /^1_[a-f0-9]+$/u);
				assert.equal(after.focused_pane_id, initial.focused_pane_id);
				assert.equal(after.tabs.length, initial.tabs.length + 1);
				const retained = after.agents.filter(a => a.name === original.name);
				assert.equal(retained.length, 1);
				for (const key of ["workspace_id", "tab_id", "pane_id", "terminal_id", "agent_session"] as const) assert.deepEqual(retained[0]![key], original[key]);
				assert.doesNotThrow(() => process.kill(observe("child")[0]!.pid!, 0));
				if (!offline) {
					assert.equal(sequence.filter(e => e === (reload ? "cut-control" : "cut-before-ack")).length, 1);
					assert.equal(sequence.filter(e => e === "subscribe").length, 2);
					assert.ok(sequence.lastIndexOf("snapshot") > sequence.lastIndexOf("subscribe"));
				}
				t.diagnostic(`${scenario}: ${JSON.stringify(receipt)}; parent processes=${bindings.map(b => b.pid)}; child=${observe("child")[0]!.pid}; ${original.workspace_id}/${original.tab_id}/${original.pane_id}/${original.terminal_id}; dispatch=1 read=1 handled=1 retained=1; ${sequence.join(" ")}`);
			} finally { gate.resolve(); }
		},
	};
}
