import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readParallelHandoffManifest } from "../../src/runs/shared/parallel-handoff.ts";
import * as worktrees from "../../src/runs/shared/worktree.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function fixture(t: TestContext) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "task git-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const repo = path.join(root, "项目 repo");
	const cwd = path.join(repo, "app");
	fs.mkdirSync(cwd, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "Task Worktree Tests");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "core.autocrlf", "false");
	fs.writeFileSync(path.join(cwd, "file.txt"), "base");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const request = {
		cwd, baseDir: path.join(root, "worktrees"), baseRef: "refs/heads/main", baseCommit: git(repo, "rev-parse", "HEAD"),
		spec: "spec-1", task: "api", parentSessionId: "parent-1", runId: "run-1",
	};
	return { root, repo, request };
}

function snapshot(repo: string) {
	return {
		worktrees: git(repo, "worktree", "list", "--porcelain", "-z"),
		refs: git(repo, "show-ref"),
		head: git(repo, "rev-parse", "HEAD"),
		status: git(repo, "status", "--porcelain", "--untracked-files=all"),
	};
}

it("reuses the clean checkout only after its writer returns it, never issuing two write grants", async (t) => {
	const { repo, request } = fixture(t);
	const first = await worktrees.acquireTaskWorktree(request);
	const before = snapshot(repo);
	first.endWrite();
	const attempts = await Promise.allSettled([worktrees.acquireTaskWorktree(request), worktrees.acquireTaskWorktree(request)]);
	const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
	assert.equal(winners.length, 1);
	const second = winners[0]!.value;
	assert.equal(second.reused, true);
	assert.equal(second.cwd, first.cwd);
	assert.equal(second.branch, first.branch);
	assert.equal(second.handoffPath, first.handoffPath);
	first.endWrite(); // A late duplicate acknowledgement must not give up the next writer's grant.
	await assert.rejects(worktrees.acquireTaskWorktree(request), /writer|occupied/i);
	assert.deepEqual(snapshot(repo), before);
});

it("preserves untracked, staged and unstaged work even when Git hides untracked files by default", async (t) => {
	const { repo, request } = fixture(t);
	git(repo, "config", "status.showUntrackedFiles", "no");
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	const file = path.join(tree.cwd, "notes.txt");
	for (const state of ["untracked", "staged", "unstaged"]) {
		fs.writeFileSync(file, state);
		if (state === "staged") git(tree.cwd, "add", "notes.txt");
		const before = snapshot(tree.cwd);
		await assert.rejects(worktrees.acquireTaskWorktree(request), /dirty|uncommitted|untracked/i);
		assert.deepEqual(snapshot(tree.cwd), before);
		assert.equal(fs.readFileSync(file, "utf8"), state);
		assert.equal(git(repo, "status", "--porcelain", "--untracked-files=all"), "");
	}
});

it("keeps a clean worktree with a unique commit instead of resetting it to the base", async (t) => {
	const { repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	fs.writeFileSync(path.join(tree.cwd, "file.txt"), "not integrated");
	git(tree.cwd, "commit", "-qam", "unique change");
	tree.endWrite();
	const before = snapshot(repo);
	const tip = git(tree.cwd, "rev-parse", "HEAD");
	assert.notEqual(tip, request.baseCommit);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /commit|head/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(git(repo, "rev-parse", tree.branch), tip);
	assert.equal(fs.readFileSync(path.join(tree.cwd, "file.txt"), "utf8"), "not integrated");
});

it("refuses a switched branch and leaves the original branch in its external checkout at the same commit", async (t) => {
	const { root, repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	git(tree.cwd, "switch", "-qc", "replacement");
	const external = path.join(root, "external");
	git(repo, "worktree", "add", "-q", external, tree.branch);
	fs.writeFileSync(path.join(external, "mine.txt"), "keep");
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /branch|external/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(git(tree.cwd, "branch", "--show-current"), "replacement");
	assert.equal(git(external, "branch", "--show-current"), tree.branch);
	assert.equal(fs.readFileSync(path.join(external, "mine.txt"), "utf8"), "keep");
});

it("leaves a Git-locked checkout occupied even after the grant was returned", async (t) => {
	const { repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	git(repo, "worktree", "lock", "--reason", "occupied", tree.worktreePath);
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /locked/i);
	assert.deepEqual(snapshot(repo), before);
});

it("requires a known parent and run and refuses to transfer a clean checkout to either impostor", async (t) => {
	const { repo, request } = fixture(t);
	const empty = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, parentSessionId: " " }), /owner|parent/i);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, runId: "" }), /owner|run/i);
	assert.deepEqual(snapshot(repo), empty);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, parentSessionId: "other" }), /ownership/i);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, runId: "other" }), /ownership/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal((await worktrees.acquireTaskWorktree(request)).cwd, tree.cwd);
});

it("does not adopt an external checkout substituted at the same path, branch and commit", async (t) => {
	const { root, repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	const moved = path.join(root, "moved");
	git(repo, "worktree", "move", tree.worktreePath, moved);
	git(moved, "switch", "-qc", "saved");
	git(repo, "worktree", "add", "-q", tree.worktreePath, tree.branch);
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /ownership|replaced/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(git(tree.cwd, "branch", "--show-current"), tree.branch);
	assert.equal(git(moved, "branch", "--show-current"), "saved");
});

it("rejects a dedicated root inside a foreign checkout, including redirected project directories", async (t) => {
	const { root, repo, request } = fixture(t);
	const foreign = path.join(root, "other repo");
	git(root, "init", "-q", foreign);
	fs.writeFileSync(path.join(foreign, "mine.txt"), "untouched");
	fs.mkdirSync(request.baseDir);
	fs.symlinkSync(foreign, path.join(request.baseDir, path.basename(repo)), process.platform === "win32" ? "junction" : "dir");
	const before = snapshot(repo);
	for (const baseDir of [request.baseDir, path.join(foreign, "nested"), path.join(repo, "nested")]) {
		await assert.rejects(worktrees.acquireTaskWorktree({ ...request, baseDir }), /checkout|redirect|outside/i);
	}
	assert.deepEqual(snapshot(repo), before);
	assert.deepEqual(fs.readdirSync(foreign).sort(), [".git", "mine.txt"]);
	assert.equal(fs.readFileSync(path.join(foreign, "mine.txt"), "utf8"), "untouched");
});

it("refuses a source subdirectory missing from the pinned base before allocating, without falling back to the parent", async (t) => {
	const { repo, request } = fixture(t);
	const cwd = path.join(repo, "uncommitted-empty-directory");
	fs.mkdirSync(cwd);
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, cwd }), /cwd.*base/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.existsSync(request.baseDir), false);
});

it("refuses a nested Git repository shadowing the executor cwd at the same HEAD", async (t) => {
	const { repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	git(tree.cwd, "init", "-q", "-b", "nested");
	git(tree.cwd, "fetch", "-q", repo, "main:refs/heads/base");
	git(tree.cwd, "symbolic-ref", "HEAD", "refs/heads/base");
	assert.equal(git(tree.cwd, "rev-parse", "HEAD"), request.baseCommit);
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /repository|checkout/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(git(tree.cwd, "branch", "--show-current"), "base");
});

it("grants only one writer across processes and treats neither process exit nor lost ownership evidence as permission", async (t) => {
	const { repo, request } = fixture(t);
	const writer = fileURLToPath(new URL("../support/task-worktree-writer.ts", import.meta.url));
	const start = () => promisify(execFile)(process.execPath, ["--experimental-strip-types", writer, JSON.stringify(request)]);
	const attempts = await Promise.allSettled([start(), start()]);
	const winners = attempts.filter((result) => result.status === "fulfilled");
	assert.equal(winners.length, 1);
	const loser = attempts.find((result) => result.status === "rejected")!;
	assert.match(loser.reason.stderr, /writer|maintenance is busy/i);
	const { cwd, handoffPath } = JSON.parse(winners[0]!.value.stdout);
	assert.equal(git(cwd, "rev-parse", "HEAD"), request.baseCommit);
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /writer/i);
	fs.renameSync(handoffPath, `${handoffPath}.saved`);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /ownership/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.existsSync(handoffPath), false);
	assert.equal(fs.readFileSync(path.join(cwd, "file.txt"), "utf8"), "base");
});

it("does not admit a checkout while another Git writer holds its index", async (t) => {
	const { repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	tree.endWrite();
	const lock = path.join(git(tree.cwd, "rev-parse", "--absolute-git-dir"), "index.lock");
	fs.writeFileSync(lock, "other writer", { flag: "wx" });
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /lock|in progress/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.readFileSync(lock, "utf8"), "other writer");
});

it("never follows redirected ownership evidence to acknowledge or renew a write grant", async (t) => {
	const { root, repo, request } = fixture(t);
	const tree = await worktrees.acquireTaskWorktree(request);
	const original = path.dirname(tree.handoffPath);
	const moved = path.join(root, "external evidence");
	fs.renameSync(original, moved);
	fs.symlinkSync(moved, original, process.platform === "win32" ? "junction" : "dir");
	const before = snapshot(repo);
	const evidence = fs.readFileSync(tree.handoffPath);
	assert.throws(tree.endWrite, /redirect|ownership/i);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /redirect|ownership/i);
	assert.deepEqual(fs.readFileSync(tree.handoffPath), evidence);
	assert.deepEqual(snapshot(repo), before);
});

it("checks the source checkout for hidden untracked work before allocation", async (t) => {
	const { repo, request } = fixture(t);
	git(repo, "config", "status.showUntrackedFiles", "no");
	fs.writeFileSync(path.join(repo, "mine.txt"), "local");
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /clean|dirty/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.readFileSync(path.join(repo, "mine.txt"), "utf8"), "local");
	assert.equal(fs.existsSync(request.baseDir), false);
});

it("rejects traversal and Windows device keys before touching branches or the dedicated root", async (t) => {
	const { repo, request } = fixture(t);
	const before = snapshot(repo);
	for (const task of ["../outside", "NUL", "COM1"]) {
		await assert.rejects(worktrees.acquireTaskWorktree({ ...request, task }), /spec or task key/i);
	}
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.existsSync(request.baseDir), false);
});

it("preserves an existing branch blocking the requested namespace and still admits independent work", async (t) => {
	const { repo, request } = fixture(t);
	git(repo, "branch", "reserved");
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree({ ...request, branchPrefix: "reserved/" }), /branch.*conflict|branch.*exists/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.existsSync(request.baseDir), false);
	const other = await worktrees.acquireTaskWorktree({ ...request, task: "other" });
	assert.equal(git(other.cwd, "rev-parse", "HEAD"), request.baseCommit);
});

it("rejects a moved base ref before creating a branch or checkout", async (t) => {
	const { repo, request } = fixture(t);
	git(repo, "commit", "-qm", "base moved", "--allow-empty");
	const before = snapshot(repo);
	await assert.rejects(worktrees.acquireTaskWorktree(request), /base commit mismatch/i);
	assert.deepEqual(snapshot(repo), before);
	assert.equal(fs.existsSync(request.baseDir), false);
});

it("allocates two independent task checkouts from one verified base and hands off their actual subdirectories", async (t) => {
	const { repo, request } = fixture(t);
	const tasks = [request, { ...request, task: "ui", runId: "run-2" }];
	const [api, ui] = await Promise.all(tasks.map((input) => worktrees.acquireTaskWorktree(input)));
	assert.notEqual(api.branch, ui.branch);
	assert.notEqual(api.worktreePath, ui.worktreePath);
	for (const [index, result] of [api, ui].entries()) {
		const input = tasks[index]!;
		assert.equal(result.repoRoot, repo);
		assert.equal(result.baseCommit, request.baseCommit);
		assert.equal(result.parentSessionId, request.parentSessionId);
		assert.equal(result.runId, input.runId);
		assert.equal(result.worktreePath, path.join(request.baseDir, path.basename(repo), request.spec, input.task));
		assert.equal(result.cwd, path.join(result.worktreePath, "app"));
		assert.equal(git(result.cwd, "branch", "--show-current"), result.branch);
		assert.equal(git(result.cwd, "rev-parse", "HEAD"), request.baseCommit);
		assert.equal(readParallelHandoffManifest(result.handoffPath)?.runId, input.runId);
		assert.equal(fs.readFileSync(path.join(result.cwd, "file.txt"), "utf8"), "base");
		fs.writeFileSync(path.join(result.cwd, "file.txt"), input.task);
		git(result.cwd, "commit", "-qam", input.task);
	}
	assert.equal(git(repo, "show", `${api.branch}:app/file.txt`), "api");
	assert.equal(git(repo, "show", `${ui.branch}:app/file.txt`), "ui");
	assert.equal(git(repo, "rev-parse", "HEAD"), request.baseCommit);
	assert.equal(git(repo, "status", "--porcelain"), "");
	assert.equal(fs.readFileSync(path.join(request.cwd, "file.txt"), "utf8"), "base");
});
