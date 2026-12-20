import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Isolated host adapter: ask the native extension. Never produce a child result or a wakeup.
export default function (pi: ExtensionAPI) {
	pi.registerCommand("fixture-control", {
		description: "Exercise native Windows Herdr control",
		async handler(action, ctx) {
			const log = join(process.env.PI_CODING_AGENT_DIR!, "control.jsonl");
			if (action === "queue" && process.env.PI_SUBAGENTS_HERDR_BRIDGE) {
				pi.sendUserMessage("obsolete-autofollowup", { deliverAs: "followUp" });
				appendFileSync(log, JSON.stringify({ action, answer: { requested: true } }) + "\n");
				return;
			}
			if (action === "replace-parent" && !process.env.PI_SUBAGENTS_HERDR_BRIDGE) {
				const answer = await ctx.newSession();
				appendFileSync(log, JSON.stringify({ action, answer }) + "\n");
				return;
			}
			let response: Promise<unknown> | undefined;
			pi.events.emit("pi-subagents:herdr-control:v1", {
				action, sessionId: ctx.sessionManager.getSessionId(), respond(answer: Promise<unknown>) { response = answer; },
			});
			const answer = response ? await response : { ok: false, reason: "unavailable" };
			const hostCommand = pi.getCommands().some(cmd => cmd.source === "extension" && cmd.name === "herdr-subagents");
			appendFileSync(log, JSON.stringify({ action, answer, hostCommand, bridge: process.env.PI_SUBAGENTS_HERDR_RUN_ID }) + "\n");
		},
	});
}
