import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { HerdrRequestReceipt, HerdrTab } from "../../shared/types.ts";

export const HERDR_PI_PROTOCOL = 1;
export const HERDR_PI_MAX_FRAME_BYTES = 1024 * 1024;
export const HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES = 256 * 1024;
export const HERDR_PI_MODE_ENV = "PI_SUBAGENTS_HERDR_BRIDGE";
export const HERDR_PI_RUN_ENV = "PI_SUBAGENTS_HERDR_RUN_ID";
export const HERDR_PI_RUNTIME_DIR_ENV = "PI_SUBAGENTS_HERDR_RUNTIME_DIR";
const SAFE_ID = /^[A-Za-z0-9_-]{8,96}$/u;

// Herdr v0.9.5 src/workspace.rs: bijective base 32, with 0 as digit 32.
// Public workspace, tab and pane numbers must fit a 64-bit Windows usize.
const HERDR_PUBLIC_DIGITS = "123456789ABCDEFGHJKMNPQRSTVWXYZ0";
function validHerdrHandle(value: unknown, prefix: string): boolean {
	if (typeof value !== "string" || !value.startsWith(prefix) || value.length <= prefix.length || value.length > prefix.length + 13) return false;
	let number = 0n;
	for (const character of value.slice(prefix.length)) {
		const digit = HERDR_PUBLIC_DIGITS.indexOf(character) + 1;
		if (!digit) return false;
		number = number * 32n + BigInt(digit);
	}
	return number <= 0xffff_ffff_ffff_ffffn;
}

/** Rebuild public ownership signals from Herdr handles; never spread a journal or restored status. */
export function publicHerdrTab(record: HerdrTab | undefined): HerdrTab | undefined {
	if (record?.state === "launching") return { state: "launching" };
	if (record?.state !== "attached") return undefined;
	const { workspaceId, tabId, paneId, terminalId } = record;
	if (!validHerdrHandle(workspaceId, "w") || !validHerdrHandle(tabId, `${workspaceId}:t`) || !validHerdrHandle(paneId, `${workspaceId}:p`)
		|| typeof terminalId !== "string" || !/^term_[a-f0-9]{1,32}$/u.test(terminalId)) return undefined;
	return { state: "attached", workspaceId, tabId, paneId, terminalId };
}

/** Only a retained Windows Pi allocates these request ids, never an automatic attempt. */
export function isHerdrManualRequestId(value: unknown): boolean {
	return typeof value === "string" && /^manual_[a-f0-9]{24}$/u.test(value);
}

export function validateHerdrPiRunId(value: unknown): string {
	if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error("Herdr Pi bridge run identity is invalid.");
	return value;
}

export function herdrPiRuntimeRoot(agentDir: string): string {
	return path.join(agentDir, "pi-subagents", "herdr-runs");
}

export function herdrPiRunDir(agentDir: string, runId: string): string {
	return path.join(herdrPiRuntimeRoot(agentDir), validateHerdrPiRunId(runId));
}

// The retained Pi and the waiting runner require the same positive evidence. The runner
// additionally compares the frame with its own last observed message for this request.
export function windowsSettlement(frame: Pick<HerdrPiFrame, "idle" | "pending" | "aborted" | "finalAssistant">, last: AgentMessage | undefined, stopRequested = false): Pick<HerdrRequestReceipt, "state" | "reason"> | undefined {
	if (frame.aborted === true) return { state: "aborted", reason: "Pi aborted the turn" };
	// A clean intermediate stop is not final. Preserve negative evidence through queued work.
	const draining = (frame.idle !== true || frame.pending !== false) && frame.aborted === false;
	if (last?.role !== "assistant" || !isDeepStrictEqual(frame.finalAssistant, last)) {
		return draining ? undefined : { state: "unknown", reason: "missing or mismatched final message" };
	}
	if (last.stopReason === "aborted") return { state: "aborted", reason: "assistant aborted" };
	if (last.stopReason === "length") return { state: "failed", reason: "truncated response" };
	if (last.stopReason === "error" || last.errorMessage) return { state: "failed", reason: "provider error" };
	if (draining) return;
	if (stopRequested) return { state: "unknown", reason: "stop requested but not confirmed" };
	if (frame.aborted !== false || last.stopReason !== "stop" || !Array.isArray(last.content) || last.content.some(part => part.type === "toolCall")) {
		return { state: "unknown", reason: "no confirmed terminal stop" };
	}
	return last.content.some(part => part.type === "text" && part.text.trim()) ? { state: "settled" } : { state: "failed", reason: "empty response" };
}

// A provider's generic abort cannot replace a refused decision, and a forced drain
// cannot promote a clean message to success while the native receipt is still open.
export function windowsReceiptError(receipt: HerdrRequestReceipt | undefined, promptError: string | undefined): string | undefined {
	if (!receipt || receipt.state === "settled") return undefined;
	return promptError ?? `Windows Pi request ${receipt.requestId}: result unknown. Check the existing Tab and private run record; do not redispatch.`;
}

export interface HerdrPiFrame {
	protocol: number;
	runId: string;
	type: string;
	requestId?: string;
	finalAssistant?: unknown;
	idle?: unknown;
	pending?: unknown;
	aborted?: unknown;
	[key: string]: unknown;
}

export function encodeHerdrPiFrame(frame: HerdrPiFrame): Buffer {
	const data = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
	if (data.byteLength > HERDR_PI_MAX_FRAME_BYTES) throw new Error(`Herdr Pi frame exceeds ${HERDR_PI_MAX_FRAME_BYTES} bytes.`);
	return data;
}

export class HerdrPiFrameDecoder {
	#buffer = Buffer.alloc(0);
	push(chunk: Buffer): HerdrPiFrame[] {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		const frames: HerdrPiFrame[] = [];
		for (;;) {
			const newline = this.#buffer.indexOf(10);
			if ((newline < 0 ? this.#buffer.byteLength : newline) >= HERDR_PI_MAX_FRAME_BYTES) throw new Error(`Herdr Pi frame exceeds ${HERDR_PI_MAX_FRAME_BYTES} bytes.`);
			if (newline < 0) break;
			const line = this.#buffer.subarray(0, newline);
			this.#buffer = this.#buffer.subarray(newline + 1);
			let value: unknown;
			try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as unknown; } catch { throw new Error("Herdr Pi bridge emitted malformed JSON or UTF-8."); }
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Herdr Pi bridge frame must be an object.");
			const frame = value as HerdrPiFrame;
			if (frame.protocol !== HERDR_PI_PROTOCOL || typeof frame.type !== "string") throw new Error("Herdr Pi bridge protocol mismatch.");
			validateHerdrPiRunId(frame.runId);
			frames.push(frame);
		}
		return frames;
	}
	end(): void { if (this.#buffer.byteLength) throw new Error("Herdr Pi bridge ended with a partial frame."); }
}
