import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { SubagentNotifyDetails } from "../../src/runs/background/notify.ts";

type Observation = { status: string; id?: string; tool?: string; parent?: string; busy?: number; runs?: SubagentNotifyDetails[] };
type Message = { role: string; content: unknown };

// Only the loopback provider controls *when* it returns model responses. Pi, its tools,
// and the native result path supply every fact about work that actually took place.
export function continuationFixture(parentDir: string, child: string, busy: boolean, events: () => Observation[], until: (check: () => boolean, what: string) => Promise<boolean>) {
	const proofs = [randomUUID(), randomUUID()];
	for (const [index, proof] of proofs.entries()) fs.writeFileSync(path.join(child, `evidence-${index}.txt`), proof);
	if (busy) {
		fs.writeFileSync(path.join(parentDir, "operation.txt"), "current operation");
		for (const [index, proof] of proofs.entries()) fs.writeFileSync(path.join(parentDir, `${proof}.txt`), `handled-${index}`);
	}
	const observed = (status: string) => events().filter(event => event.status === status);
	const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
	const delegate = (index: number) => call("subagent", {
		agent: "tabcheck", task: `Read evidence-${index}.txt once`, cwd: child, async: true, options: { machine: "local", acceptance: false },
	});
	let error: unknown;
	let working = false;
	return {
		prompt: busy ? "Delegate both checks, finish the current operation, then read each returned proof's file once."
			: "Delegate check 0. Once verified, delegate check 1 exactly once and report its result.",
		observer: `
  let busy = 0;
  pi.events.on('herdr:busy', ({active}) => { busy += active ? 1 : -1; });
  pi.on('message_end', ({message}) => {
    if (message.role === 'user') record({status: 'prompt'});
    if (message.role === 'assistant' && message.content.some(c => c.text === 'Verified both.')) record({status: 'verified'});
    if (message.role === 'assistant' && message.content.some(c => c.text === 'Operation finished.')) record({status: 'finished'});
  });
  pi.on('agent_settled', (_, ctx) => {
    if (ctx.isIdle() && !ctx.hasPendingMessages()) record({status: 'idle', busy});
  });
  pi.on('message_start', ({message}, ctx) => {
    if (message.customType === 'subagent-notify') record({status: 'notice', parent: ctx.sessionManager.getSessionId(), runs: message.details.runs});
  });
  pi.on('tool_execution_end', event => record({status: event.isError ? 'error' : 'action',
    tool: event.toolName === 'read' ? event.result.content[0].text.trim() : event.toolName}));
  pi.events.on('subagent:async-complete', ({id, state}) => record({id, status: state, busy}));`,
		async respond(parent: boolean, messages: Message[]) {
			try {
				const last = messages.at(-1)!;
				const text = JSON.stringify(last.content);
				if (!parent) {
					if (last.role !== "tool") {
						const file = text.match(/evidence-[01]\.txt/u)?.[0];
						assert.ok(file, "child received its own evidence task");
						return call("read", { path: file });
					}
					const index = proofs.findIndex(proof => text.includes(proof));
					assert.notEqual(index, -1, "real child read returned the random proof");
					if (busy) {
						// Finish B, then A, both during the same in-flight parent model response.
						await until(() => working && (index === 1 || observed("complete").length === 1), "busy parent and reverse completion order");
					} else await until(() => observed("idle").length > index, "idle parent before returning child evidence");
					return { content: `verified ${proofs[index]}` };
				}
				if (busy) {
					if (last.role === "tool") {
						if (text.includes("current operation")) return { content: "Operation finished." };
						if (text.includes("handled-")) return { content: "Processed." };
						if (observed("queued").length === 1) return delegate(1);
						working = true;
						await until(() => observed("complete").length === 2, "both native sends during the parent operation");
						return call("read", { path: "operation.txt" });
					}
					if (observed("queued").length === 0) return delegate(0);
					const proof = proofs.find(value => text.includes(`verified ${value}`));
					assert.ok(proof, "the parent received a real child result");
					return call("read", { path: `${proof}.txt` });
				}
				if (last.role === "tool") return { content: "Delegated." };
				if (text.includes(`verified ${proofs[0]}`)) {
					assert.equal(observed("queued").length, 1, "no repeat successor");
					return delegate(1);
				}
				if (text.includes(`verified ${proofs[1]}`)) return { content: "Verified both." };
				assert.equal(observed("queued").length, 0, "unexpected wake without evidence");
				return delegate(0);
			} catch (cause) {
				error ??= cause;
				return { content: "Fixture stopped." };
			}
		},
		async verify(t: TestContext) {
			await until(() => {
				if (error) throw error;
				assert.equal(observed("error").length, 0, "parent tool failed");
				return observed("idle").length >= (busy ? 1 : 3) && observed("complete").length >= 2;
			}, "automatic handling of both results");
			const ids = observed("queued").map(event => event.id);
			const actions = observed("action").map(event => event.tool);
			const notices = observed("notice");
			t.diagnostic(`parent ${actions.join(",")} · ${events().map(e => e.status).join(" ")}`);
			assert.equal(new Set(ids).size, 2);
			assert.equal(observed("prompt").length, 1);
			if (busy) {
				ids.reverse();
				const order = events().map(event => event.status);
				assert.ok(order.lastIndexOf("complete") < order.indexOf("finished") && order.indexOf("finished") < order.indexOf("notice"), "never steer the current operation");
				assert.deepEqual(actions, ["subagent", "subagent", "current operation", "handled-1", "handled-0"]);
			} else {
				assert.deepEqual(actions, ["subagent", "subagent"]);
				assert.equal(observed("verified").length, 1);
			}
			assert.deepEqual(observed("complete").map(event => event.id), ids);
			assert.deepEqual(observed("complete").map(event => event.busy), [1, 1], "queued notices still own a busy hold");
			assert.deepEqual(observed("idle").map(event => event.busy), busy ? [0] : [1, 1, 0], "release only after all follow-ups");
			const runs = notices.flatMap(event => event.runs ?? []);
			assert.deepEqual(runs.map(run => run.runId), ids);
			for (const [index, run] of runs.entries()) {
				const receipt = run.nativeMachine?.receipt;
				assert.ok(receipt, "the async notification carries the native request receipt");
				assert.equal(receipt.runId, ids[index]);
				assert.equal(receipt.parentSessionId, notices[0]!.parent);
				assert.equal(receipt.state, "settled");
				assert.equal(receipt.acceptanceObserved, true);
				assert.match(receipt.requestId, /^1_[a-f0-9]+$/u);
				assert.ok(receipt.nativeSessionId && receipt.nativeSessionId !== receipt.parentSessionId);
				assert.ok(run.nativeMachine?.finalGit?.head);
			}
			assert.equal(new Set(runs.map(run => run.nativeMachine?.receipt?.nativeSessionId)).size, 2);
		},
	};
}
