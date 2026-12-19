import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { SubagentNotifyDetails } from "../../src/runs/background/notify.ts";

export const recoveryCases = ["lost-acceptance", "running-reload", "offline-result", "offline-handback"] as const;
type Observation = { status: string; id?: string; parent?: string; child?: string; pid?: number; runs?: SubagentNotifyDetails[]; agents?: Agent[]; tab?: { workspaceId: string; tabId: string; paneId: string; terminalId: string } };
type Agent = { pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; name?: string; agent_session?: object };
type Snapshot = { focused_pane_id: string; agents: Agent[]; tabs: { tab_id: string }[] };

export function assertRecoveryPanes(initialPaneCount: number, log: string) {
	assert.equal(log.includes('method="pane.split"'), false, "recovery must not request a split");
	// The first prompt dispatches the task. Count every spawn since then, even if a duplicate later closed.
	const dispatch = log.indexOf('method="agent.prompt"');
	assert.notEqual(dispatch, -1, "missing recovery dispatch in the server log");
	const spawns = (events: string) => events.match(/event="pane\.spawned"/gu)?.length ?? 0;
	assert.equal(spawns(log.slice(0, dispatch)), initialPaneCount, "setup must match the pre-dispatch snapshot");
	assert.equal(spawns(log.slice(dispatch)), 1, "recovery must spawn exactly one child pane");
}

export function hostRecheckedPair(trace: Observation[], pid: number | undefined, since = 0) {
	if (!pid) return false;
	const bind = trace.findLastIndex(e => e.status === "host-bind" && e.pid === pid);
	const ack = trace.findLastIndex(e => e.status === "host-ack" && e.pid === pid);
	return bind >= 0 && ack > bind && ack >= since && trace.findLastIndex(e => e.status === "host-pair" && e.pid === pid) > ack;
}

/** The only fault injection is a lost transport or the isolated parent exiting.
 * No task, acceptance, result or completion event is synthesized by this fixture. */
export function recoveryFixture(scenario: string, root: string, child: string, parent: string, proof: string, cli: string,
	events: () => Observation[], until: (read: () => boolean, what: string) => Promise<boolean>, withHost = false, followUp = randomUUID()) {
	if (!recoveryCases.some(name => name === scenario)) return;
	const offline = scenario === "offline-result", reload = scenario === "running-reload", handback = scenario === "offline-handback";
	const resume = path.join(root, "resume"), barrier = path.join(root, "bin", "unread.cjs"), acknowledged = randomUUID();
	if (handback) {
		assert.ok(withHost, "offline handback requires the real host");
		fs.writeFileSync(path.join(parent, `${followUp}.txt`), acknowledged);
		// Only this worker can unblock the dormant first Pi. It observes the fixture
		// marker, not the result directory. Neither watcher nor publication is patched.
		fs.writeFileSync(barrier, `const fs = require('node:fs'), { workerData } = require('node:worker_threads');
const signal = new Int32Array(workerData);
const check = () => {
  if (!fs.existsSync(${JSON.stringify(resume)})) return;
  watch.close();
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
};
const watch = fs.watch(__dirname + '/..', check);
check();`);
	}
	const id = randomUUID(), trace = path.join(root, "transport.jsonl"), preload = path.join(root, "bin", "disconnect.cjs");
	const cut = path.join(root, "disconnect"), handled = randomUUID();
	fs.writeFileSync(path.join(parent, `${proof}.txt`), handled);
	fs.writeFileSync(preload, `const fs = require('node:fs'), net = require('node:net');
const child = !!process.env.PI_SUBAGENTS_HERDR_BRIDGE;
const runner = process.argv.some(a => /subagent-runner-bootstrap\\.[cm]?[jt]s$/.test(a));
const record = (status, agents) => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({status, pid:process.pid, agents})+'\\n');
if (${withHost} && !child && !runner) {
  // Observe only the isolated host's own requests and replies. Never inject a reply or a Pi event.
  const write = net.Socket.prototype.write;
  let dropped = false;
  net.Socket.prototype.write = function(data, ...args) {
    if (typeof data === 'string' && data.startsWith('{"id":"pi-view:')) {
      const request = JSON.parse(data);
      let raw = '';
      const reply = chunk => {
        raw += chunk;
        const end = raw.indexOf('\\n');
        if (end < 0) return;
        this.off('data', reply);
        const response = JSON.parse(raw.slice(0, end));
        if (response.id !== request.id || response.error) return;
        if (request.method === 'events.subscribe' && response.result?.type === 'subscription_started') {
          record('host-ack');
          if (${reload} && !dropped) {
            const file = ${JSON.stringify(cut)};
            const disconnect = () => {
              if (dropped || !fs.existsSync(file)) return;
              dropped = true;
              fs.unwatchFile(file, disconnect);
              record('cut-host');
              this.destroy();
            };
            fs.watchFile(file, {interval:50, persistent:false}, disconnect);
            this.once('close', () => fs.unwatchFile(file, disconnect));
          }
        }
        if (request.method === 'session.snapshot' && response.result?.type === 'session_snapshot') {
          const agents = response.result.snapshot.agents.filter(a => a.agent === 'pi' && a.agent_session);
          if (agents.length === 2) record('host-pair', agents.map(({workspace_id, tab_id, pane_id, terminal_id, agent_session}) =>
            ({workspace_id, tab_id, pane_id, terminal_id, agent_session})));
        }
      };
      this.on('data', reply);
    }
    return write.call(this, data, ...args);
  };
}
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
	const launch = `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "preload=%~dp0disconnect.cjs"\r\nset NODE_OPTIONS=--require="%preload:\\=/%"\r\nif defined PI_SUBAGENTS_HERDR_BRIDGE (\r\n${command} %*\r\nexit /b\r\n)\r\n${start}\r\n${offline || handback ? `if exist "%~dp0..\\resume" ${start}\r\n` : ""}`;
	const observe = (status: string) => events().filter(e => e.status === status);
	const transports = (): Observation[] => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
	const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
	let delegated = 0, reads = 0, processed = 0, manualTurns = 0, actions = 0, waiting = false, busy = false, error: unknown;
	const gate = Promise.withResolvers<void>();
	const check = () => {
		if (error) throw error;
		assert.equal(observe("error").length + observe("failed").length, 0, "native operation failed");
	};
	return {
		launch,
		childObserver: `pi.on('session_start', (_, ctx) => record({status:'child', child:ctx.sessionManager.getSessionId(), pid:process.pid}));`,
		observer: `
  const hostTrace = value => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({...value, pid:process.pid}) + '\\n');
  pi.on('session_start', (event, ctx) => {
    const parent = ctx.sessionManager.getSessionId();
    record({status:'bind', parent, reason:event.reason, pid:process.pid});
    if (${withHost}) hostTrace({status:'host-bind', parent});
  });
  // Observe the host's real status reply without issuing an extra query or refreshing the host.
  if (${withHost && (offline || handback)}) pi.events.on('subagents:rpc:v1:request', ({method, requestId}) => {
    if (method !== 'status' || requestId.startsWith('probe-')) return;
    const off = pi.events.on('subagents:rpc:v1:reply:' + requestId, reply => {
      off();
      if (!reply.success || reply.requestId !== requestId || reply.method !== 'status') return;
      for (const run of reply.data?.asyncSnapshot?.runs ?? []) {
        if (run.state === 'complete' && run.herdrTab?.state === 'attached') hostTrace({status:'host-complete', id:run.id, tab:run.herdrTab});
      }
    });
  });
  if (${handback} && !existsSync(${JSON.stringify(resume)})) pi.registerCommand('fixture-park-unread', {
    description: 'Park only the disposable original parent before publication',
    async handler(_, ctx) {
      const { Worker } = await import('node:worker_threads');
      const signal = new Int32Array(new SharedArrayBuffer(4));
      new Worker(${JSON.stringify(barrier)}, { workerData: signal.buffer });
      record({status:'parked', parent:ctx.sessionManager.getSessionId(), pid:process.pid});
      Atomics.wait(signal, 0, 0, 60000);
      if (Atomics.load(signal, 0) !== 1) return record({status:'error'});
      record({status:'exit-unread', pid:process.pid});
      process.exit(0);
    }
  });
  pi.on('agent_settled', (_, ctx) => { if (ctx.isIdle() && !ctx.hasPendingMessages()) record({status:'idle'}); });
  pi.on('tool_execution_end', e => {
    if (e.isError) record({status:'error'});
    if (e.toolName === 'read' && e.result.content[0].text.trim() === '${handled}') record({status:'processed',pid:process.pid});
    if (e.toolName === 'read' && e.result.content[0].text.trim() === '${acknowledged}') record({status:'manual-ack',pid:process.pid});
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
				if (handback && text.includes(followUp)) {
					if (!isParent) {
						assert.equal(++manualTurns, 1);
						return { content: `interactive ${followUp}` };
					}
					assert.ok(text.includes(`interactive ${followUp}`));
					assert.equal(++actions, 1);
					return call("read", { path: `${followUp}.txt` });
				}
				if (handback && isParent && text.includes(acknowledged)) return { content: "Handback processed." };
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
		async verifyHandback(requestId: string, original: Agent) {
			assert.ok(handback && withHost);
			const task = observe("queued")[0]!.id;
			await until(() => {
				check();
				const pid = observe("bind")[1]?.pid, trace = transports();
				return !!pid && observe("manual-ack").length > 0 && events().at(-1)?.status === "idle"
					&& hostRecheckedPair(trace, pid) && trace.some(e => e.pid === pid && e.status === "host-complete" && e.id === task);
			}, "reopened Pi read the handback proof and its host confirmed the original Tab");
			const bindings = observe("bind"), pid = bindings[1]!.pid, notice = observe("notice")[1]!;
			assert.deepEqual(bindings.map(b => b.parent), [id, id]);
			assert.notEqual(pid, bindings[0]!.pid);
			assert.deepEqual(observe("exit-unread").map(e => e.pid), [bindings[0]!.pid]);
			assert.deepEqual(observe("manual-ack").map(e => e.pid), [pid]);
			assert.deepEqual([delegated, reads, processed, manualTurns, actions, observe("child").length, observe("queued").length, observe("notice").length], [1, 1, 1, 1, 1, 1, 1, 2]);
			assert.deepEqual([notice.pid, notice.parent, notice.runs?.length, notice.runs?.[0]?.runId], [pid, id, 1, requestId]);
			assert.deepEqual(notice.runs![0]!.nativeMachine?.receipt, { parentSessionId: id, nativeSessionId: observe("child")[0]!.child,
				runId: task, requestId, state: "settled", acceptanceObserved: true });
			for (const event of transports().filter(e => e.pid === pid && e.status === "host-complete" && e.id === task)) {
				assert.deepEqual(event.tab, { state: "attached", workspaceId: original.workspace_id, tabId: original.tab_id, paneId: original.pane_id, terminalId: original.terminal_id });
			}
			return pid;
		},
		async verify(t: TestContext, initial: Snapshot, snapshot: () => Promise<Snapshot>, owner: Agent, reloadParent: () => Promise<unknown>) {
			try {
				const hostReady = (since = 0) => !withHost || hostRecheckedPair(transports(), observe("bind").at(-1)?.pid, since);
				await until(() => { check(); return waiting && (offline ? busy : observe("idle").length > 0) && hostReady(); }, "real child read and parent state");
				const active = await snapshot();
				const original = active.agents.find(a => a.name?.startsWith("pi-") && a.workspace_id === owner.workspace_id);
				assert.ok(original?.agent_session);
				assert.equal(active.tabs.length, initial.tabs.length + 1);
				assert.equal(observe("queued").length, 1);
				if (reload) {
					assert.ok(transports().some(e => e.status === "subscribe"));
					fs.writeFileSync(cut, "once", { flag: "wx" });
					await until(() => {
						check();
						const trace = transports(), lost = trace.findIndex(e => e.status === "cut-host");
						return trace.filter(e => e.status === "subscribe").length === 2 && (!withHost || (lost >= 0 && hostReady(lost + 1)));
					}, "renewed Herdr subscription");
					assert.deepEqual(active.agents.find(a => a.pane_id === owner.pane_id)?.agent_session, owner.agent_session);
					const beforeReload = transports().length;
					await reloadParent();
					await until(() => { check(); return observe("bind").length === 2 && hostReady(beforeReload); }, "parent extension reload");
				}
				gate.resolve();
				await until(() => {
					check();
					if (!observe("processed").length || events().at(-1)?.status !== "idle") return false;
					if (!withHost || !offline) return true;
					const pid = observe("bind")[1]?.pid, trace = transports();
					return hostRecheckedPair(trace, pid) && trace.some(e => e.pid === pid && e.status === "host-complete" && e.id === observe("queued")[0]?.id);
				}, "automatic parent action and host recheck after recovery");
				const after = await snapshot(), bindings = observe("bind"), notices = observe("notice"), runs = notices.flatMap(event => event.runs ?? []);
				const trace = transports(), sequence = trace.map(e => e.status);
				if (withHost) {
					assert.equal(sequence.filter(s => s === "cut-host").length, reload ? 1 : 0);
					assert.deepEqual(trace.filter(e => e.status === "host-bind").map(e => [e.pid, e.parent]), bindings.map(b => [b.pid, b.parent]));
					for (const b of bindings) assert.ok(hostRecheckedPair(trace, b.pid));
					if (offline) {
						const final = bindings[1]!.pid;
						const completed = trace.slice(trace.findLastIndex(e => e.status === "host-bind") + 1)
							.filter(e => e.status === "host-complete" && e.pid === final && e.id === observe("queued")[0]!.id);
						assert.ok(completed.length > 0);
						for (const { tab } of completed) assert.deepEqual([tab?.workspaceId, tab?.tabId, tab?.paneId, tab?.terminalId],
							[original.workspace_id, original.tab_id, original.pane_id, original.terminal_id]);
					}
					for (const event of trace.filter(e => e.status === "host-pair")) {
						assert.ok(bindings.some(b => b.pid === event.pid));
						for (const agent of [owner, original]) {
							const observed = event.agents?.find(a => a.pane_id === agent.pane_id);
							for (const key of ["workspace_id", "tab_id", "terminal_id", "agent_session"] as const) assert.deepEqual(observed?.[key], agent[key]);
						}
					}
				}
				assert.deepEqual([delegated, reads, processed, observe("processed").length, observe("queued").length, notices.length, runs.length], [1, 1, 1, 1, 1, 1, 1]);
				assert.equal(bindings.length, offline || reload ? 2 : 1);
				assert.ok(bindings.every(b => b.parent === id));
				assert.equal(notices[0]!.parent, id);
				assert.equal(notices[0]!.pid, bindings.at(-1)!.pid);
				assert.equal(observe("processed")[0]!.pid, bindings.at(-1)!.pid);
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
				if (!offline && !handback) {
					assert.equal(sequence.filter(e => e === (reload ? "cut-control" : "cut-before-ack")).length, 1);
					assert.equal(sequence.filter(e => e === "subscribe").length, 2);
					assert.ok(sequence.lastIndexOf("snapshot") > sequence.lastIndexOf("subscribe"));
				}
				t.diagnostic(`${scenario}: ${JSON.stringify(receipt)}; parent processes=${bindings.map(b => b.pid)}; child=${observe("child")[0]!.pid}; ${original.workspace_id}/${original.tab_id}/${original.pane_id}/${original.terminal_id}; dispatch=1 read=1 notices=1 handled=1 retained=1; ${trace.map(e => `${e.status}:${e.pid}`).join(" ")}`);
			} finally { gate.resolve(); }
		},
	};
}
