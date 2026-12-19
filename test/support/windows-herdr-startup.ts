import * as fs from "node:fs";
import * as path from "node:path";
import { herdrPiRuntimeRoot } from "../../src/runs/shared/herdr-pi-protocol.ts";

// Only for the private parallel-integration fixture. Don't change the live bridge,
// inspect pipe/owner contents, wrap the Pi process, or extend a launch deadline.
export function startupProbe(root: string, cli: string, agent: string) {
	const trace = path.join(root, "startup.jsonl"), preload = path.join(root, "startup.cjs");
	fs.writeFileSync(preload, `const fs = require('node:fs'), path = require('node:path');
const env = process.env, run = env.PI_SUBAGENTS_HERDR_RUN_ID;
const dir = /^[a-zA-Z0-9_-]{1,128}$/.test(run || '') && path.join(${JSON.stringify(herdrPiRuntimeRoot(agent))}, run);
const runtime = !!dir && dir === env.PI_SUBAGENTS_HERDR_RUNTIME_DIR;
const pane = /^[a-zA-Z0-9:._-]{1,64}$/.test(env.HERDR_PANE_ID || '') ? env.HERDR_PANE_ID : null;
const record = (stage, code) => {
  try {
    fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ at: Date.now(), pid: process.pid, stage, code, pane,
      cli: process.argv[1] === ${JSON.stringify(cli)}, bridge: env.PI_SUBAGENTS_HERDR_BRIDGE === '1', runtime,
      manifest: runtime && fs.existsSync(path.join(dir, 'manifest.json')) }) + '\\n');
  } catch { /* Diagnostic failure must not alter startup. */ }
};
record('node');
process.once('uncaughtExceptionMonitor', () => record('uncaught'));
process.once('exit', code => record('exit', code));
`, { flag: "wx" });
	let previous = "";
	function sample(agents: { pane_id: string; interactive_ready?: boolean; launch_pending?: boolean; agent_session?: unknown }[], parent: string) {
		const children = agents.filter(a => a.pane_id !== parent).map(a => ({ pane: a.pane_id, ready: a.interactive_ready === true,
			pending: a.launch_pending === true, session: !!a.agent_session }));
		const key = JSON.stringify(children);
		if (key === previous) return;
		previous = key;
		fs.appendFileSync(trace, `${JSON.stringify({ at: Date.now(), stage: "snapshot", children })}\n`);
	}
	return { preload, trace, sample };
}
