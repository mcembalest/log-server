// Worktrees (rexcel set --worktree, rexcel land), Claude Code's trust of them, and data-repo jobs (see the head of jobs-store.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { logHome, worktreeRoot } from "../server/places.ts";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withJobTrailer } from "./container/trailer.mjs";
import { checkoutWhy, dataCommit, dataRootOf, dataRoots, drop, fetchShas, fresh, fromClean, git as sgit, isGitName, jobGitDir, jobRef, landTargetWhy, mainBranch, poison, poisonWhy, readIn, refSha, rmJobDir, stagedGit, treeHashes, worktreeDirty } from "./safegit.ts";
import { createHash } from "node:crypto";
import { CONTAINER, acquireDirLock, dataChanged, dirtyWorktree, git, realOr, removeContainer, short, tilde, untrustWorktree, withLock } from "./jobs-shared.ts";
import { OK, briefCommit, briefFor, isChecker, openStore } from "./jobs-store.ts";
import { cleanupJob } from "./jobs-lifecycle.ts";

// ---- Worktrees (rexcel set --worktree, rexcel land, rexcel tidy) ----
// An agent job set with --worktree works in its own git worktree, <root>/<repo>-<id> on branch job/<id>, made from the
// repo's HEAD when it is set, so two jobs in one repo never see each other's half-done files, and the live checkout
// (main: log runs from ~/Code/log) changes only when a job lands. The record keeps repo, worktree, branch and base.
// Its formula gains "/clear |" (the agent starts fresh in the worktree; an agent elsewhere is restarted there) and a
// note telling it to land its work before DONE. Landing (landJob) rebases job/<id> onto the branch checked out in the
// repo's main checkout and fast-forwards it, under a lock in the repo's .git so landings queue: a conflict, uncommitted
// changes in the worktree, or uncommitted changes in main to a file the job touched stop it, forcing nothing, and the
// branch and worktree stay for inspection. Landed, the worktree and branch go. tidyWorktrees removes the worktrees of
// jobs that ended unlanded more than 7 days ago, deleting a branch only if it is already merged.
// Every git here goes through safegit's: its flags and environment, and its refusal of a folder a
// container writes (a contained job's worktree or git dir) as cwd, work tree or git dir.
// A branch name for a job id: ids are refname-safe except one ending in "." (the whole sheet's address).
export const branchOf = (id) => `job/${id.replace(/\.$/, "._")}`;
// Make the worktree for job (its cwd is in the repo). Returns { repo, worktree, branch, base } or { error }; a contained
// job's (contained: true) also gitDir and fetched (see makeJobRepo).
export const makeWorktree = (job, root = worktreeRoot(), { contained = false, home = logHome(), store } = {}) => {
	if (job.kind !== "agent") return { error: "--worktree is for an agent job (> …)" };
	const top = git(job.cwd ?? process.cwd(), ["rev-parse", "--show-toplevel"]);
	if (!top.ok) return { error: `${job.cwd} is not in a git repo` };
	const repo = top.out;
	// Never a worktree of a data repo (~/Artifacts) or of any tree a container writes: its land
	// would check out into that tree. A contained job there is a data-repo job (makeDataJob), set before this.
	const tw = landTargetWhy(repo);
	if (tw) return { error: `no worktree of ${tilde(repo)}: ${tw}` };
	const base = git(repo, ["rev-parse", "HEAD"]);
	if (!base.ok) return { error: `${repo} has no commit to start from` };
	const branch = branchOf(job.id);
	const worktree = join(root, `${basename(repo)}-${job.id}`);
	// A brief in ~/Workers/briefs goes into the branch as briefs/<name> (briefCommit), so the job's
	// work carries it and its land keeps it in git; read now, before anything is made.
	const brief = briefFor(job);
	if (brief?.why) return { error: `its brief can't be copied into the worktree: ${brief.why}` };
	if (contained) return makeJobRepo(job, { repo, root, worktree, branch, head: base.out, home, store, brief });
	let start = base.out;
	let copied;
	if (brief) {
		const c = briefCommit((args, input) => git(repo, args, { input }), base.out, brief, job);
		if (c.why) return { error: `committing its brief as briefs/${brief.name} failed: ${c.why}` };
		start = c.sha;
		copied = `briefs/${brief.name}`;
	}
	mkdirSync(root, { recursive: true });
	const add = git(repo, ["worktree", "add", "-b", branch, worktree, start]);
	if (!add.ok) return { error: `git worktree add failed: ${add.err}` };
	return { repo, worktree, branch, base: base.out, ...(copied && { briefCopy: copied }) };
};
// A contained job's own git dir (workers/safegit.ts has the why and the audit): a bare repo at
// <home>/contained/<id>/git that the Mac makes now, before any container exists, by fetching shas from the repo into an
// empty repo (the pack protocol: no hardlinks, alternates or shared objects), with the repo's checked-out branch at its
// HEAD, plus every job/<id> branch the brief or formula names, so it can cherry-pick them. job/<id> starts at the repo's
// HEAD, or at X's tip for a job set "from branch job/X". Its worktree is a `git worktree add` of that git dir, at the
// usual path. The repo's .git is only read (by the Mac's git, from the repo's own refs), never mounted.
// A sibling's commits come only from the repo, never from the sibling's own git dir (which its
// container could still be writing: an alternates entry or a symlinked objects/xx added after any check would copy
// another repo's objects into the new job's git dir). A sibling still working, or one whose commits the repo hasn't got
// yet (they get there when it lands), refuses the set ("wait for X") before anything is written.
const JOB_BRANCH = /\bjob\/(\d{8}-\d{6}-[01]*\.[01_]*\+*)/g;
const FROM_BRANCH = /\bfrom branch job\/(\d{8}-\d{6}-[01]*\.[01_]*\+*)/i;
const SHA_HEX = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// A formula without the note worktreeFormula appended to an earlier job's (a re-set copied from a record's
// formula carries "[Contained: … branch job/<old id> …]", which would read as a sibling branch and refuse the set).
export const ownFormula = (formula) => String(formula ?? "").replace(/^(>\s*)\/clear\s*\|\s*/, "$1").replace(/\s*\[(Contained|Worktree): you (run|work) in [\s\S]*\]\s*$/, "");
// A named job branch's sha in the repo: refs/heads/<name> there, else (X landed: its branch went) X's tip as landed,
// or the commit it landed as, if the repo has it. { sha } | { wait } (X open, or its commits not in the repo) | {} (no
// job and no branch: noted, as before).
const siblingSha = (repo, name, store) => {
	const id = name.slice(4).replace(/\._$/, ".");
	const sib = store?.read?.(id);
	const who = sib && `job ${sib.id} in cel(${sib.addr})`;
	if (sib && !sib.closed) return { wait: `wait for ${name}: ${who} is still working (${sib.outcome})` };
	const has = (s) => SHA_HEX.test(s ?? "") && refSha(repo, `${s}^{commit}`) === s;
	const sha = refSha(repo, `refs/heads/${name}`) ?? [sib?.landed?.tip, sib?.landed?.commit].find(has);
	if (sha) return { sha };
	if (sib) return { wait: `wait for ${name}: ${who} ended ${sib.outcome}${sib.landed ? "" : ", not landed"}, and its commits are not in ${tilde(repo)} yet` };
	return {};
};
const makeJobRepo = (job, { repo, root, worktree, branch, head, home, store, brief }) => {
	const gitDir = jobGitDir(home, job.id);
	if (existsSync(gitDir) || existsSync(worktree)) return { error: `${tilde(existsSync(gitDir) ? gitDir : worktree)} exists already` };
	// Sibling job branches named in the brief or the formula: resolved in the repo, before anything is written.
	let text = ownFormula(job.formula);
	try {
		if (job.brief) text += `\n${readFileSync(job.brief, "utf8")}`;
	} catch {}
	const sibs = [];
	const fetched = [];
	for (const name of [...new Set([...text.matchAll(JOB_BRANCH)].map((m) => `job/${m[1]}`))]) {
		if (name === branch) continue;
		const s = siblingSha(repo, name, store);
		if (s.wait) return { error: s.wait };
		if (s.sha) sibs.push({ name, sha: s.sha });
		else fetched.push(`${name} not fetched (no such branch in ${tilde(repo)}, no job)`);
	}
	const fromName = text.match(FROM_BRANCH)?.[1];
	const base = (fromName && sibs.find((s) => s.name === `job/${fromName}`)?.sha) || head;
	mkdirSync(root, { recursive: true });
	mkdirSync(dirname(gitDir), { recursive: true });
	const fail = (why) => {
		rmJobDir(worktree);
		rmJobDir(gitDir);
		return { error: why };
	};
	// One fetch, from the repo only: its HEAD and the siblings' shas.
	const f = fresh(repo, [head, ...sibs.map((s) => s.sha)], { dir: gitDir, bare: true, unsealed: true });
	if (!f.ok) return fail(`seeding the job's git dir from ${tilde(repo)} failed: ${f.err}`);
	// The job's git dir is the Mac's until the container starts: git runs in it only here (unsealed).
	const g = (args) => sgit(gitDir, args, { unsealed: true });
	const main = mainBranch(repo);
	const refs = [`update refs/heads/${branch} ${base}`, ...(main && `refs/heads/${main}` !== `refs/heads/${branch}` ? [`update refs/heads/${main} ${head}`] : [])];
	for (const s of sibs) {
		refs.push(`update refs/heads/${s.name} ${s.sha}`);
		fetched.push(`${s.name} at ${short(s.sha)}`);
	}
	for (const r of g(["for-each-ref", "--format=%(refname)", "refs/pinned/"]).out.split("\n").filter(Boolean)) refs.push(`delete ${r}`);
	const up = sgit(gitDir, ["update-ref", "--stdin"], { input: `${refs.join("\n")}\n`, unsealed: true });
	if (!up.ok) return fail(`setting the job's branches failed: ${up.err}`);
	// The brief's commit, in the git dir while it is still the Mac's (no container yet), on job/<id>.
	let copied;
	if (brief) {
		const c = briefCommit((args, input) => sgit(gitDir, args, { input, unsealed: true }), base, brief, job);
		if (c.why) return fail(`committing its brief as briefs/${brief.name} failed: ${c.why}`);
		if (c.sha !== base) {
			const mv = g(["update-ref", `refs/heads/${branch}`, c.sha, base]);
			if (!mv.ok) return fail(`setting ${branch} to its brief's commit failed: ${mv.err}`);
		}
		copied = `briefs/${brief.name}`;
	}
	const add = g(["worktree", "add", "-q", worktree, branch]);
	if (!add.ok) return fail(`git worktree add failed: ${add.err}`);
	return { repo, worktree, branch, base, gitDir, ...(fetched.length && { fetched }), ...(copied && { briefCopy: copied }) };
};
// Undo makeWorktree before the agent ever ran (rexcel set refused after it): { ok, err }. A contained job's worktree and
// git dir go by rmSync; another's by `git worktree remove` and its branch with it, as before.
export const unmakeWorktree = (job) => {
	// A data-repo job: only its set-time hashes, a Mac-only file.
	if (job?.data?.base) rmSync(job.data.base, { force: true });
	if (!job?.worktree) return { ok: true };
	if (job.gitDir) {
		const a = rmJobDir(job.worktree);
		const b = rmJobDir(job.gitDir);
		return a.ok && b.ok ? { ok: true } : { ok: false, err: a.err ?? b.err };
	}
	// Never `git worktree remove` (it runs git status in the worktree): rmSync, then prune drops its .git/worktrees entry.
	const rm = rmJobDir(job.worktree);
	git(job.repo, ["worktree", "prune"]);
	if (rm.ok && job.branch) git(job.repo, ["branch", "-q", "-D", job.branch]);
	return rm.ok ? { ok: true } : { ok: false, err: rm.err };
};
// The formula a worktree job runs: its own, cleared first, with what the agent must know appended.
export const worktreeFormula = (formula, job, rexcel) => {
	const checker = isChecker(String(formula));
	const msg = ownFormula(formula).replace(/^>\s*/, "").replace(/^\/clear\s*\|\s*/, "");
	// A brief from ~/Workers/briefs is in the worktree too, committed on the branch (briefCopy).
	const brief = job.brief
		? job.briefCopy
			? ` Your brief is ${tilde(job.brief)}, also in your worktree as ${job.briefCopy}, committed on your branch by rexcel set (keep it: the land carries it into git).`
			: ` Your brief is ${tilde(job.brief)} (read it there; it may not be committed).`
		: "";
	const checkEnd = "commit your report, then end with exactly VERIFIED: <the tip you checked> or FAILED: <why>, never DONE:.";
	// A contained job (see Containers) can't run rexcel: its setter lands it after DONE.
	if (job.contained)
		return (
			`> /clear | ${msg} [Contained: you run in a container that sees only your worktree ${job.worktree} (branch ${job.branch}, ` +
			`made from ${short(job.base)} of ${tilde(job.repo)})${job.gitDir ? `, its own git repo (a copy holding that commit, its main branch and the job/ branches your brief names; not ${tilde(job.repo)}'s .git)` : ", its .git"}, your brief and /scratch; no rex, rexcel, Keychain or ` +
			`the rest of the home folder. Its network reaches only ${["api.anthropic.com", ...(job.contained.allow ?? [])].join(", ")} by HTTPS (a proxy refuses the rest; ` +
			`don't try to get around it).${brief} Commit only on your branch (a Job: trailer is added for you).${job.gitDir ? "" : ` git may print ` +
			`"Unable to create …packed-refs.lock: Read-only file system": expected, the commit is made.`} Don't land: ` +
			(checker
				? checkEnd
				: `when your work is committed, end with DONE: and your last commit; whoever set you lands it with rexcel land ${job.id}.`) +
			"]"
		);
	return (
		`> /clear | ${msg} [Worktree: you work in ${job.worktree}, branch ${job.branch}, made from ${short(job.base)} of ${tilde(job.repo)}; ` +
		`edit and commit only there, never in ${tilde(job.repo)}.${brief} ` +
		(checker
			? `Don't land. ${checkEnd[0].toUpperCase()}${checkEnd.slice(1)}`
			: `If your brief says not to land, don't: end with DONE: and your last commit, and whoever set you lands it. Otherwise, when your work is committed, land it before DONE: run \`${rexcel} land ${job.id}\` (it rebases onto main and fast-forwards main, then removes the worktree). If it lands, put ` +
				"the landed commit it prints in your DONE line; if it refuses, end with FAILED: and its reason.") +
		"]"
	);
};
// Repo paths with uncommitted changes (staged, unstaged or untracked) in the main checkout (the Mac's own). An unreadable
// status is a dirty one.
const DIRTY_UNREADABLE = "(git status failed)";
const dirtyPaths = (dir) => {
	const r = sgit(dir, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=all"], { timeout: 60_000 }); // raw: a line starts with a space
	if (!r.ok) return [DIRTY_UNREADABLE];
	const parts = (r.raw ?? "").split("\0").filter(Boolean);
	const out = [];
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i];
		out.push(p.slice(3));
		if (/^[RC]/.test(p)) out.push(parts[++i]); // a rename's source follows it
	}
	return out;
};
// Land a worktree job: { ok, commit, onto, count, reason }. Records the outcome on the job (landed, or a "land" event).
// `rexcel land` is this. It never runs git in the job's worktree, nor reads history from git state a contained job can
// write (workers/safegit.ts): it refuses a repo with a replace ref, grafts, alternates or a
// shallow file (poison); the rebase is done in a fresh repo holding main's sha and the tip, fetched by sha and hashed on
// arrival; the rebased commits are fetched into the repo from there, and main fast-forwards with its objects read from
// the fresh repo only (fromClean). A contained job (gitDir: its own git dir) has its container stopped first (it went at
// close already, normally), then its tip is read from its git dir's ref file (jobRef) and fetched from its objects alone
// (fetchFromJob, through a shim the Mac makes); main's .git is written only by the Mac's git, reading the Mac's repos.
// Its original tip is fetched into the repo too (no ref names it after: the checker route's diffs read it, as a deleted
// branch's objects were). Landed, its worktree and git dir go by rmSync (unlinks a symlink, never follows it). Another
// job's worktree: dirty check by worktreeDirty (its files hashed in Node against the tip in a clean repo), rmSync and `git
// worktree prune`, its branch deleted, as before.
// The repo's own check, run on the job's tip before it lands (Tacit-style evidence, 12-05: code checks a DONE, not an
// agent). Declared in main's tree, never the job's: package.json scripts["land-check"], else land-check.sh; a repo opts in
// with a check that runs where its jobs run. A contained job's runs in its own Linux container (its code never runs on
// the Mac; so not ~/Code/log's tsc, a darwin-only binary), an uncontained one's in its worktree. { cmd?, ok, out, why? }.
const CHECK_MS = 180_000;
export const landCheck = (repo, mainSha, job) => {
	let cmd;
	try {
		cmd = JSON.parse(sgit(repo, ["show", `${mainSha}:package.json`]).out || "{}")?.scripts?.["land-check"];
	} catch {}
	if (!cmd) {
		const sh = sgit(repo, ["show", `${mainSha}:land-check.sh`]);
		if (sh.ok && sh.out.trim()) cmd = sh.out;
	}
	if (!cmd) return { ok: true, out: "" };
	const env = "PATH=node_modules/.bin:$PATH PYTHONDONTWRITEBYTECODE=1";
	const wt = realOr(job.worktree);
	let r;
	if (job.contained) {
		const name = job.contained.name;
		if (spawnSync(CONTAINER, ["inspect", name], { timeout: 30_000 }).status !== 0)
			return { cmd, ok: true, out: "", why: `check not run: container ${name} is gone` };
		r = spawnSync(CONTAINER, ["exec", "--uid", String(process.getuid()), "--gid", String(process.getgid()), "-w", wt, name, "sh", "-c", `export ${env}; ${cmd}`], { encoding: "utf8", timeout: CHECK_MS });
	} else r = spawnSync("sh", ["-c", `export ${env}; ${cmd}`], { cwd: wt, encoding: "utf8", timeout: CHECK_MS });
	const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-30).join("\n");
	if (r.error?.code === "ETIMEDOUT") return { cmd, ok: false, out, why: `the check ran over ${CHECK_MS / 1000} s` };
	return { cmd, ok: r.status === 0, out, ...(r.status !== 0 && { why: `the check failed (exit ${r.status})` }) };
};
export const landJob = (store, job, at = Date.now()) => {
	if (job.landed) return { ok: true, commit: job.landed.commit, onto: job.landed.onto, count: job.landed.count, already: true };
	// A data-repo job's land is its commit only (landData); nothing is checked out anywhere.
	if (job.data) return landData(store, job, at);
	if (!job.worktree || !job.branch || !job.repo) return { ok: false, reason: `job ${job.id} has no worktree (set without --worktree)` };
	// A worktree of a data repo or of any tree a container writes: never fast-forwarded.
	const tw = landTargetWhy(job.repo);
	if (tw) {
		const why = `not landed: ${tw}. Its branch ${job.branch} is kept; set the job again (it runs as a data-repo job now)`;
		const rec = store.read(job.id) ?? job;
		rec.events = [...(rec.events ?? []), { at, kind: "land", text: why }];
		store.write(rec);
		return { ok: false, reason: why.replace(/^not landed: /, "") };
	}
	const own = job.gitDir;
	// A job cleaned up unlanded (FAILED, stopped...) has no worktree or git dir left; its branch was
	// kept in the repo (cleaned.branchInRepo), and lands from there like any branch in the repo.
	const noWt = !!job.cleaned?.worktreeGone && !existsSync(job.worktree);
	if (noWt && !job.cleaned?.branchInRepo) return { ok: false, reason: `its worktree went at its close and its branch ${job.branch} was not kept in ${tilde(job.repo)} (${(job.cleaned?.stayed ?? []).join("; ") || "merged or gone"})` };
	let gone = false;
	let checked;
	const r = withLock(job.repo, () => {
		const { repo, worktree: wt, branch } = job;
		if (!noWt && !existsSync(wt)) return { ok: false, reason: `its worktree ${wt} is gone` };
		if (own && !existsSync(own)) return { ok: false, reason: `its git dir ${tilde(own)} is gone` };
		const planted = poison(repo);
		if (planted.length) return { ok: false, reason: poisonWhy(`land ${job.id}`, repo, planted) };
		// Main's checkout (which the fast-forward writes) holds no nested repo where a container writes, and
		// no gitlink or .gitmodules in its index or HEAD.
		const nested = checkoutWhy(repo);
		if (nested) return { ok: false, reason: `land ${job.id}: ${nested}; ${branch} is kept` };
		const onto = sgit(repo, ["symbolic-ref", "--short", "HEAD"]);
		if (!onto.ok) return { ok: false, reason: `${tilde(repo)} has no branch checked out (detached HEAD)` };
		const main = onto.out;
		if (!noWt) {
			const mainNow = refSha(repo, `refs/heads/${main}`);
			const chk = mainNow ? landCheck(repo, mainNow, job) : { ok: true, out: "" };
			checked = chk;
			if (!chk.ok) return { ok: false, reason: `${chk.why} (${chk.cmd.split("\n")[0].slice(0, 80)}); ${branch} is kept\n${chk.out}` };
		}
		// Nothing writes the job's git dir or worktree from here on.
		if (own && job.contained) removeContainer(job);
		// The branch is read at one tip, and main fast-forwards to the sha the rebase of that tip made, not to whatever the
		// branch name says by then (a contained worker can write its branch).
		const tip = own ? jobRef(own, `refs/heads/${branch}`) : refSha(repo, `refs/heads/${branch}`);
		const mainSha = refSha(repo, `refs/heads/${main}`);
		if (!tip || !mainSha) return { ok: false, reason: `cannot read ${branch}${own ? ` in ${tilde(own)}` : ""} or ${main} in ${tilde(repo)}` };
		const c = fresh(repo, own ? [mainSha] : [mainSha, tip], { bare: false, prefix: "rexcel-land-" });
		try {
			if (!c.ok) return { ok: false, reason: `fetching ${branch} (${short(tip)}) and ${main} into a clean repo failed: ${c.err}; ${branch} is kept` };
			if (own) {
				const f = fetchShas(c.dir, { gitDir: own }, [tip]);
				if (!f.ok) return { ok: false, reason: `fetching ${branch} (${short(tip)}) from its git dir failed: ${f.err}; ${branch} is kept` };
			}
			// The worktree against the tip's tree in the clean repo, hashed in Node (the job's git dir and the worktree's .git
			// file unread, no git run with the worktree as its work tree).
			const mine = noWt ? [] : (worktreeDirty(c.dir, wt, tip) ?? ["(its files unreadable)"]);
			if (mine.length) return { ok: false, reason: `uncommitted changes in the worktree: ${mine.join(", ")}; commit them first` };
			const cg = (args) => sgit(c.dir, args);
			const count = Number(cg(["rev-list", "--count", `${mainSha}..${tip}`]).out) || 0;
			let res;
			if (!count) res = { ok: true, commit: mainSha, onto: main, count: 0, tip };
			else {
				if (!cg(["checkout", "-q", "--detach", tip]).ok) return { ok: false, reason: `checking out ${short(tip)} in a clean repo failed; ${branch} is kept` };
				const rb = cg(["rebase", mainSha]);
				if (!rb.ok) {
					const files = cg(["diff", "--no-ext-diff", "--ignore-submodules=all", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean);
					return { ok: false, reason: `conflict rebasing ${branch} onto ${main}${files.length ? ` in ${files.join(", ")}` : `: ${rb.err.split("\n")[0]}`}; ${branch} is kept` };
				}
				const rebased = refSha(c.dir, "HEAD");
				if (!rebased) return { ok: false, reason: `rebasing ${branch} gave no commit; ${branch} is kept` };
				const touched = new Set(cg(["diff", "--no-ext-diff", "--name-only", "--no-renames", `${mainSha}..${rebased}`]).out.split("\n").filter(Boolean));
				const both = dirtyPaths(repo).filter((p) => touched.has(p) || p === DIRTY_UNREADABLE);
				if (both.length) return { ok: false, reason: `uncommitted changes in ${tilde(repo)} to ${both.join(", ")}, which the job changed; ${branch} is kept` };
				// Into the repo's store first (so main never names a commit the repo lacks), under a temporary ref; then the
				// fast-forward, its objects read from the clean repo alone.
				const tmp = `refs/rexcel-land/${job.id.replace(/[^\w.-]/g, "_")}`;
				const specs = [`+${rebased}:${tmp}`, ...(own ? [`+${tip}:${tmp}-tip`] : [])];
				const fe = sgit(repo, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", c.dir, ...specs], { timeout: 600_000 });
				if (!fe.ok) return { ok: false, reason: `fetching the rebased commits into ${tilde(repo)} failed: ${fe.err.split("\n").slice(-1)[0]}; ${branch} is kept` };
				try {
					const ff = fromClean(repo, c.dir, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "merge", "--ff-only", "--quiet", rebased]);
					if (!ff.ok) return { ok: false, reason: `${main} would not fast-forward: ${ff.err.split("\n")[0]}; ${branch} is kept` };
				} finally {
					sgit(repo, ["update-ref", "-d", tmp]);
					if (own) sgit(repo, ["update-ref", "-d", `${tmp}-tip`]);
				}
				// The branch follows its rebase (so `branch -d` sees it merged), unless it moved meanwhile. (A contained job's
				// branch is in its own git dir, which goes below.)
				if (!own) sgit(repo, ["update-ref", `refs/heads/${branch}`, rebased, tip]);
				res = { ok: true, commit: refSha(repo, `refs/heads/${main}`) ?? rebased, onto: main, count, tip };
			}
			// A contained job's worktree, checked again against the tip in the clean repo (its container is gone), then it
			// and the job's git dir go.
			if (own) {
				const dirtyNow = existsSync(wt) ? (worktreeDirty(c.dir, wt, tip) ?? ["(its files unreadable)"]) : [];
				res.rm = dirtyNow.length ? { ok: false, err: `uncommitted changes (${dirtyNow.slice(0, 3).join(", ")})` } : rmJobDir(wt);
				res.del = res.rm.ok ? rmJobDir(own) : { ok: false, err: "kept with its worktree" };
				gone = true;
			}
			return res;
		} finally {
			drop(c.dir);
		}
	});
	const rec = store.read(job.id) ?? job;
	if (r.ok) {
		let rm = r.rm ?? { ok: true };
		let del = r.del ?? { ok: true };
		if (!gone) {
			if (job.contained) removeContainer(job); // before its worktree, which it mounts
			// Never `git worktree remove`, which runs git status in the worktree through a .git file the job could write: its
			// files were checked (dirtyWorktree) against the tip that landed; checked again here, after the container went, then
			// the folder goes (rmSync unlinks a symlink the branch committed, never follows it) and prune drops its .git/worktrees entry.
			const dirtyNow = existsSync(job.worktree) ? dirtyWorktree(job, r.tip) : [];
			if (dirtyNow.length) rm = { ok: false, err: `uncommitted changes (${dirtyNow.slice(0, 3).join(", ")})` };
			else if (existsSync(job.worktree)) {
				try {
					rmSync(job.worktree, { recursive: true, force: true });
				} catch (e) {
					rm = { ok: false, err: String(e.message) };
				}
				const pr = sgit(job.repo, ["worktree", "prune"]);
				if (rm.ok && !pr.ok) rm = pr;
			}
			del = sgit(job.repo, ["branch", "-d", job.branch]);
		}
		const ut = untrustWorktree(job.worktree);
		if (ut.error) (rec.events ??= []).push({ at, kind: "trust", text: `trust entry not removed: ${ut.error}` });
		rec.landed = { commit: r.commit, onto: r.onto, count: r.count, tip: r.tip, at };
		const left = [!rm.ok && `worktree kept: ${rm.err.split("\n")[0]}`, !del.ok && `${own ? "git dir" : "branch"} kept: ${del.err.split("\n")[0]}`].filter(Boolean);
		if (left.length) rec.landed.left = left.join("; ");
		rec.events = [...(rec.events ?? []), { at, kind: "landed", text: `${r.count ? `landed ${r.count} commit${r.count === 1 ? "" : "s"} on ${r.onto} at ${short(r.commit)}` : `nothing to land; ${r.onto} at ${short(r.commit)}` }${checked?.cmd ? (checked.why ? `; ${checked.why}` : "; its check passed") : ""}`}];
	} else rec.events = [...(rec.events ?? []), { at, kind: "land", text: `not landed: ${r.reason}` }];
	delete r.rm;
	delete r.del;
	store.write(rec);
	// Landed, the rest of its residue goes (its scratch, container, browsers), once it is closed (a
	// job that lands itself before its DONE: at that close, by events.mjs).
	if (r.ok && rec.closed) cleanupJob(store, rec, { at });
	return r;
};
// ---- Data-repo jobs ----
// A job whose --cwd is in ~/Artifacts (workers/safegit.ts dataRootOf) is a data-repo job: no worktree, no
// git dir, nothing ever checked out. Its container (workers/contained) mounts the repo's root read-write, whole, with
// its .git covered by an empty folder (dataMounts; no subfolder is a mount source, the --cwd is only
// the working folder); it writes the files in place, so the mount decides. At set
// time the Mac hashes every file under the --cwd (safegit treeHashes) into <home>/data-jobs/<id>.json, a Mac-only file
// (no container mounts it rw; the log shell sees ~/.log read-only). When the job ends DONE (events.mjs, after its
// container went) or by `rexcel land JOB`, landData hashes again and commits what changed under its --cwd, one commit
// with Job: and Todo: trailers, through stagedGit (dataCommit). `rexcel revert JOB` (revertData) writes the commit's
// old bytes back from inside the job's own container, then commits that. While a data-repo job is open, or done and
// not yet committed, artifacts.mjs leaves the versions of files under its --cwd to that commit (heldDataDirs), so a
// job's edits are one commit, revertable as one; each write is still a new artifact version (the watcher).
export const dataJobFile = (home, id) => join(home, "data-jobs", `${id}.json`);
const folderIds = (root, rel) => {
	const ids = [];
	let p = root;
	for (const c of ["", ...rel.split("/")]) {
		if (c) p = join(p, c);
		let st;
		try {
			st = lstatSync(p);
		} catch (e) {
			return { why: `${tilde(p)}: ${e.code ?? e.message}` };
		}
		if (st.isSymbolicLink()) return { why: `${tilde(p)} is a symlink: never mounted, never followed` };
		if (!st.isDirectory()) return { why: `${tilde(p)} is not a folder` };
		ids.push(`${st.dev}:${st.ino}`);
	}
	return { ids };
};
// Whether a path is a data repo's subfolder a data-repo job may take as its --cwd: { root, rel, cwd } or { why }.
export const dataCwd = (cwd, home = homedir()) => {
	// By the path as given first (a symlink on it is then found and refused below, not resolved away), else by real path.
	const lex = resolve(cwd);
	const d =
		dataRoots(home)
			.map((r) => [r, realOr(r)])
			.flatMap(([r, rr]) => [r, rr].filter((x) => lex === x || lex.startsWith(`${x}/`)).map((x) => ({ root: rr, rel: lex === x ? "" : lex.slice(x.length + 1) })))[0] ?? dataRootOf(cwd, home);
	if (!d) return { why: `${tilde(cwd)} is not in ~/Artifacts` };
	if (!d.rel) return { why: `--cwd ${tilde(d.root)} is the data repo's top, which holds its .git: give the subfolder the job writes (e.g. ${tilde(join(d.root, "Log"))})` };
	const bad = d.rel.split("/").find(isGitName);
	if (bad) return { why: `--cwd ${tilde(cwd)}: ${bad} is never a job's folder` };
	const f = folderIds(d.root, d.rel);
	if (f.why) return { why: f.why };
	return { root: d.root, rel: d.rel, cwd: join(d.root, ...d.rel.split("/")), ids: f.ids };
};
// rexcel set for a data-repo job: the record's data and its set-time hashes. { data } | { error }.
export const makeDataJob = (job, { home = logHome() } = {}) => {
	if (job.kind !== "agent") return { error: "a data-repo job is an agent job (> …)" };
	const d = dataCwd(job.cwd ?? process.cwd());
	if (d.why) return { error: d.why };
	const h = treeHashes(d.root, d.rel);
	if (h.why) return { error: `hashing ${tilde(d.cwd)} failed: ${h.why}` };
	if ([...h.files.values()].includes("?")) return { error: `files under ${tilde(d.cwd)} changed while they were hashed: set it again` };
	const base = dataJobFile(home, job.id);
	if (existsSync(base)) return { error: `${tilde(base)} exists already` };
	mkdirSync(dirname(base), { recursive: true, mode: 0o700 });
	writeFileSync(base, JSON.stringify({ id: job.id, repo: d.root, rel: d.rel, at: Date.now(), files: Object.fromEntries(h.files) }), { flag: "wx", mode: 0o600 });
	return { data: { repo: d.root, rel: d.rel, cwd: d.cwd, ids: d.ids, base, files: h.files.size } };
};
// What workers/contained mounts for a data-repo job (jobs.mjs data-mounts): { mounts: [[mode, source, target]] } or
// { why }. The data repo's root, whole, read-write (as the Mac's threads have it), and its .git covered by
// the job's empty folder (<log home>/contained/<id>/empty) read-only. Never a subfolder: a subfolder's parent is the threads'
// to write, so it could be swapped for a symlink after any check and before the run. The --cwd is only the container's working folder. workers/contained checks every source against
// the fixed list (workers/mountlist.ts) just before the run.
export const dataMounts = (job, home = homedir(), lh = logHome()) => {
	const d = job?.data;
	if (!d?.repo || !d.cwd || !job.id) return { why: "no data-repo job" };
	const root = dataRoots(home).find((r) => realOr(r) === d.repo);
	if (!root) return { why: `${tilde(d.repo)} is not ~/Artifacts (by its physical path) now` };
	const out = [["rw", d.repo, d.repo]];
	let git = false;
	try {
		git = !!lstatSync(join(d.repo, ".git"));
	} catch {}
	if (git) out.push(["ro", join(lh, "contained", job.id, "empty"), join(d.repo, ".git")]);
	return { mounts: out };
};
// The --cwd folders artifacts.mjs leaves to a data-repo job's own commit: open, or ended DONE and not yet committed, or
// being reverted.
export const heldDataDirs = (home = logHome(), store = openStore(home)) =>
	store
		.all()
		.filter((j) => j.data?.cwd && (j.data.reverting || (!j.landed && (!j.closed || OK.has(j.outcome)))))
		.map((j) => j.data.cwd);
// A lock per job (mkdir), stale after 10 min: the close's land and a `rexcel land` never both commit (jobs-shared.mjs
// acquireDirLock: a lock let go between a waiter's mkdir and stat is tried again, never removed; a stale one is broken
// by one rename; its holder removes only its own).
const withDataLock = (home, id, fn) => {
	const lock = `${dataJobFile(home, id)}.lock`;
	mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
	const l = acquireDirLock(lock);
	if (!l.ok) return { ok: false, reason: l.busy ? `another land of job ${id} holds ${tilde(lock)}` : l.reason };
	try {
		return fn();
	} finally {
		l.release();
	}
};
const dataMessage = (job, subject, paths) => {
	const list = paths.slice(0, 40).map((p) => `- ${p}`).join("\n") + (paths.length > 40 ? `\n- and ${paths.length - 40} more` : "");
	return withJobTrailer(`${subject}\n\n${list}\n${job.todo ? `\nTodo: ${job.todo}\n` : ""}`, job.id);
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
// Land a data-repo job: its commit (see above). { ok, commit, onto, count, files } | { ok: false, reason }.
export const landData = (store, job, at = Date.now(), home = logHome()) => {
	const r = withDataLock(home, job.id, () => {
		const cur = store.read(job.id) ?? job;
		if (cur.landed) return { ok: true, commit: cur.landed.commit, onto: cur.landed.onto, count: cur.landed.count, already: true };
		if (cur.contained) removeContainer(cur); // nothing writes the --cwd as the Mac hashes it
		const ch = dataChanged(cur);
		if (ch.why) return { ok: false, reason: ch.why };
		const head = stagedGit(cur.data.repo, ["symbolic-ref", "--short", "-q", "HEAD"], { copy: "none" });
		const onto = head.status === 0 ? head.stdout.trim() : "HEAD";
		const rel = cur.data.rel;
		const c = dataCommit(cur.data.repo, ch.paths, dataMessage(cur, `${cur.name}: ${plural(ch.paths.length, "file")} in ${rel} (data-repo job ${cur.id})`, ch.paths), { expect: ch.expect });
		if (!c.ok) return { ok: false, reason: `committing ${plural(ch.paths.length, "file")} under ${tilde(cur.data.cwd)} failed: ${c.why}; nothing committed, run rexcel land ${cur.id} again` };
		return { ok: true, commit: c.commit ?? null, onto, count: c.commit ? 1 : 0, files: c.paths, left: ch.left };
	});
	const rec = store.read(job.id) ?? job;
	if (r.ok && !r.already) {
		rec.landed = { commit: r.commit, onto: r.onto, count: r.count, at, data: true, files: r.files.length, paths: r.files.slice(0, 200) };
		if (r.left?.length) rec.landed.left = r.left.map(([p, w]) => `${p}: ${w}`).join("; ").slice(0, 1000);
		const where = tilde(rec.data.cwd);
		rec.events = [...(rec.events ?? []), { at, kind: "landed", text: r.count ? `committed ${plural(r.files.length, "file")} under ${where} on ${r.onto} at ${short(r.commit)}` : `nothing to commit under ${where}` }];
		rmSync(rec.data.base, { force: true });
	} else if (!r.ok) rec.events = [...(rec.events ?? []), { at, kind: "land", text: `not committed: ${r.reason}` }];
	if (!r.already) store.write(rec);
	return r;
};
// The writer a revert runs inside the job's container (node -e, argv: the --cwd; stdin: the items): every item's file
// first checked to hold what the Mac read (sha256, or gone), then each written (temp file O_EXCL, renamed) or removed.
// In the container a symlink reaches only its mounts: the data repo (its .git an empty folder); the writer itself refuses a
// path outside the --cwd.
export const REVERT_WRITER = `const fs=require("fs"),path=require("path"),crypto=require("crypto");
const cwd=process.argv[1];const items=JSON.parse(fs.readFileSync(0,"utf8"));
const h=(b)=>crypto.createHash("sha256").update(b).digest("hex");
const cur=(f)=>{let s;try{s=fs.lstatSync(f)}catch{return null}if(!s.isFile())throw new Error(f+" is not a regular file");return h(fs.readFileSync(f))};
for(const i of items){if(typeof i.path!=="string"||!i.path.startsWith(cwd+"/")||i.path.split("/").includes(".."))throw new Error(i.path+" is not under "+cwd);if(cur(i.path)!==i.expect)throw new Error(i.path+" changed since the Mac read it")}
for(const i of items){if(i.b64===null){fs.rmSync(i.path,{force:true});continue}fs.mkdirSync(path.dirname(i.path),{recursive:true});const t=i.path+".log-revert-"+process.pid;fs.writeFileSync(t,Buffer.from(i.b64,"base64"),{flag:"wx",mode:i.exec?0o755:0o644});fs.renameSync(t,i.path)}
console.log("written "+items.length);`;
const containedScript = () => join(dirname(fileURLToPath(import.meta.url)), "contained");
const inContainer = (job, items, home) => {
	const r = spawnSync("bash", [containedScript(), join(home, "jobs", `${job.id}.json`), "--exec", "node", "-e", REVERT_WRITER, job.data.cwd], { input: JSON.stringify(items), encoding: "utf8", timeout: 300_000 });
	return r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, err: (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim().split("\n").slice(-3).join(" ") };
};
// rexcel revert JOB: undo a landed data-repo job's commit. The commit's paths (all under the --cwd) are read from the
// data repo through stagedGit; each must still hold what the commit made (else refused, naming it, unless force); the
// old bytes are written back by REVERT_WRITER in the job's container (workers/contained JOB.json --exec), then committed
// (dataCommit) with Job: and Todo: trailers. { ok, commit, files } | { ok: false, reason }.
export const revertData = (store, job, { force = false, at = Date.now(), home = logHome(), write = inContainer } = {}) => {
	if (!job.data) return { ok: false, reason: `job ${job.id} is not a data-repo job (rexcel revert is for jobs over ~/Artifacts)` };
	if (job.reverted) return { ok: true, commit: job.reverted.commit, already: true };
	const sha = job.landed?.commit;
	if (!sha) return { ok: false, reason: `job ${job.id} has no commit to revert` };
	const { repo, rel, cwd } = job.data;
	const sg = (args, o = {}) => stagedGit(repo, args, { copy: "none", ...o });
	const dt = sg(["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", "--raw", `${sha}^`, sha]);
	if (dt.status !== 0) return { ok: false, reason: `reading ${short(sha)} in ${tilde(repo)} failed: ${(dt.why ?? dt.stderr).trim()}` };
	const parts = dt.stdout.split("\0");
	const items = [];
	const changed = [];
	const zero = /^0+$/;
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMD]$/.exec(parts[i]);
		const p = parts[i + 1];
		if (!m) return { ok: false, reason: `${short(sha)}: can't read its change ${JSON.stringify(parts[i].slice(0, 60))}` };
		const [, oldMode, newMode, oldSha, newSha] = m;
		if (!p.startsWith(`${rel}/`)) return { ok: false, reason: `${short(sha)} changes ${p}, outside ${rel}: not this job's commit` };
		if (![oldMode, newMode].every((x) => ["000000", "100644", "100755"].includes(x))) return { ok: false, reason: `${p}: not a regular file in ${short(sha)}` };
		const now = readIn(repo, p);
		if (now.why) return { ok: false, reason: `${p}: ${now.why}` };
		const algo = newSha.length === 64 ? "sha256" : "sha1";
		const has = now.gone ? null : createHash(algo).update(`blob ${now.buf.length}\0`).update(now.buf).digest("hex");
		if (has !== (zero.test(newSha) ? null : newSha)) changed.push(p);
		let b64 = null;
		if (!zero.test(oldSha)) {
			const b = sg(["cat-file", "blob", oldSha], { encoding: "buffer" });
			if (b.status !== 0 || !Buffer.isBuffer(b.stdout)) return { ok: false, reason: `${p}: reading its old bytes failed` };
			b64 = b.stdout.toString("base64");
		}
		items.push({ path: join(repo, ...p.split("/")), rel: p, b64, exec: oldMode === "100755", expect: now.gone ? null : createHash("sha256").update(now.buf).digest("hex") });
	}
	if (!items.length) return { ok: false, reason: `${short(sha)} changes no file` };
	if (changed.length && !force) return { ok: false, reason: `changed since job ${job.id}'s commit: ${changed.slice(0, 6).join(", ")}${changed.length > 6 ? ` and ${changed.length - 6} more` : ""}; nothing written (rexcel revert ${job.id} --force to put the old bytes back anyway)` };
	const rec = store.read(job.id) ?? job;
	rec.data = { ...rec.data, reverting: at };
	store.write(rec);
	let res;
	try {
		const w = write(rec, items.map(({ rel: _, ...x }) => x), home);
		if (!w.ok) res = { ok: false, reason: `writing the old bytes back (in the job's container) failed: ${w.err}` };
		else {
			const c = dataCommit(repo, items.map((x) => x.rel), dataMessage(rec, `revert ${short(sha)}: ${rec.name} (data-repo job ${rec.id})\n\nThis reverts commit ${sha}.`, items.map((x) => x.rel)));
			res = c.ok ? { ok: true, commit: c.commit ?? null, files: c.paths } : { ok: false, reason: `the old bytes are back under ${tilde(cwd)}, but committing them failed: ${c.why}` };
		}
	} finally {
		const fresh = store.read(job.id) ?? rec;
		delete fresh.data.reverting;
		if (res?.ok) {
			fresh.reverted = { commit: res.commit, at, files: res.files.length, ...(force && changed.length && { forced: changed.slice(0, 50) }) };
			fresh.events = [...(fresh.events ?? []), { at, kind: "reverted", text: `reverted ${short(sha)}: ${plural(res.files.length, "file")} under ${tilde(cwd)}${res.commit ? ` at ${short(res.commit)}` : ""}` }];
		} else fresh.events = [...(fresh.events ?? []), { at, kind: "revert", text: `not reverted: ${res?.reason ?? "stopped"}` }];
		store.write(fresh);
	}
	return res;
};
// The formula a data-repo job runs: its own, cleared, with what the agent must know appended.
export const dataFormula = (formula, job) => {
	const msg = String(formula).replace(/^>\s*/, "").replace(/^\/clear\s*\|\s*/, "");
	const brief = job.brief ? ` Your brief is ${tilde(job.brief)} (read-only).` : "";
	return (
		`> /clear | ${msg} [Contained, data-repo job: you run in a container that sees ${tilde(job.data.repo)} read-write, with no .git and no git: don't commit. ` +
		`Work in ${tilde(job.data.cwd)} read-write (edit the files there in place); only what changes under it is committed. Also your brief and /scratch; no rex, rexcel, ` +
		`Keychain or the rest of the home folder. Its network reaches only ${["api.anthropic.com", ...(job.contained?.allow ?? [])].join(", ")} by HTTPS (a proxy ` +
		`refuses the rest; don't try to get around it).${brief} When your edits are done, end with DONE: and what you changed; the Mac then commits ` +
		`every file you changed under ${tilde(job.data.cwd)} as one commit (rexcel revert ${job.id} undoes it).]`
	);
};
