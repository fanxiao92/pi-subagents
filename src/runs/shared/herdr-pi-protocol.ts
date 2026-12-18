import * as path from "node:path";
import type { HerdrTab } from "../../shared/types.ts";

export const HERDR_PI_PROTOCOL = 1;
export const HERDR_PI_MAX_FRAME_BYTES = 1024 * 1024;
export const HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES = 256 * 1024;
export const HERDR_PI_MODE_ENV = "PI_SUBAGENTS_HERDR_BRIDGE";
export const HERDR_PI_RUN_ENV = "PI_SUBAGENTS_HERDR_RUN_ID";
export const HERDR_PI_RUNTIME_DIR_ENV = "PI_SUBAGENTS_HERDR_RUNTIME_DIR";
const SAFE_ID = /^[A-Za-z0-9_-]{8,96}$/u;

/** Rebuild public ownership signals from Herdr handles; never spread a journal or restored status. */
export function publicHerdrTab(record: HerdrTab | undefined): HerdrTab | undefined {
	if (record?.state === "launching") return { state: "launching" };
	if (record?.state !== "attached") return undefined;
	const { workspaceId, tabId, paneId, terminalId } = record;
	if (typeof workspaceId !== "string" || !/^w\d{1,20}$/u.test(workspaceId)
		|| typeof tabId !== "string" || !tabId.startsWith(`${workspaceId}:`) || !/^w\d+:t\d{1,20}$/u.test(tabId)
		|| typeof paneId !== "string" || !paneId.startsWith(`${workspaceId}:`) || !/^w\d+:p\d{1,20}$/u.test(paneId)
		|| typeof terminalId !== "string" || !/^term_[a-f0-9]{1,32}$/u.test(terminalId)) return undefined;
	return { state: "attached", workspaceId, tabId, paneId, terminalId };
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

export interface HerdrPiFrame {
	protocol: number;
	runId: string;
	type: string;
	requestId?: string;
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
