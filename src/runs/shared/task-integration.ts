import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { stableJsonDigest } from "../../shared/launch-contract.ts";
import { withExitedTask } from "./task-writer-exit.ts";
import { linkedCheckoutId, readParallelHandoffManifest, taskHandoffPath } from "./parallel-handoff.ts";
import { parseGitWorktreeList, samePath } from "./worktree-cleanup-plan.ts";
import { withHandoffWriteLock, withRepositoryWorktreeLock } from "./worktree-lock.ts";
import { assertTaskGitIdle, isTaskWorktreeKey, normalizeWorktreeBaseRef, runGitChecked, taskWorktreeLocation, withWorktreeTransaction } from "./worktree.ts";

export interface TaskOperation {
	spec: string;
	task: string;
	runId: string;
	baseCommit: string;
	commit: string;
	integrationBranch: string;
	expectedHead: string;
	authorized: boolean;
	requestId?: string;
	createIntegration?: boolean;
	policy?: "ff-only" | "ff" | "no-ff";
}

interface Parent {
	cwd: string;
	parentSessionId: string;
	currentParent: () => { id: string | undefined; file: string | null };
	signal: AbortSignal;
	baseDir?: string;
	branchPrefix?: string;
}

interface Integration {
	spec: string;
	baseCommit: string;
	parentSessionId: string;
	checkoutId: string;
	branch: string;
	head: string;
	steps: Array<{ task: string; runId: string; commit: string; policy: TaskOperation["policy"]; before: string; after?: string; grantDigest?: string }>;
}

function git(cwd: string, ...args: string[]) {
	return runGitChecked(cwd, ["--no-replace-objects", "--no-optional-locks", ...args]).trimEnd();
}

function verifyCheckout(repo: string, directory: string, branch: string, head: string, checkoutId: string) {
	const listed = parseGitWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"));
	const matches = listed.filter(tree => tree.branch === branch || samePath(tree.path, directory));
	const tree = matches[0];
	if (!tree || matches.length !== 1 || tree === listed[0] || !samePath(tree.path, directory) || tree.branch !== branch
		|| tree.locked || tree.prunable || linkedCheckoutId(directory) !== checkoutId) throw new Error("Checkout ownership changed, locked or occupied.");
	if (tree.head !== head) throw new Error("Checkout HEAD drifted; unique commits retained.");
	const [top, common, dir, tip, ref] = git(directory, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir", "HEAD", "--symbolic-full-name", "HEAD").split(/\r?\n/u);
	if (!top || !common || !dir || !samePath(top, directory) || !samePath(common, git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
		|| tip !== head || ref !== `refs/heads/${branch}`) throw new Error("Checkout repository, branch or HEAD changed.");
	assertTaskGitIdle(dir);
	const status = git(directory, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--ignore-submodules=none");
	if (status) {
		const reason = status.startsWith("??") ? "untracked" : status.startsWith("!!") ? "ignored" : status.startsWith(" ") ? "unstaged" : "staged or unmerged";
		throw new Error(`Dirty checkout: ${reason} work retained.`);
	}
	// A clean status alone cannot rule out changes hidden by index flags.
	if (git(directory, "ls-files", "-v", "-z").split("\0").some(row => row && !row.startsWith("H "))) {
		throw new Error("Cannot rule out hidden work (skip-worktree, assume-unchanged or unresolved index); preserved.");
	}
}

function fullCommit(id: unknown): id is string {
	return typeof id === "string" && /^[a-f0-9]{40}([a-f0-9]{24})?$/u.test(id);
}

function readGrant(repo: string, common: string, parent: Parent, spec: string, task: string, runId: string) {
	const { worktreePath, naming } = taskWorktreeLocation(repo, spec, task, parent.baseDir, parent.branchPrefix);
	const manifest = readParallelHandoffManifest(taskHandoffPath(common, spec, task)), group = manifest?.groups[0];
	const owner = group?.taskWorktree, record = group?.cleanup.tasks[0];
	if (!manifest || manifest.runId !== runId || manifest.groups.length !== 1 || manifest.mode !== "single" || manifest.source !== "foreground"
		|| !owner || owner.parentSessionId !== parent.parentSessionId || owner.spec !== spec || owner.task !== task || !owner.checkoutId
		|| group?.repoRoot !== repo || !fullCommit(group.baseCommit) || group.children.length || group.cleanup.tasks.length !== 1
		|| !record || record.path !== worktreePath || record.recordedBaseDir !== path.dirname(worktreePath) || record.provider !== "native"
		|| group.cleanup.state !== "partial" || record.index !== 0 || record.keptBranchTip || record.branch !== naming.requestedBranch
		|| record.branchRemoved !== false || record.preserved !== true) throw new Error("Task checkout ownership or base mismatch; preserved.");
	// A completed release moves the original writer ID into its receipt.
	const writerId = owner.writerId === null && record.worktreeRemoved === true && owner.release?.state === "released"
		? owner.release.writerId : owner.writerId;
	return { manifest, owner, record, worktreePath, baseCommit: group.baseCommit, writerId };
}

type Grant = ReturnType<typeof readGrant>;

// Bind the immutable inputs and result without depending on mutable cleanup status.
function grantDigest(state: Integration, step: Integration["steps"][number], grant: Grant) {
	const { owner, record, baseCommit, writerId } = grant;
	const { spec, task, parentSessionId, checkoutId, baseRef } = owner;
	const { runId, commit, policy, before, after } = step;
	return stableJsonDigest({ spec, task, parentSessionId, checkoutId, writerId, baseRef, baseCommit, branch: record.branch,
		runId, commit, policy, before, after, integration: [state.baseCommit, state.branch, state.checkoutId] });
}

function verifyMerge(repo: string, before: string, commit: string, policy: TaskOperation["policy"], after: string) {
	// A fast-forward must end at the task itself. Otherwise require both exact parents, in order.
	if (!policy || !["ff-only", "ff", "no-ff"].includes(policy) || after === before || commit === before
		|| (after === commit ? policy === "no-ff" || git(repo, "merge-base", before, after) !== before
			: policy === "ff-only" || git(repo, "show", "-s", "--format=%H %P", after) !== `${after} ${before} ${commit}`)) {
		throw new Error("Merge result not verified; preserve the integration checkout.");
	}
}

function verifySourceBase(repo: string, request: TaskOperation, baseRef: string | undefined, state?: Integration) {
	const base = normalizeWorktreeBaseRef(baseRef);
	const current = base && git(repo, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
	if (current === request.baseCommit) return;
	// Only this task's completed integration can explain movement of its own source branch.
	if (state && base === `refs/heads/${state.branch}` && current === state.head
		&& state.steps.some(step => step.task === request.task && step.runId === request.runId
			&& step.commit === request.commit && step.before === request.baseCommit)) return;
	throw new Error("Source base ref changed or unverified; preserved.");
}

function readIntegration(request: TaskOperation, parent: Parent, repo: string, common: string, grant: Grant): Integration {
	const file = taskHandoffPath(common, request.spec, ".integration");
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat?.isFile() || stat.nlink !== 1) throw new Error("Missing integration ownership evidence; task not proven merged.");
	const state: Integration = JSON.parse(fs.readFileSync(file, "utf8"));
	if (state.parentSessionId !== parent.parentSessionId || state.spec !== request.spec || state.branch !== request.integrationBranch
		|| !fullCommit(state.baseCommit) || !Array.isArray(state.steps) || !state.steps.length
		|| state.steps.at(-1)?.after !== state.head) throw new Error("Integration owner or base changed, or an earlier merge is unresolved.");
	const tasks = new Set<string>(), runs = new Set<string>(), commits = new Set<string>();
	let before = state.baseCommit;
	for (const step of state.steps) {
		if (!isTaskWorktreeKey(step?.task) || typeof step.runId !== "string" || !step.runId || !fullCommit(step.commit)
			|| step.before !== before || !fullCommit(step.after) || tasks.has(step.task) || runs.has(step.runId) || commits.has(step.commit)) {
			throw new Error("Integration history changed or an earlier merge is unresolved.");
		}
		verifyMerge(repo, before, step.commit, step.policy, step.after);
		const original = step.task === request.task ? grant : readGrant(repo, common, parent, state.spec, step.task, step.runId);
		if (original.manifest.runId !== step.runId || (original.baseCommit !== state.baseCommit && original.baseCommit !== before)
			|| typeof original.writerId !== "string" || !original.writerId || !original.owner.baseRef) {
			throw new Error("Missing or changed task grant evidence; preserved.");
		}
		if (step.grantDigest === undefined) {
			// The original base predates creation of the integration branch. A legacy step
			// cannot authorize a task based on that branch, even with a truncated history.
			if (original.baseCommit !== state.baseCommit || original.owner.baseRef === `refs/heads/${state.branch}`
				|| git(repo, "rev-parse", "--verify", `refs/heads/${original.record.branch}`) !== step.commit
				|| git(repo, "merge-base", state.baseCommit, step.commit) !== state.baseCommit) throw new Error("Unverified legacy task grant; preserved.");
		} else if (step.grantDigest !== grantDigest(state, step, original)) throw new Error("Task grant evidence changed; preserved.");
		tasks.add(step.task);
		runs.add(step.runId);
		commits.add(step.commit);
		before = step.after;
	}
	// Parallel tasks share the initial base. A dependent task starts at the verified tip before its own step.
	const prior = state.steps.find(step => step.task === request.task);
	if (request.baseCommit !== state.baseCommit && request.baseCommit !== (prior?.before ?? state.head)) {
		throw new Error("Integration base changed; task base is not the verified tip.");
	}
	verifySourceBase(repo, request, grant.owner.baseRef, state);
	return state;
}

function integrate(request: TaskOperation, parent: Parent, repo: string, directory: string, common: string, grant: Grant) {
	const { commit, expectedHead, integrationBranch: branch, policy } = request;
	const file = taskHandoffPath(common, request.spec, ".integration");
	if (typeof grant.owner.writerId !== "string" || !grant.owner.writerId) throw new Error("Missing writer grant evidence; preserved.");
	if (!policy || !["ff-only", "ff", "no-ff"].includes(policy)) throw new Error("Specify the authorized Git merge policy.");
	if (typeof branch !== "string" || git(repo, "check-ref-format", "--branch", branch) !== branch) throw new Error("Invalid integration branch.");
	let state: Integration;
	if (request.createIntegration === true && !fs.lstatSync(file, { throwIfNoEntry: false })) {
		verifySourceBase(repo, request, grant.owner.baseRef);
		if (expectedHead !== request.baseCommit || fs.lstatSync(directory, { throwIfNoEntry: false })) throw new Error("Integration base changed or workspace already occupied.");
		parent.signal.throwIfAborted();
		git(repo, "worktree", "add", "-b", branch, directory, expectedHead);
		state = { spec: request.spec, baseCommit: request.baseCommit, parentSessionId: parent.parentSessionId, branch, checkoutId: linkedCheckoutId(directory), head: expectedHead, steps: [] };
	} else {
		state = readIntegration(request, parent, repo, common, grant);
		const prior = state.steps.find(step => step.runId === request.runId || step.task === request.task || step.commit === commit);
		if (prior) {
			if (prior.runId !== request.runId || prior.task !== request.task || prior.commit !== commit || prior.before !== expectedHead
				|| prior.policy !== policy || (request.createIntegration && prior !== state.steps[0])) throw new Error("Task already recorded with different merge inputs.");
			verifyCheckout(repo, directory, branch, state.head, state.checkoutId);
			if (git(repo, "merge-base", commit, state.head) !== commit) throw new Error("Recorded commit is not merged.");
			return `Already integrated ${commit} at ${prior.after}; current ${branch} HEAD ${state.head}. No replay.`;
		}
		if (request.createIntegration || state.head !== expectedHead) throw new Error("Integration base changed or workspace already occupied.");
	}
	verifyCheckout(repo, directory, branch, expectedHead, state.checkoutId);
	const step = { task: request.task, runId: request.runId, commit, policy, before: expectedHead };
	state.steps.push(step);
	parent.signal.throwIfAborted();
	writePrivateAtomicJson(file, state);
	try {
		git(directory, "merge", `--${policy}`, "--no-edit", "--no-autostash", "--no-overwrite-ignore", "--", commit);
	} catch (error) {
		throw new Error(`Git merge failed or conflicted; inspect ${branch} before continuing. No reset. ${error instanceof Error ? error.message : error}`);
	}
	const head = git(directory, "rev-parse", "HEAD");
	verifyCheckout(repo, directory, branch, head, state.checkoutId);
	verifyMerge(directory, expectedHead, commit, policy, head);
	if (git(directory, "merge-base", commit, head) !== commit || git(directory, "merge-base", expectedHead, head) !== expectedHead) {
		throw new Error("Merge result not verified; preserve the integration checkout.");
	}
	state.head = head;
	const completed = { ...step, after: head };
	state.steps[state.steps.length - 1] = { ...completed, grantDigest: grantDigest(state, completed, grant) };
	writePrivateAtomicJson(file, state);
	return `Integrated ${request.spec}/${request.task} ${commit} into ${branch}: ${expectedHead} -> ${head}. Task checkout and branch retained.`;
}

export async function manageTaskWorktree(action: "worktree.integrate" | "worktree.release", input: TaskOperation, parent: Parent) {
	if (input?.authorized !== true) throw new Error("Explicit authorization required for this task operation.");
	const request = { ...input };
	const { spec, task, runId, baseCommit, commit, expectedHead } = request;
	const fields = ["spec", "task", "runId", "baseCommit", "commit", "expectedHead", "integrationBranch", "authorized",
		...(action === "worktree.release" ? ["requestId"] : ["policy", "createIntegration"])];
	if (Object.keys(request).some(key => !fields.includes(key))) throw new Error("Unknown field; task paths are derived, not supplied.");
	if (!isTaskWorktreeKey(spec) || !isTaskWorktreeKey(task) || !runId || !parent.parentSessionId
		|| ![baseCommit, commit, expectedHead].every(fullCommit)) throw new Error("Invalid task identity or full commit ID.");
	if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"].some(key => process.env[key] !== undefined)) throw new Error("Cannot prove checkout identity with Git directory overrides.");
	return withWorktreeTransaction(() => withRepositoryWorktreeLock(parent.cwd, async () => {
		const repo = fs.realpathSync.native(git(parent.cwd, "rev-parse", "--show-toplevel"));
		const common = fs.realpathSync.native(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
		const handoff = taskHandoffPath(common, spec, task);
		const directory = taskWorktreeLocation(repo, spec, ".integration", parent.baseDir).worktreePath;
		if (!fs.existsSync(handoff)) throw new Error("Missing task ownership evidence.");
		function verifiedIntegration(grant: Grant) {
			const state = readIntegration(request, parent, repo, common, grant);
			if (state.head !== expectedHead) throw new Error("Integration base changed; preserved.");
			verifyCheckout(repo, directory, state.branch, expectedHead, state.checkoutId);
			if (!state.steps.some(step => step.task === task && step.runId === runId && step.commit === commit)
				|| git(repo, "merge-base", commit, expectedHead) !== commit) throw new Error("Task commit not merged into this integration HEAD; preserved.");
			return state;
		}
		function confirmRemoval(grant: Grant) {
			const { worktreePath, record: { branch } } = grant;
			const listed = parseGitWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"));
			if (!listed.length || fs.lstatSync(worktreePath, { throwIfNoEntry: false }) || listed.some(tree => samePath(tree.path, worktreePath) || tree.branch === branch)
				|| git(repo, "rev-parse", "--verify", `refs/heads/${branch}`) !== commit) {
				throw new Error("Removal unconfirmed or checkout recreated; inspect the retained evidence. Do not replay.");
			}
			verifiedIntegration(grant);
		}
		function inspect(pendingDigest?: string) {
			parent.signal.throwIfAborted();
			if (parent.currentParent().id !== parent.parentSessionId) throw new Error("Original parent changed; preserved.");
			const grant = readGrant(repo, common, parent, spec, task, runId);
			if (grant.baseCommit !== baseCommit) throw new Error("Task checkout ownership or base mismatch; preserved.");
			const { manifest, owner, record, worktreePath } = grant;
			if (pendingDigest !== undefined) {
				if (owner.release?.state !== "removing" || record.worktreeRemoved !== false) throw new Error("Removal intent changed; preserved.");
			} else if (owner.release || record.worktreeRemoved !== false) {
				const prior = owner.release;
				if (action !== "worktree.release" || prior?.state !== "released" || record.worktreeRemoved !== true || owner.writerId !== null
					|| prior.requestId !== request.requestId || prior.commit !== commit || prior.expectedHead !== expectedHead || prior.integrationBranch !== request.integrationBranch) {
					throw new Error("Earlier removal pending or receipt mismatch; do not replay.");
				}
				confirmRemoval(grant);
				return `Already released ${spec}/${task} at ${commit}; no replay.`;
			}
			if (!pendingDigest) verifyCheckout(repo, worktreePath, record.branch, commit, owner.checkoutId);
			if (commit === baseCommit || git(repo, "merge-base", baseCommit, commit) !== baseCommit) throw new Error("Task commit is not new work from the recorded base.");
			if (action === "worktree.integrate") return integrate(request, parent, repo, directory, common, grant);
			const state = verifiedIntegration(grant);
			if (!owner.writerId || !request.requestId) throw new Error("Missing native writer or request evidence; preserved.");
			const digest = stableJsonDigest({ manifest, state });
			if (pendingDigest !== undefined && digest !== pendingDigest) throw new Error("Removal intent or integration evidence changed; preserved.");
			return { ...grant, state, digest, writer: {
				spec, task, runId, requestId: request.requestId, parentSessionId: parent.parentSessionId, currentParent: parent.currentParent,
				worktree: worktreePath, branch: record.branch, baseCommit, commit, writerId: owner.writerId, checkoutId: owner.checkoutId,
			} };
		}
		const checked = withHandoffWriteLock(handoff, inspect);
		if (typeof checked === "string") return checked;
		// The repo lease spans the host probe. The synchronous handoff lease must not span an await.
		const freshInspection = () => {
			const fresh = inspect();
			if (typeof fresh === "string" || fresh.digest !== checked.digest) throw new Error("Handoff or integration evidence changed; preserved.");
			return fresh;
		};
		const locked = <T>(check: () => T) => withHandoffWriteLock(taskHandoffPath(common, spec, task), check);
		return withExitedTask(checked.writer, async proof => {
			locked(freshInspection);
			await proof.checkHost();
			const intent = locked(() => {
				const { manifest, owner, state, writer } = freshInspection();
				proof.recheck();
				owner.release = { state: "removing", writerId: writer.writerId, writerPid: proof.writerPid, nativeSessionId: proof.nativeSessionId,
					requestId: writer.requestId, commit, integrationBranch: request.integrationBranch, expectedHead };
				manifest.updatedAt = Date.now();
				writePrivateAtomicJson(handoff, manifest);
				return stableJsonDigest({ manifest, state });
			});
			// A window can move or reopen during publication. Only this invocation may
			// proceed from its own exact intent; never replay an interrupted removal.
			await proof.checkHost();
			return locked(() => {
				const pending = inspect(intent);
				if (typeof pending === "string" || !pending.owner.release) throw new Error("Removal intent changed; preserved.");
				const { manifest, owner, record, worktreePath } = pending;
				verifyCheckout(repo, worktreePath, record.branch, commit, owner.checkoutId);
				proof.recheck();
				parent.signal.throwIfAborted();
				git(repo, "worktree", "remove", "--", worktreePath);
				confirmRemoval(pending);
				pending.owner.release.state = "released";
				owner.writerId = null;
				record.worktreeRemoved = true;
				record.reason = "Task checkout released; local branch and native recovery evidence retained";
				manifest.updatedAt = Date.now();
				writePrivateAtomicJson(handoff, manifest);
				return `Released ${spec}/${task} at ${commit}, merged in ${expectedHead}. Branch ${record.branch}, handoff and transcript retained.`;
			});
		});
	}, { signal: parent.signal, waitMs: 0 }));
}
