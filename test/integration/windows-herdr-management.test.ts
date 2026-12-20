import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { managementObserver, managementParent, managementStep } from "../support/windows-herdr-management.ts";

const checkout = { spec: "s1", task: "api", requestId: "same-turn", authorized: true };
const call = (name: string, args: object, id?: string) => ({ name, args, id });
const name = "subagent_worktree", released = "Released s1/api";
const settled = (stop: string) => ({ stage: "settled", stop, aborted: false, idle: true, pending: false });

function release() {
	const events: { stage: string; text?: string; [key: string]: unknown }[] = [];
	const step = managementStep("release", checkout, () => events);
	const id = step.callId, args = { op: "release", checkout };
	const start = () => {
		events.push({ stage: "user", text: step.prompt });
		assert.deepEqual(step.respond({ role: "user", content: step.prompt }, true, call), { name, args, id });
		events.push({ stage: "call", name, args, id });
	};
	const finish = (text: string) => {
		events.push({ stage: "result", name, id, text, isError: false });
		assert.deepEqual(step.respond({ role: "tool", tool_call_id: id, content: text }, true, call), { content: `observed ${id}` });
	};
	return { step, start, finish, events, id };
}

test("a transport ACK without a new Pi user message cannot inherit the previous release", () => {
	// Minimized boundary: call 6 returned, assistant stopped, prompt 197 was ACKed.
	// No later user message was observed. Inject a late result only as a counterexample.
	const repeat = managementStep("release", checkout, () => []);
	assert.equal(repeat.result(), undefined);
	repeat.respond({ role: "tool", tool_call_id: "call_subagent_worktree6", content: "Released s1/api" }, true, call);
	assert.throws(repeat.result, /stale|unexpected/iu);
});

test("the model seeing a return is not the parent settling that operation", () => {
	const { step, events, start, finish, id } = release();
	start();
	finish(released);
	assert.equal(step.result(), undefined);
	events.push(settled(`observed ${id}`));
	assert.equal(step.result(), released);
});

test("no user, user without a call, call without a return and return without settlement stay distinct", () => {
	const { step, events, start, finish } = release();
	assert.equal(step.progress(), "Pi receipt unknown");
	start();
	const started = events.pop()!;
	assert.equal(step.progress(), "user observed; call unconfirmed");
	events.push(started);
	assert.equal(step.progress(), "called; return unknown");
	assert.equal(step.result(), undefined);
	finish(released);
	assert.equal(step.progress(), "returned; settlement unknown");
});

test("identical authorization requires two independently received, called and settled turns", () => {
	const first = release(), second = release();
	assert.notEqual(first.id, second.id);
	assert.notEqual(first.step.prompt, second.step.prompt);
	for (const [turn, text] of [[first, released], [second, "already released"]] as const) {
		turn.start();
		turn.finish(text);
		turn.events.push(settled(`observed ${turn.id}`));
		assert.equal(turn.step.result(), text);
	}
});

test("an old return or an authorization change cannot prove a new call", () => {
	for (const change of [{ id: "old" }, { args: { op: "release", checkout: { ...checkout, authorized: false } } }]) {
		const { step, events, start } = release();
		start();
		Object.assign(events[1]!, change);
		assert.throws(step.result, /call/iu);
	}
	const { step, start, events } = release();
	start();
	events.push({ stage: "result", name, id: "old", text: released, isError: false });
	assert.throws(step.result, /result/iu);
});

test("an unobserved or duplicate model input never issues another call, even after a matching input", () => {
	for (const mode of ["missing", "old", "duplicate"]) {
		const { step, events, start } = release();
		if (mode === "duplicate") start();
		if (mode === "old") events.push({ stage: "user", text: step.prompt });
		const input = { role: "user", content: step.prompt };
		const unexpected = { content: "unexpected operation" };
		assert.deepEqual(step.respond(mode === "old" ? { ...input, content: "previous prompt" } : input, true, call), unexpected);
		assert.deepEqual(step.respond(input, true, call), unexpected);
		assert.throws(step.result, /unexpected/iu);
		assert.match(step.progress(), /invalid/iu);
	}
});

test("the settled return must still match the real tool result seen by the model", () => {
	const { step, start, finish, events, id } = release();
	start();
	finish(released);
	events[2]!.text = "already released";
	events.push(settled(`observed ${id}`));
	assert.throws(step.result, /result/iu);
});

const parent = { id: "parent", pane: "p1", pid: 11 };
const delegate = "Delegate both changes together.";
function fixture() {
	// Execute the same parent-only observer embedded in the opt-in fixture. No Pi, RPC or Git.
	const records: any[] = [], branch: object[] = [];
	const handlers = new Map<string, (event: object, ctx: object) => void>();
	const ctx = { sessionManager: { getSessionId: () => parent.id, getBranch: () => branch }, isIdle: () => true, hasPendingMessages: () => false };
	runInNewContext(managementObserver, {
		pi: { on: (key: string, handler: (event: object, ctx: object) => void) => handlers.set(key, handler) },
		process: { env: { HERDR_PANE_ID: parent.pane }, pid: parent.pid },
		record: (value: object) => records.push(JSON.parse(JSON.stringify(value))),
	});
	const emit = (type: string, event: object) => handlers.get(type)?.(event, ctx);
	function message(role: string, text: string, extra = {}) {
		const entry = { type: "message", message: { role, content: [{ type: "text", text }], ...extra } };
		emit("message_end", entry);
		branch.push(entry); // Pi persists after the extension message_end hook.
		return entry.message.content;
	}
	function tool(toolName: string, toolCallId: string, args: object, text: string, isError = false) {
		message("assistant", "", { stopReason: "toolUse" });
		emit("tool_execution_start", { toolName, toolCallId, args });
		message("toolResult", text, { toolName, toolCallId, isError });
		return { role: "tool", tool_call_id: toolCallId, content: text };
	}
	const settle = () => emit("agent_settled", { aborted: false });
	message("user", delegate);
	tool("subagent", "call_subagent", {}, "batch");
	message("assistant", "observed", { stopReason: "stop" });
	const gate = managementParent(parent, delegate, () => records);
	return { gate, message, tool, settle, records };
}

test("even a persisted dispatch stop and Herdr idle cannot replace settlement of the original parent", () => {
	const { gate, settle, records } = fixture();
	assert.equal(gate.ready(), false);
	assert.throws(() => gate.begin("release", checkout), /unsettled/iu);
	settle();
	assert.equal(gate.ready(), true);
	for (const change of [{ id: "another" }, { pane: "p2" }, { pid: 12 }]) {
		Object.assign(records.at(-1), parent, change);
		assert.throws(gate.ready, /identity/iu);
	}
});

test("replay discovery, integration, refusals and two releases through the embedded observer", () => {
	const { gate, settle, message, tool, records } = fixture();
	settle();
	const turns = [
		{ op: "integrate", checkout: { spec: "s1", task: "api", policy: "no-ff", authorized: true }, text: "Integrated s1/api" },
		{ op: "release", checkout, text: "writer active; window active", refused: true },
		{ op: "release", checkout, text: "window active", refused: true },
		{ op: "release", checkout, text: released },
		{ op: "release", checkout, text: "already released" },
	];
	for (const { op, checkout: grant, text, refused } of turns) {
		const step = gate.begin(op, grant, refused);
		assert.equal(gate.ready(), false);
		let input: Parameters<typeof step.respond>[0] = { role: "user", content: message("user", step.prompt) };
		if (op === "integrate") {
			const search = step.respond(input, false, call) as ReturnType<typeof call>;
			assert.equal(search.name, "tool_search");
			input = tool(search.name, search.id!, search.args, "found");
			message("system", "tool added");
		}
		const { callId } = step;
		const args = { op, checkout: grant };
		assert.deepEqual(step.respond(input, true, call), { name, args, id: callId });
		const result = tool(name, callId, args, text, refused);
		assert.equal(step.result(), undefined);
		step.respond(result, true, call);
		message("assistant", `observed ${callId}`, { stopReason: "stop" });
		assert.equal(gate.ready(), false);
		settle();
		assert.equal(step.result(), text);
		assert.equal(gate.ready(), true);
	}
	records.push(records.at(-1));
	assert.throws(gate.ready, /unexpected/iu);
});

test("aborted, queued, non-idle or stale stops cannot admit another request", () => {
	for (const change of [{ aborted: true }, { pending: true }, { idle: false }, { stop: "observed old" }]) {
		const { gate, records, settle } = fixture();
		settle();
		Object.assign(records.at(-1).evidence, change);
		assert.throws(gate.ready, /settled/iu);
	}
});
