import { acquireTaskWorktree } from "../../src/runs/shared/worktree.ts";

// Exit without acknowledging writer settlement, as on an interrupted launch.
const { cwd, handoffPath } = await acquireTaskWorktree(JSON.parse(process.argv[2]!));
process.stdout.write(JSON.stringify({ cwd, handoffPath }));
