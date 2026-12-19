// A distinct completion owner that stays alive through publication but never reads its results.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { currentRecordedPid } from "../../src/runs/background/boot-id.ts";
import { DIRS } from "../../src/shared/types.ts";
import { resolveWindowsHerdrPlacement } from "../../src/runs/shared/herdr-machine.ts";

// The test supplies a snapshot pipe, not an installed Herdr server.
Object.assign(childProcess, { execFile(file: string, _args: string[], options: { env: NodeJS.ProcessEnv }, done: (err: null) => void) {
	assert.equal(path.basename(file), "powershell.exe");
	assert.equal(JSON.parse(options.env.PI_HERDR_CHECK!).control, true);
	done(null);
} });
syncBuiltinESMExports();
const machine = await resolveWindowsHerdrPlacement({ cwd: process.cwd(), sessionId: process.argv[2]!, sessionFile: process.argv[3]! });
process.once("message", () => process.disconnect!());
process.send!({ machine, ownerProcess: currentRecordedPid(), asyncDirRoot: DIRS.async });
