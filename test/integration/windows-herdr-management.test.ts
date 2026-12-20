import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, resolveTranscript, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createAgentSession, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerRareTools } from "../../src/extension/rare-tools.ts";
import { approveWorkflowChildLaunch, registerSubagentLaunchTool } from "../../src/extension/subagent-launch-tool.ts";
import { flattenSubagentToolOptions } from "../../src/extension/subagent-options.ts";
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
const dispatchId = "call_subagent";
function approvalBatch() {
	const calls = ["task-1", "task-2"].map((key, index) => ({
		id: `${dispatchId}/${index + 1}`, name: "subagent_launch", status: "ok",
		arguments: { workflowRunId: dispatchId, key, agent: "tabcheck", task: `private instruction ${index}` },
	}));
	return { starts: structuredClone(calls), nestedCalls: { complete: true, calls } };
}

function fixture(batch = approvalBatch(), parentToolCallId?: string) {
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
	function start(toolName: string, toolCallId: string, args: object) {
		message("assistant", "", { stopReason: "toolUse", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }] });
		emit("tool_execution_start", { toolName, toolCallId, args });
	}
	function tool(toolName: string, toolCallId: string, args: object, text: string, isError = false) {
		start(toolName, toolCallId, args);
		message("toolResult", text, { toolName, toolCallId, isError });
		return { role: "tool", tool_call_id: toolCallId, content: text };
	}
	const settle = () => emit("agent_settled", { aborted: false });
	message("user", delegate);
	start("subagent", dispatchId, { tasks: [{ task: "private instruction 0" }, { task: "private instruction 1" }], async: false });
	// Pi 1.2 records the two execution starts, but only the outer call has a toolResult message.
	const launch = ({ name, id, arguments: args }: typeof batch.starts[number]) =>
		emit("tool_execution_start", { toolName: name, toolCallId: id, args, ...(parentToolCallId ? { parentToolCallId } : {}) });
	batch.starts.forEach(launch);
	message("toolResult", "batch", { toolName: "subagent", toolCallId: dispatchId, isError: false,
		details: { mode: "workflow", runId: dispatchId }, nestedCalls: batch.nestedCalls });
	message("assistant", "observed", { stopReason: "stop" });
	const gate = managementParent(parent, delegate, () => records);
	return { gate, message, tool, settle, records, launch };
}

test("both launch approvals belong to the single dispatch; never record the child instructions", () => {
	const { gate, records, settle } = fixture();
	settle();
	assert.equal(gate.ready(), true);
	assert.doesNotMatch(JSON.stringify(records), /private instruction/u);
});

test("the simplified dispatch trace without approvals cannot authorize management", () => {
	const { gate, settle } = fixture({ starts: [], nestedCalls: { complete: true, calls: [] } });
	settle();
	assert.throws(gate.ready, /result/iu);
});

test("an incomplete or unsuccessful launch receipt blocks the first management prompt", () => {
	for (const status of ["error", "unfinished", "incomplete"]) {
		const batch = approvalBatch();
		if (status === "incomplete") batch.nestedCalls.complete = false;
		else batch.nestedCalls.calls[1]!.status = status;
		const { gate, settle } = fixture(batch);
		settle();
		assert.throws(() => gate.begin("integrate", checkout), /unexpected parent Pi result/iu);
	}
});

test("a nested start may omit its caller, but cannot contradict the dispatch owner", () => {
	const matched = fixture(approvalBatch(), dispatchId);
	matched.settle();
	assert.equal(matched.gate.ready(), true);
	const wrong = fixture(approvalBatch(), "other");
	wrong.settle();
	assert.throws(wrong.gate.ready, /unexpected/iu);
});

test("starts and receipts independently require exactly two unique approvals for this parent and workflow", () => {
	const faults: Record<string, (list: ReturnType<typeof approvalBatch>["starts"]) => void> = {
		missing: list => list.pop(),
		extra: list => list.push({ ...list[1]!, id: `${dispatchId}/3` }),
		duplicateId: list => { list[1]!.id = list[0]!.id; },
		wrongParent: list => { list[1]!.id = "other/2"; },
		wrongWorkflow: list => { for (const item of list) item.arguments.workflowRunId = "another"; },
		mixedWorkflows: list => { list[1]!.arguments.workflowRunId = "another"; },
		duplicateKey: list => { list[1]!.arguments.key = "task-1"; },
		wrongKey: list => { list[1]!.arguments.key = "task-3"; },
		unexpectedTool: list => { list[1]!.name = "different"; },
	};
	for (const side of ["start", "receipt", "both"]) {
		for (const [fault, change] of Object.entries(faults)) {
			const batch = approvalBatch();
			if (side !== "receipt") change(batch.starts);
			if (side !== "start") change(batch.nestedCalls.calls);
			const { gate, settle } = fixture(batch);
			settle();
			assert.throws(gate.ready, /unexpected/iu, `${side}: ${fault}`);
		}
	}
});

test("Pi numbers starts, not task keys: each receipt must match the key at its own ID", () => {
	const batch = approvalBatch();
	const [first, second] = batch.starts;
	[first!.arguments, second!.arguments] = [second!.arguments, first!.arguments];
	const mismatch = fixture(batch);
	mismatch.settle();
	assert.throws(mismatch.gate.ready, /unexpected parent Pi result/iu);
	batch.nestedCalls.calls = structuredClone(batch.starts);
	const matched = fixture(batch);
	matched.settle();
	assert.equal(matched.gate.ready(), true);
});

test("a late launch or one interleaved with management cannot issue another tool call", () => {
	const late = fixture();
	late.settle();
	assert.equal(late.gate.ready(), true);
	late.launch(approvalBatch().starts[0]!);
	assert.throws(() => late.gate.begin("integrate", checkout), /unexpected/iu);
	const active = fixture();
	active.settle();
	const step = active.gate.begin("release", checkout);
	const input = { role: "user", content: active.message("user", step.prompt) };
	active.launch(approvalBatch().starts[1]!);
	assert.deepEqual(step.respond(input, true, call), { content: "unexpected operation" });
	assert.throws(step.result, /unexpected/iu);
});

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

test("discovery, both integrations, refusals and independent idempotency checks through the embedded observer", () => {
	const { gate, settle, message, tool, records } = fixture();
	settle();
	const grants = [checkout, { ...checkout, task: "ui", requestId: "ui-turn" }];
	const turns = [
		...grants.map(({ spec, task, authorized }) => ({ op: "integrate", checkout: { spec, task, policy: "no-ff", authorized },
			text: `Integrated s1/${task}`, refused: false })),
		...grants.flatMap(grant => [
			{ op: "release", checkout: grant, text: "writer active; window active", refused: true },
			{ op: "release", checkout: grant, text: "window active", refused: true },
			{ op: "release", checkout: grant, text: `Released s1/${grant.task}` },
			{ op: "release", checkout: grant, text: `Already released s1/${grant.task}` },
		]),
	];
	const ids = new Set<string>();
	for (const [index, { op, checkout: grant, text, refused }] of turns.entries()) {
		const step = gate.begin(op, grant, refused);
		assert.equal(gate.ready(), false);
		let input: Parameters<typeof step.respond>[0] = { role: "user", content: message("user", step.prompt) };
		if (index === 0) {
			const search = step.respond(input, false, call) as ReturnType<typeof call>;
			assert.equal(search.name, "tool_search");
			input = tool(search.name, search.id!, search.args, "found");
			message("system", "tool added");
		}
		const { callId } = step;
		assert.ok(!ids.has(callId));
		ids.add(callId);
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

test("in-memory Pi projects nested approvals, tool_search and the public worktree call to the same observer", async t => {
	// Use Pi's real tool discovery and approvals, but no child, Git executor, endpoint, CLI or Herdr.
	const cwd = mkdtempSync(join(tmpdir(), "psa-approvals-")), agentDir = join(cwd, "agent");
	const sessionManager = SessionManager.inMemory(cwd), settingsManager = SettingsManager.inMemory({});
	const faux = fauxProvider({ provider: "approval-test", models: [{ id: "local" }] });
	const records: any[] = [], actions: string[] = [];
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [createToolSearchExtension(), pi => {
			pi.registerProvider(faux.provider);
			registerSubagentLaunchTool(pi);
			pi.registerTool({
				name: "subagent", label: "Test dispatch", description: "Offer two approvals only", parameters: Type.Object({}),
				async execute(id, _args, signal, _update, ctx) {
					for (const key of ["task-1", "task-2"]) {
						const offer = await approveWorkflowChildLaunch(ctx, () => ({ workflowRunId: id, key, task: "private instruction" }), signal!);
						assert.deepEqual(offer, { task: "private instruction" });
					}
					return { content: [{ type: "text", text: "batch" }], details: { mode: "workflow", runId: id } };
				},
			});
			registerRareTools(pi, {
				flatten: params => flattenSubagentToolOptions(params),
				async run(_id, request) {
					actions.push(String(request.action));
					return { content: [{ type: "text", text: "synthetic result" }], details: { mode: "management", results: [] } };
				},
			}, undefined);
			runInNewContext(managementObserver, { pi, process: { env: { HERDR_PANE_ID: parent.pane }, pid: parent.pid },
				record: (value: object) => records.push(JSON.parse(JSON.stringify(value))) });
		}],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), allowModelNetwork: false });
	const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager, resourceLoader, modelRuntime,
		model: faux.getModel("local"), noTools: "builtin" });
	t.after(() => session.dispose());
	await session.bindExtensions({});
	faux.setResponses([fauxAssistantMessage(fauxToolCall("subagent", {}, { id: dispatchId }), { stopReason: "toolUse" }), fauxAssistantMessage("observed")]);
	await session.prompt(delegate);
	const gate = managementParent({ ...parent, id: sessionManager.getSessionId() }, delegate, () => records);
	const step = gate.begin("integrate", { spec: "s1", task: "api", runId: "child", baseCommit: "a".repeat(40), commit: "b".repeat(40),
		integrationBranch: "integrate/test", expectedHead: "a".repeat(40), authorized: true, createIntegration: true, policy: "no-ff" });
	const respond: FauxResponseStep = context => {
		// The fixture's openai-completions provider folds tool additions into the first system message.
		const { messages } = resolveTranscript(context, false);
		const last = messages.at(-1)!;
		const input = last.role === "toolResult" ? { role: "tool", tool_call_id: last.toolCallId,
			content: last.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n") } : last;
		const delta = step.respond(input, getCurrentTools(messages).some(tool => tool.name === name), call);
		if ("content" in delta) return fauxAssistantMessage(String(delta.content));
		const request = delta as ReturnType<typeof call>;
		return fauxAssistantMessage(fauxToolCall(request.name, { ...request.args }, { id: request.id }), { stopReason: "toolUse" });
	};
	faux.setResponses([respond, respond, respond]);
	await session.prompt(step.prompt);
	assert.equal(step.result(), "synthetic result");
	assert.deepEqual(actions, ["worktree.integrate"]);
	assert.deepEqual(records.filter(r => r.evidence.stage === "call").map(r => r.evidence.name),
		["subagent", "subagent_launch", "subagent_launch", "tool_search", "subagent_worktree"]);
	assert.doesNotMatch(JSON.stringify(records), /private instruction/u);
});

test("aborted, queued, non-idle or stale stops cannot admit another request", () => {
	for (const change of [{ aborted: true }, { pending: true }, { idle: false }, { stop: "observed old" }]) {
		const { gate, records, settle } = fixture();
		settle();
		Object.assign(records.at(-1).evidence, change);
		assert.throws(gate.ready, /settled/iu);
	}
});
