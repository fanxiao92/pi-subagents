import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Embedded only in the parallel-integration parent. Pi 1.2 emits message_end before
// persistence; at agent_settled the branch contains the final assistant message.
export const managementObserver = `
  const observe = (ctx, evidence) => record({status:'management', id:ctx.sessionManager.getSessionId(),
    pid:process.pid, pane:process.env.HERDR_PANE_ID, evidence});
  const textOf = message => message.content.filter(c => c.type === 'text').map(c => c.text).join('\\n');
  const approval = args => ({workflowRunId:args?.workflowRunId, key:args?.key});
  pi.on('message_end', ({message}, ctx) => {
    if (message.role === 'user') observe(ctx, {stage:'user', text:textOf(message)});
    if (message.role !== 'toolResult') return;
    const {toolName:name, toolCallId:id, isError, nestedCalls} = message;
    observe(ctx, {stage:'result', name, id, isError,
      ...(name === 'subagent' ? {workflowRunId:message.details?.runId} : {}),
      ...(name === 'subagent_worktree' ? {text:textOf(message)} : {}),
      ...(nestedCalls === undefined ? {} : {nestedCalls:{complete:nestedCalls?.complete,
        calls:Array.isArray(nestedCalls?.calls) ? nestedCalls.calls.map(c => ({name:c?.name, id:c?.id,
          status:c?.status, ...approval(c?.arguments)})) : null}})});
  });
  pi.on('tool_execution_start', ({toolName:name, toolCallId:id, args, parentToolCallId}, ctx) => {
    // Not all Pi projections include the parent. The IDs and the outer receipt are mandatory either way.
    if (parentToolCallId !== undefined && (name !== 'subagent_launch' || parentToolCallId !== 'call_subagent')) {
      observe(ctx, {stage:'unexpected-parent'});
      return;
    }
    observe(ctx, {stage:'call', name, id, ...(name === 'subagent_launch' ? approval(args)
      : name === 'subagent_worktree' || name === 'tool_search' ? {args} : {})});
  });
  pi.on('agent_settled', ({aborted}, ctx) => {
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === 'message')?.message;
    observe(ctx, {stage:'settled', aborted, idle:ctx.isIdle(), pending:ctx.hasPendingMessages(),
      stop:last?.role === 'assistant' && last.stopReason === 'stop' ? textOf(last) : null});
  });`;

type ModelMessage = { role: string; content: unknown; tool_call_id?: string };
type Call = (name: string, args: object, id?: string) => object;

type Evidence = { stage: string; text?: string; [key: string]: unknown };
const settled = (stop: string) => ({ stage: "settled", stop, aborted: false, idle: true, pending: false });

// Partial prefixes are normal while Pi is running. Never skip a mismatched or extra event.
function checkPrefix(events: Evidence[], expected: Evidence[]) {
	for (const [index, event] of events.entries()) {
		if (isDeepStrictEqual(event, expected[index])) continue;
		const reason = event.stage === expected[index]?.stage ? "evidence mismatch" : `expected ${expected[index]?.stage ?? "no more events"}`;
		throw new Error(`Unexpected parent Pi ${event.stage} at ${index}: ${reason}`);
	}
	return events.length === expected.length;
}

type Parent = { id: string; pid: number; pane: string };
export function managementParent(parent: Parent, prompt: string, read: () => (Parent & { status: string; evidence: Evidence })[]) {
	const history = () => read().filter(e => e.status === "management").map(e => {
		if (e.id !== parent.id || e.pid !== parent.pid || e.pane !== parent.pane) throw new Error("Parent Pi identity changed");
		return e.evidence;
	});
	let previous = (): Evidence[] | undefined => {
		// This foreground workflow uses the model call ID. Pi assigns /1 and /2 in start
		// order, so bind each key to its own record on the same top-level toolResult.
		const events = history(), id = "call_subagent";
		const keys = events[2]?.key === "task-2" ? ["task-2", "task-1"] : ["task-1", "task-2"];
		const approvals = keys.map((key, i) => ({ name: "subagent_launch", id: `${id}/${i + 1}`, workflowRunId: id, key }));
		const dispatch = [{ stage: "user", text: prompt }, { stage: "call", name: "subagent", id },
			...approvals.map(launch => ({ stage: "call", ...launch })),
			{ stage: "result", name: "subagent", id, workflowRunId: id, isError: false,
				nestedCalls: { complete: true, calls: approvals.map(launch => ({ ...launch, status: "ok" })) } }, settled("observed")];
		return checkPrefix(events, dispatch) ? dispatch : undefined;
	};
	return {
		ready: () => !!previous(),
		begin(op: string, checkout: object, expectError = false) {
			const before = previous();
			if (!before) throw new Error("Previous parent Pi turn unsettled");
			// Freeze the exact prefix validated by the previous result, not a fresh log length.
			let latest: Evidence[];
			const step = managementStep(op, checkout, () => {
				latest = history();
				if (!checkPrefix(latest.slice(0, before.length), before)) throw new Error("Parent Pi history truncated");
				return latest.slice(before.length);
			}, expectError);
			previous = () => step.result() ? latest : undefined;
			return step;
		},
	};
}

export function managementStep(op: string, checkout: object, read: () => Evidence[], expectError = false) {
	const nonce = randomUUID().replaceAll("-", "");
	const prompt = `Perform the authorized ${op} check ${nonce}`;
	const searchId = `find_${nonce}`, callId = `call_${nonce}`;
	const name = "subagent_worktree", args = { op, checkout }, stop = `observed ${callId}`;
	const search = { query: name };
	let searched = false, issued = false, confirmed: string | undefined, failure: Error | undefined;
	function inspect() {
		if (failure) throw failure;
		const events = read();
		const expected: Evidence[] = [{ stage: "user", text: prompt }];
		if (searched) expected.push({ stage: "call", name: "tool_search", id: searchId, args: search },
			{ stage: "result", name: "tool_search", id: searchId, isError: false });
		const beforeCall = expected.length;
		const text = confirmed ?? events[beforeCall + 1]?.text;
		if (issued) expected.push({ stage: "call", name, id: callId, args },
			{ stage: "result", name, id: callId, text, isError: expectError }, settled(stop));
		const complete = checkPrefix(events, expected);
		let phase = "Pi receipt unknown";
		if (events.length > beforeCall + 1) phase = complete ? "settled" : "returned; settlement unknown";
		else if (events.length > beforeCall) phase = "called; return unknown";
		else if (searched && events.length === 2) phase = "tool_search called; return unknown";
		else if (events.length) phase = "user observed; call unconfirmed";
		return { complete, text, phase };
	}
	return {
		prompt, callId,
		respond(last: ModelMessage, declared: boolean, call: Call) {
			const input = last.role === "user" && (last.content === prompt || (Array.isArray(last.content)
				&& last.content.length === 1 && last.content[0]?.type === "text" && last.content[0].text === prompt));
			try {
				const { complete, text } = inspect();
				if (!issued && complete && (searched ? last.role === "tool" && last.tool_call_id === searchId : input)) {
					if (declared) {
						issued = true;
						return call(name, args, callId);
					}
					if (!searched) {
						searched = true;
						return call("tool_search", search, searchId);
					}
				}
				if (issued && !confirmed && text && !complete && last.role === "tool" && last.tool_call_id === callId && last.content === text) {
					confirmed = text;
					return { content: stop };
				}
				failure = new Error(`Unexpected or stale ${op} model input for ${callId}`);
			} catch (error) { failure = error as Error; }
			return { content: "unexpected operation" };
		},
		progress() {
			try { return inspect().phase; }
			catch { return "invalid parent evidence"; } // Do not mask the original failure.
		},
		result() { return inspect().complete ? confirmed : undefined; },
	};
}
