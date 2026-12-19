import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { rareFronts } from "../../src/extension/rare-tools.ts";
import { claimTabNotice } from "../../src/runs/background/result-delivery-ownership.ts";
import { acquireTaskWorktree } from "../../src/runs/shared/worktree.ts";
import { makeMinimalCtx } from "../support/helpers.ts";
import { isolatedHost } from "../support/task-writer.ts";
import { installSingleExecutionHooks, makeExecutor } from "../support/single-execution-fixture.ts";

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

// Even a regression during the red phase must not remove an occupied or unproven tree.
function guardRemovals(t: TestContext, repo: string, directory: string) {
	let allowed: string | undefined;
	const spawn = childProcess.spawnSync;
	const guard = t.mock.method(childProcess, "spawnSync", (cmd: string, args: string[], opts: object) => {
		if (cmd === "git" && args.includes("worktree") && args.includes("remove")) {
			if (!allowed || args[0] !== "-C" || args[1] !== repo) throw new Error("Unexpected Git removal");
			assert.deepEqual(args.slice(args.indexOf("worktree")), ["worktree", "remove", "--", allowed]);
			allowed = undefined;
		}
		return spawn(cmd, args, opts);
	});
	syncBuiltinESMExports();
	t.after(() => { guard.mock.restore(); syncBuiltinESMExports(); });
	return (task: string) => { allowed = path.join(directory, task); };
}

async function fixture(t: TestContext) {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "task-integration-")));
	t.diagnostic(`isolated Git fixture: ${root}`);
	Object.assign(process.env, {
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
		GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	});
	for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_COUNT"]) delete process.env[key];
	const repo = path.join(root, "source 父"), baseDir = path.join(root, "worktrees");
	fs.mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "commit", "-qm", "base", "--allow-empty");
	const baseCommit = git(repo, "rev-parse", "HEAD"), ctx = makeMinimalCtx(repo);
	const spec = "s1", integrationBranch = "integrate/test";
	const integration = path.join(baseDir, path.basename(repo), spec, ".integration");
	const executor = makeExecutor([], { worktreeBaseDir: baseDir, authorityPolicy: { discardWorktree: "auto" } });
	const tool = rareFronts(undefined).find(front => front.name === "subagent_worktree")!;
	async function manage(op: string, fields: object, caller = executor, context = ctx) {
		const params = tool.call({ op, ...fields });
		assert.equal(params.action, `worktree.${op}`);
		const result = await caller.executePublic(randomUUID(), params, new AbortController().signal, undefined, context);
		return { error: !!result.isError, text: result.content[0]?.text ?? "" };
	}
	const call = (op: string, checkout: object, caller = executor, context = ctx) => manage(op, { checkout }, caller, context);
	async function writer(task: string, file = task, base: { baseRef?: string; baseCommit: string } = { baseCommit }) {
		const runId = randomUUID();
		const grant = await acquireTaskWorktree({ spec, task, runId, parentSessionId: ctx.sessionManager.getSessionId(), baseDir, cwd: repo, ...base });
		fs.writeFileSync(path.join(grant.cwd, file), `${task} work`);
		git(grant.cwd, "add", file);
		const writer = spawnSync("git", ["commit", "-qm", task], { cwd: grant.cwd, encoding: "utf8", windowsHide: true });
		assert.equal(writer.status, 0, writer.stderr);
		assert.ok(writer.pid > 0);
		const commit = git(grant.cwd, "rev-parse", "HEAD");
		const checkout = { spec, task, runId, baseCommit: grant.baseCommit, commit, integrationBranch, expectedHead: grant.baseCommit, authorized: true };
		return { ...grant, writerPid: writer.pid, checkout, merge: { ...checkout, policy: "no-ff", createIntegration: true } };
	}
	const allowRemoval = guardRemovals(t, repo, path.dirname(integration));
	return { root, repo, baseDir, baseCommit, ctx, integration, integrationBranch, writer, call, manage, allowRemoval };
}

async function dependentFixture(t: TestContext) {
	const f = await fixture(t);
	const first = await f.writer("api");
	const merged = await f.call("integrate", first.merge);
	assert.equal(merged.error, false, merged.text);
	const baseRef = `refs/heads/${f.integrationBranch}`, tip = git(f.repo, "rev-parse", baseRef);
	const next = await f.writer("next", "next", { baseRef, baseCommit: tip });
	assert.equal(git(next.cwd, "show", "-s", "--format=%P"), tip);
	return { ...f, first, baseRef, tip, next, request: { ...next.merge, createIntegration: false } };
}

describe("native task worktree management", () => {
	installSingleExecutionHooks();
	it("refuses base drift, wrong parents, unapproved commits, an occupied repository and an active Git operation before allocation", async t => {
		const { repo, baseDir, ctx, integration, writer, call } = await fixture(t);
		const { merge, cwd } = await writer("api");
		const before = git(repo, "worktree", "list", "--porcelain");
		const child = makeExecutor([], { worktreeBaseDir: baseDir }, false, undefined, false);
		assert.match((await call("integrate", merge, child)).text, /original parent/u);
		assert.match((await call("integrate", merge, undefined, { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "other" } })).text, /ownership/u);
		assert.match((await call("integrate", { ...merge, authorized: false })).text, /authorization/u);
		assert.match((await call("integrate", { ...merge, commit: merge.baseCommit })).text, /HEAD/u);
		const { withRepositoryWorktreeLock } = await import("../../src/runs/shared/worktree-lock.ts");
		await withRepositoryWorktreeLock(repo, async () => assert.match((await call("integrate", merge)).text, /busy/u));
		assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
		const lock = path.join(git(cwd, "rev-parse", "--absolute-git-dir"), "index.lock");
		fs.writeFileSync(lock, "occupied", { flag: "wx" });
		assert.match((await call("integrate", merge)).text, /Git lock/u);
		assert.equal(fs.readFileSync(lock, "utf8"), "occupied");
		const other = await writer("ui");
		git(repo, "commit", "-qm", "source advanced", "--allow-empty");
		assert.match((await call("integrate", other.merge)).text, /base ref/u);
		assert.equal(fs.existsSync(integration), false);
	});

	it("keeps unmerged, unapproved, parent, external and unique work even if a logical grant was returned", async t => {
		const { repo, root, baseDir, writer, call } = await fixture(t);
		const a = await writer("api"), b = await writer("ui");
		const external = path.join(root, "external");
		git(repo, "worktree", "add", "-q", "-b", "user", external);
		const merged = await call("integrate", a.merge);
		assert.equal(merged.error, false, merged.text);
		const expectedHead = git(repo, "rev-parse", a.merge.integrationBranch);
		const release = { ...a.checkout, expectedHead, requestId: "reviewed-turn" };
		const before = git(repo, "worktree", "list", "--porcelain");
		const forbid = makeExecutor([], { worktreeBaseDir: baseDir, authorityPolicy: { discardWorktree: "forbid" } });
		assert.match((await call("release", release, forbid)).text, /forbid/iu);
		assert.match((await call("release", release, makeExecutor([], { worktreeBaseDir: baseDir }))).text, /confirmation/iu);
		assert.match((await call("release", { ...release, authorized: false })).text, /authorization/u);
		for (const directory of [repo, external]) {
			assert.match((await call("release", { ...release, path: directory })).text, /path|unknown/iu);
			assert.ok(fs.existsSync(path.join(directory, ".git")));
		}
		assert.match((await call("release", { ...release, ...b.checkout, expectedHead })).text, /not merged/iu);
		assert.match((await call("release", { ...release, expectedHead: a.baseCommit })).text, /base changed/iu);
		a.endWrite();
		assert.match((await call("release", release)).text, /writer|evidence/iu);
		assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
		git(a.cwd, "commit", "-qm", "new unique work", "--allow-empty");
		const unique = git(a.cwd, "rev-parse", "HEAD");
		assert.match((await call("release", release)).text, /unique commits/iu);
		assert.equal(git(repo, "rev-parse", a.branch), unique);
		assert.equal(git(b.cwd, "rev-parse", "HEAD"), b.checkout.commit);
		assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length, 5);
	});

	for (const state of ["untracked", "staged", "unstaged", "ignored", "locked", "skip-worktree", "missing evidence"]) {
		it(`retains ${state} task work and reports the blocker`, async t => {
			const { repo, writer, call } = await fixture(t);
			const item = await writer("api");
			const result = await call("integrate", item.merge);
			assert.equal(result.error, false, result.text);
			const expectedHead = git(repo, "rev-parse", item.merge.integrationBranch);
			const request = { ...item.checkout, expectedHead, requestId: "reviewed-turn" };
			const file = state === "ignored" || state === "untracked" ? "notes" : "api";
			if (state === "locked") git(repo, "worktree", "lock", "--reason", "occupied", item.cwd);
			else if (state !== "missing evidence") {
				if (state === "ignored") fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "\nnotes\n");
				if (state === "skip-worktree") git(item.cwd, "update-index", "--skip-worktree", file);
				fs.writeFileSync(path.join(item.cwd, file), "late work");
				if (state === "staged") git(item.cwd, "add", file);
			}
			const inventory = git(repo, "worktree", "list", "--porcelain"), index = git(item.cwd, "ls-files", "--stage");
			const refused = await call("release", request);
			assert.equal(refused.error, true);
			assert.ok(refused.text.toLowerCase().includes(state), refused.text);
			assert.equal(git(repo, "worktree", "list", "--porcelain"), inventory);
			assert.equal(git(item.cwd, "ls-files", "--stage"), index);
			assert.equal(git(repo, "rev-parse", item.branch), item.checkout.commit);
			assert.equal(fs.readFileSync(path.join(item.cwd, file), "utf8"), ["locked", "missing evidence"].includes(state) ? "api work" : "late work");
		});
	}

	it("does not let ordinary plan, discard or a caller-selected cwd authorize a task operation", async t => {
		const { repo, writer, manage, integration } = await fixture(t);
		const item = await writer("api"), handoffPath = item.handoffPath;
		const before = git(repo, "worktree", "list", "--porcelain"), handoff = fs.readFileSync(handoffPath, "utf8");
		const plan = await manage("cleanup", { mode: "plan", repo, handoffPath });
		assert.equal(plan.error, false, plan.text);
		assert.match(plan.text, /Will remove\s+- none/u);
		assert.match((await manage("discard", { handoffPath })).text, /separate verified release/iu);
		for (const target of [{ cwd: item.cwd }, { repo }, { handoffPath }, { mode: "plan" }]) {
			const blocked = await manage("integrate", { checkout: item.merge, ...target });
			assert.equal(blocked.error, true, blocked.text);
			assert.match(blocked.text, /target|checkout/iu);
		}
		assert.equal(fs.existsSync(integration), false);
		assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
		assert.equal(fs.readFileSync(handoffPath, "utf8"), handoff);
	});

	it("blocks a live writer or runner independently of an absent Tab", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, writer, integration, baseCommit, call } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const api = await writer("api"), ui = await writer("ui");
		const live = await settle(api, process.pid), runner = await settle(ui, ui.writerPid, process.pid);
		let expectedHead = baseCommit;
		for (const item of [api, ui]) {
			const merged = await call("integrate", { ...item.merge, createIntegration: item === api, expectedHead });
			assert.equal(merged.error, false, merged.text);
			expectedHead = git(integration, "rev-parse", "HEAD");
		}
		const before = git(repo, "worktree", "list", "--porcelain");
		for (const [item, delivery] of [[api, live], [ui, runner]] as const) {
			const result = await call("release", { ...item.checkout, expectedHead, requestId: delivery.requestId });
			assert.match(result.text, /writer active/iu);
			assert.doesNotMatch(result.text, /window active/iu);
			assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
		}
	});

	it("delivers the original foreground receipt independently of release proof, but rejects a changed private launcher", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, writer, call } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const item = await writer("api"), { receipt, launch, file, save } = await settle(item);
		const merged = await call("integrate", item.merge);
		assert.equal(merged.error, false, merged.text);
		const state = { currentSessionId: item.parentSessionId, completionOwnerId: launch.launcherId };
		const claim = () => claimTabNotice(root, state, { runId: item.runId, status: "completed", source: "foreground",
			nativeMachine: { provider: "herdr", machineId: "local", receipt } }, item.parentSessionId);
		const checkout = { ...item.checkout, expectedHead: git(integration, "rev-parse", "HEAD"), requestId: receipt.requestId };
		const inventory = git(repo, "worktree", "list", "--porcelain"), handoff = fs.readFileSync(item.handoffPath, "utf8");
		const proof = file("task-recovery.json");
		fs.renameSync(proof, `${proof}.retained`);
		const notice = claim();
		assert.ok(notice, "a missing release proof must not invalidate the delivery receipt");
		notice.release();
		assert.match((await call("release", checkout)).text, /missing evidence/iu);
		fs.renameSync(`${proof}.retained`, proof);
		const original = claim();
		assert.ok(original, "private proof and original receipt must coexist");
		original.release();
		save("launch.json", { ...launch, launcherId: randomUUID() });
		assert.equal(claim(), undefined, "another live launcher cannot claim this notice");
		const refused = await call("release", checkout);
		assert.equal(refused.error, true, refused.text);
		assert.match(refused.text, /evidence|launcher/iu);
		assert.deepEqual(JSON.parse(fs.readFileSync(file("receipt.json"), "utf8")), receipt);
		assert.equal(fs.readFileSync(item.handoffPath, "utf8"), handoff);
		assert.equal(git(repo, "worktree", "list", "--porcelain"), inventory);
	});

	it("preserves the checkout after receipt or transcript drift, manual control, handback and missing private evidence", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, writer, call } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const item = await writer("api"), other = await writer("ui");
		const first = await settle(item), second = await settle(other);
		const merged = await call("integrate", item.merge);
		assert.equal(merged.error, false, merged.text);
		const request = { ...item.checkout, expectedHead: git(integration, "rev-parse", "HEAD"), requestId: first.requestId };
		const before = git(repo, "worktree", "list", "--porcelain");
		const refusal = async (reason: RegExp, changes = {}) => {
			const result = await call("release", { ...request, ...changes });
			assert.ok(result.error, result.text);
			assert.match(result.text, reason);
			assert.doesNotMatch(result.text, /private-agent|private output|task-recovery\.json|session\.jsonl/iu);
			assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
			assert.equal(fs.readFileSync(path.join(item.cwd, item.task), "utf8"), "api work");
		};
		const proof = "task-recovery.json", saved = `${proof}.retained`;
		const original = fs.readFileSync(first.file(proof), "utf8");
		first.save(proof, JSON.parse(fs.readFileSync(second.file(proof), "utf8")));
		await refusal(/evidence/u);
		fs.writeFileSync(first.file(proof), original);
		fs.appendFileSync(first.sessionFile, "new input\n");
		await refusal(/transcript/u);
		fs.writeFileSync(first.sessionFile, first.transcript);
		first.save("receipt.json", { ...first.receipt, extra: true });
		await refusal(/evidence/u);
		first.save("receipt.json", first.receipt);
		fs.renameSync(first.file(proof), first.file(saved));
		await refusal(/missing evidence/iu);
		fs.renameSync(first.file(saved), first.file(proof));
		const { runId, parentSessionId, nativeSessionId } = first.receipt;
		const hold = { ok: true, state: "manual", runId, parentSessionId, nativeSessionId, requestId: first.requestId };
		first.save("control.json", hold);
		await refusal(/manual/iu);
		const requestId = `manual_${randomUUID()}`;
		first.save("control.json", { ...hold, state: "automatic", requestId });
		first.save("receipt.json", { ...first.receipt, requestId });
		await refusal(/handback/iu);
		await refusal(/evidence/iu, { requestId });
	});

	it("rechecks the host after inspection: moved terminals, late writes and ambiguous snapshots never reach Git removal", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, writer, call } = await fixture(t);
		const { host, settle } = isolatedHost(t, root);
		const item = await writer("api"), { requestId, pane } = await settle(item);
		const merged = await call("integrate", item.merge);
		assert.equal(merged.error, false, merged.text);
		const request = { ...item.checkout, expectedHead: git(integration, "rev-parse", "HEAD"), requestId };
		const inventory = git(repo, "worktree", "list", "--porcelain");
		let observations = 0;
		host.onSnapshot = () => {
			if (++observations === 2) host.view.panes.push({ ...host.view.panes[0]!, tab_id: "w1:t4", pane_id: "w1:p4", terminal_id: pane.terminalId,
				agent_session: { ...host.view.panes[0]!.agent_session, value: "other" } });
		};
		assert.match((await call("release", request)).text, /window active/iu);
		host.view.panes.pop();
		host.onSnapshot = () => { throw new Error("private-agent connection detail"); };
		const disconnected = await call("release", request);
		assert.match(disconnected.text, /window exit unknown/iu);
		assert.doesNotMatch(disconnected.text, /private-agent/u);
		observations = 0;
		host.onSnapshot = () => {
			if (++observations === 2) fs.writeFileSync(path.join(item.cwd, "late"), "keep me", { flag: "wx" });
		};
		assert.match((await call("release", request)).text, /untracked/iu);
		assert.equal(fs.readFileSync(path.join(item.cwd, "late"), "utf8"), "keep me");
		assert.equal(git(repo, "worktree", "list", "--porcelain"), inventory);
	});

	it("revalidates window exit after recording intent, even for a moved session path alias", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, writer, integration, call } = await fixture(t);
		const { host, settle } = isolatedHost(t, root);
		const item = await writer("api"), delivery = await settle(item);
		const result = await call("integrate", item.merge);
		assert.equal(result.error, false, result.text);
		const request = { ...item.checkout, requestId: delivery.requestId, expectedHead: git(integration, "rev-parse", "HEAD") };
		const inventory = git(repo, "worktree", "list", "--porcelain");
		host.onSnapshot = () => {
			const owner = JSON.parse(fs.readFileSync(item.handoffPath, "utf8")).groups[0].taskWorktree;
			if (owner.release?.state !== "removing") return;
			const parent = host.view.agents[0]!;
			host.view.agents.push({ ...parent, tab_id: "w1:t3", pane_id: "w1:p3", terminal_id: "term_3",
				agent_session: { ...parent.agent_session, kind: "path", value: delivery.sessionFile.toUpperCase() } });
		};
		const blocked = await call("release", request);
		assert.match(blocked.text, /window active/iu);
		assert.match((await call("release", request)).text, /do not replay/iu);
		assert.equal(git(repo, "worktree", "list", "--porcelain"), inventory);
		assert.equal(fs.readFileSync(delivery.sessionFile, "utf8"), delivery.transcript);
	});

	it("refuses integration drift after the durable removal intent and never retries an uncertain attempt", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, writer, call } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const item = await writer("api"), { requestId } = await settle(item);
		const merged = await call("integrate", item.merge);
		assert.equal(merged.error, false, merged.text);
		const request = { ...item.checkout, expectedHead: git(integration, "rev-parse", "HEAD"), requestId };
		const rename = fs.renameSync;
		let advanced: string | undefined;
		const race = t.mock.method(fs, "renameSync", (source, dest) => {
			rename(source, dest);
			if (dest === item.handoffPath && !advanced) {
				git(integration, "commit", "-qm", "concurrent work", "--allow-empty");
				advanced = git(integration, "rev-parse", "HEAD");
			}
		});
		syncBuiltinESMExports();
		t.after(() => { race.mock.restore(); syncBuiltinESMExports(); });
		const blocked = await call("release", request);
		assert.ok(advanced && advanced !== request.expectedHead);
		assert.match(blocked.text, /drift|changed/iu);
		assert.match((await call("release", request)).text, /do not replay/iu);
		assert.equal(git(repo, "rev-parse", item.branch), request.commit);
		assert.equal(git(integration, "rev-parse", "HEAD"), advanced);
		assert.equal(git(item.cwd, "rev-parse", "HEAD"), request.commit);
	});

	it("releases only the two merged fixture checkouts once, keeps evidence and rejects replacement paths and integration branches", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, baseCommit, writer, call, allowRemoval } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const api = await writer("api"), ui = await writer("ui");
		const deliveries = [await settle(api), await settle(ui)];
		let expectedHead = baseCommit;
		for (const item of [api, ui]) {
			const result = await call("integrate", { ...item.merge, createIntegration: item === api, expectedHead });
			assert.equal(result.error, false, result.text);
			assert.equal(git(integration, "show", "-s", "--format=%P"), `${expectedHead} ${item.checkout.commit}`);
			expectedHead = git(integration, "rev-parse", "HEAD");
			t.diagnostic(result.text);
		}
		const refs = git(repo, "show-ref", "--heads");
		const requests = [api, ui].map((item, i) => ({ ...item.checkout, expectedHead, requestId: deliveries[i]!.requestId }));
		for (const [i, item] of [api, ui].entries()) {
			const delivery = deliveries[i]!, request = requests[i]!;
			assert.equal(fs.realpathSync.native(item.cwd), path.join(root, "worktrees", path.basename(repo), "s1", item.task));
			assert.equal(git(item.cwd, "status", "--porcelain", "--ignored"), "");
			assert.throws(() => process.kill(item.writerPid, 0), { code: "ESRCH" });
			allowRemoval(item.task);
			const result = await call("release", request);
			assert.equal(result.error, false, result.text);
			assert.match(result.text, /Released s1/u);
			t.diagnostic(`Git writer ${item.writerPid} exited; ${result.text}`);
			const inventory = git(repo, "worktree", "list", "--porcelain");
			assert.equal(inventory.match(/^worktree /gmu)?.length, 3 - i);
			assert.ok(!inventory.includes(item.branch) && !fs.existsSync(item.cwd));
			assert.equal(git(repo, "show-ref", "--heads"), refs);
			assert.equal(git(repo, "show", `${item.branch}:${item.task}`), `${item.task} work`);
			assert.equal(fs.readFileSync(path.join(integration, item.task), "utf8"), `${item.task} work`);
			assert.equal(fs.readFileSync(delivery.sessionFile, "utf8"), delivery.transcript);
			assert.ok(fs.statSync(delivery.file("task-recovery.json")).size > 0);
			const handoff = fs.readFileSync(item.handoffPath, "utf8");
			assert.match((await call("release", request)).text, /already released/iu);
			assert.equal(fs.readFileSync(item.handoffPath, "utf8"), handoff);
			assert.equal(git(repo, "worktree", "list", "--porcelain"), inventory);
		}
		assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
		assert.equal(git(repo, "status", "--porcelain"), "");
		assert.equal(git(integration, "status", "--porcelain"), "");
		fs.mkdirSync(api.cwd);
		fs.writeFileSync(path.join(api.cwd, "keep"), "new owner");
		assert.match((await call("release", requests[0]!)).text, /recreated/iu);
		assert.equal(fs.readFileSync(path.join(api.cwd, "keep"), "utf8"), "new owner");
		git(integration, "switch", "-qc", "replacement");
		const stale = await call("release", requests[1]!);
		assert.equal(stale.error, true, stale.text);
		assert.match(stale.text, /branch|ownership|changed/iu);
	});

	it("does not replay an integrated commit, overwrite a moved tip or retry a conflicting merge", async t => {
		const { repo, baseCommit, integration, writer, call } = await fixture(t);
		const first = await writer("api", "shared"), second = await writer("ui", "shared");
		const request = { ...first.merge, policy: "ff-only" };
		const done = await call("integrate", request);
		assert.equal(done.error, false, done.text);
		const tip = git(integration, "rev-parse", "HEAD");
		assert.equal(tip, first.checkout.commit);
		assert.match((await call("integrate", request)).text, /already integrated/iu);
		const next = { ...second.merge, createIntegration: false };
		assert.match((await call("integrate", next)).text, /base changed/iu);
		const conflict = await call("integrate", { ...next, expectedHead: tip });
		assert.ok(conflict.error);
		assert.match(conflict.text, /conflict/iu);
		const unmerged = git(integration, "ls-files", "-u");
		assert.match(unmerged, /shared/u);
		assert.match((await call("integrate", { ...next, expectedHead: tip })).text, /unresolved/iu);
		assert.equal(git(integration, "ls-files", "-u"), unmerged);
		assert.equal(git(integration, "rev-parse", "MERGE_HEAD"), second.checkout.commit);
		assert.equal(git(integration, "rev-parse", "HEAD"), tip);
		assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
		for (const item of [first, second]) {
			assert.equal(git(repo, "rev-parse", item.branch), item.checkout.commit);
			assert.equal(fs.readFileSync(path.join(item.cwd, "shared"), "utf8"), `${item.task} work`);
		}
	});

	it("integrates a dependent task based on the verified integration tip", async t => {
		const { repo, integration, baseRef, tip, next, request, call, writer } = await dependentFixture(t);
		const result = await call("integrate", request);
		assert.equal(result.error, false, result.text);
		assert.equal(git(integration, "show", "-s", "--format=%P"), `${tip} ${next.checkout.commit}`);
		const head = git(repo, "rev-parse", baseRef);
		assert.match((await call("integrate", request)).text, /already integrated/iu);
		assert.match((await call("integrate", { ...request, expectedHead: head })).text, /different merge inputs/iu);
		assert.match((await call("integrate", { ...request, createIntegration: true })).text, /different merge inputs/iu);
		assert.equal(git(repo, "rev-parse", baseRef), head);
		const last = await writer("last", "last", { baseRef, baseCommit: head });
		const advanced = await call("integrate", { ...last.merge, createIntegration: false, policy: "ff-only" });
		assert.equal(advanced.error, false, advanced.text);
		assert.match((await call("integrate", request)).text, /already integrated/iu);
		assert.equal(git(repo, "rev-parse", baseRef), last.checkout.commit);
		git(integration, "switch", "-qc", "replacement");
		assert.match((await call("integrate", request)).text, /ownership/iu);
	});

	it("rejects an ancestor off the integration chain and retains dependent work on external tip drift", async t => {
		const { repo, integration, baseRef, tip, first, next, request, writer, call } = await dependentFixture(t);
		const side = await writer("side", "side", { baseRef: `refs/heads/${first.branch}`, baseCommit: first.checkout.commit });
		assert.equal(git(repo, "merge-base", tip, side.baseCommit), side.baseCommit);
		const refused = await call("integrate", { ...side.merge, createIntegration: false, expectedHead: tip });
		assert.match(refused.text, /not the verified tip/iu);
		assert.equal(git(repo, "rev-parse", baseRef), tip);
		const merged = await call("integrate", request);
		assert.equal(merged.error, false, merged.text);
		const release = { ...next.checkout, requestId: "reviewed", expectedHead: git(repo, "rev-parse", baseRef) };
		assert.match((await call("release", release)).text, /missing evidence/iu);
		git(integration, "commit", "-qm", "external change", "--allow-empty");
		const moved = git(repo, "rev-parse", baseRef), before = git(repo, "worktree", "list", "--porcelain");
		assert.match((await call("integrate", request)).text, /base ref changed/iu);
		for (const expectedHead of [release.expectedHead, moved]) {
			assert.match((await call("release", { ...release, expectedHead })).text, /base ref changed/iu);
		}
		assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
		assert.equal(git(next.cwd, "rev-parse", "HEAD"), next.checkout.commit);
	});

	it("does not grant release through ancestry or follow an unrelated ref to the same verified tip", async t => {
		const { repo, baseRef, tip, next, writer, call } = await dependentFixture(t);
		git(repo, "branch", "taskbase", tip);
		const other = await writer("other", "other", { baseRef: "refs/heads/taskbase", baseCommit: tip });
		git(other.cwd, "merge", "--no-ff", "--no-edit", next.checkout.commit);
		const request = { ...other.merge, commit: git(other.cwd, "rev-parse", "HEAD"), createIntegration: false, policy: "ff" };
		const result = await call("integrate", request);
		assert.equal(result.error, false, result.text);
		const expectedHead = git(repo, "rev-parse", baseRef);
		assert.equal(git(repo, "merge-base", next.checkout.commit, expectedHead), next.checkout.commit);
		const unapproved = await call("release", { ...next.checkout, expectedHead, requestId: "reviewed" });
		assert.match(unapproved.text, /base changed|not merged/iu);
		git(repo, "update-ref", "refs/heads/taskbase", expectedHead, tip);
		assert.match((await call("integrate", request)).text, /base ref changed/iu);
		assert.equal(git(next.cwd, "rev-parse", "HEAD"), next.checkout.commit);
		assert.equal(git(other.cwd, "rev-parse", "HEAD"), request.commit);
	});

	it("rejects rewritten history and replaced grants even when the integration tip still matches", async t => {
		const { repo, baseRef, first, next, request, call } = await dependentFixture(t);
		const merge = { ...request, policy: "ff-only" };
		const result = await call("integrate", merge);
		assert.equal(result.error, false, result.text);
		assert.equal(git(repo, "rev-parse", baseRef), next.checkout.commit);
		const file = path.join(path.dirname(next.handoffPath), ".integration.json");
		const history = JSON.parse(fs.readFileSync(file, "utf8")), [start, end] = history.steps;
		const before = git(repo, "worktree", "list", "--porcelain");
		// A pre-upgrade root is still valid, but cannot stand in for a dependent grant.
		const legacyRoot = { ...start, grantDigest: undefined }, unbound = { ...end, grantDigest: undefined };
		fs.writeFileSync(file, JSON.stringify({ ...history, steps: [legacyRoot, end] }));
		assert.match((await call("integrate", merge)).text, /already integrated/iu);
		for (const changes of [
			{ steps: [{ ...start, after: undefined }, end] },
			{ steps: [{ ...legacyRoot, commit: next.checkout.commit }, end] },
			{ steps: [start, { ...end, policy: "no-ff" }] },
			{ steps: [{ ...start, runId: randomUUID() }, end] },
			{ steps: [start, unbound] },
			{ baseCommit: end.before, steps: [unbound] },
		]) {
			fs.writeFileSync(file, JSON.stringify({ ...history, ...changes }));
			const blocked = await call("integrate", merge);
			assert.equal(blocked.error, true, blocked.text);
		}
		fs.writeFileSync(file, JSON.stringify(history));
		for (const item of [first, next]) {
			const original = fs.readFileSync(item.handoffPath, "utf8"), changed = JSON.parse(original);
			changed.groups[0].taskWorktree.writerId = randomUUID();
			fs.writeFileSync(item.handoffPath, JSON.stringify(changed));
			const blocked = await call("integrate", merge);
			assert.equal(blocked.error, true, blocked.text);
			fs.writeFileSync(item.handoffPath, original);
		}
		assert.match((await call("integrate", merge)).text, /already integrated/iu);
		assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
	});

	it("releases a dependent task only with separate approval after both parallel results", { skip: process.platform !== "win32" }, async t => {
		const { root, repo, integration, integrationBranch, baseCommit, writer, call, allowRemoval } = await fixture(t);
		const { settle } = isolatedHost(t, root);
		const api = await writer("api"), ui = await writer("ui");
		const baseRef = `refs/heads/${integrationBranch}`;
		let tip = baseCommit;
		for (const item of [api, ui]) {
			const merged = await call("integrate", { ...item.merge, createIntegration: item === api, expectedHead: tip });
			assert.equal(merged.error, false, merged.text);
			tip = git(repo, "rev-parse", baseRef);
		}
		const next = await writer("next", "next", { baseRef, baseCommit: tip });
		for (const item of [api, ui]) assert.equal(fs.readFileSync(path.join(next.cwd, item.task), "utf8"), `${item.task} work`);
		const { requestId } = await settle(next);
		assert.match((await call("release", { ...next.checkout, requestId })).text, /not merged/iu);
		const merged = await call("integrate", { ...next.merge, createIntegration: false });
		assert.equal(merged.error, false, merged.text);
		const expectedHead = git(repo, "rev-parse", baseRef), request = { ...next.checkout, expectedHead, requestId };
		assert.equal(git(integration, "show", "-s", "--format=%P"), `${tip} ${next.checkout.commit}`);
		assert.match((await call("release", { ...request, authorized: false })).text, /authorization/iu);
		assert.match((await call("release", { ...request, expectedHead: tip })).text, /base changed/iu);
		assert.match((await call("release", { ...request, requestId: randomUUID() })).text, /evidence/iu);
		assert.equal(git(next.cwd, "rev-parse", "HEAD"), next.checkout.commit);
		allowRemoval(next.task);
		const released = await call("release", request);
		assert.equal(released.error, false, released.text);
		assert.match((await call("release", request)).text, /already released/iu);
		assert.ok(!fs.existsSync(next.cwd));
		assert.equal(git(repo, "rev-parse", next.branch), next.checkout.commit);
		assert.equal(git(repo, "rev-parse", baseRef), expectedHead);
		assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
	});

	it("integrates two real task commits in parent order without modifying the parent or retiring either writer", async t => {
		const { repo, integration, baseCommit, writer, call } = await fixture(t);
		const api = await writer("api"), ui = await writer("ui");
		let expectedHead = baseCommit;
		for (const item of [ui, api]) {
			const result = await call("integrate", { ...item.merge, createIntegration: item === ui, expectedHead });
			assert.equal(result.error, false, result.text);
			assert.equal(git(integration, "show", "-s", "--format=%P"), `${expectedHead} ${item.checkout.commit}`);
			expectedHead = git(integration, "rev-parse", "HEAD");
			assert.ok(result.text.includes(expectedHead) && result.text.includes(item.checkout.commit), result.text);
			assert.equal(git(repo, "rev-parse", item.branch), item.checkout.commit);
			assert.equal(fs.readFileSync(path.join(integration, item.task), "utf8"), `${item.task} work`);
			t.diagnostic(result.text);
		}
		assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
		assert.equal(git(repo, "status", "--porcelain"), "");
		assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length, 4);
	});
});
