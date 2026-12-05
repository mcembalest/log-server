// Git as the Mac's land uses it (BRIEF-safegit, ported from round 8 of land-without-tap, 24927c9; BRIEF-safegit-2):
// never trusting git state a contained job could have written. Every git call in the land path (`rexcel land` is
// workers/jobs.mjs land: landJob) goes through git() here.
//
// The structural end of the class (BRIEF-safegit-2): a contained job never mounts any part of a repo's .git, read-write
// or read-only. It gets a git dir of its own (jobGitDir: <home>/contained/<id>/git), a bare repo the Mac makes at set
// time, before any container exists, by fetching the repo's HEAD sha into an empty repo (fresh(): the pack protocol, so
// no hardlink, alternate or shared object), with job/<id>, the repo's checked-out branch and any sibling job/ branch the
// brief names, its commits fetched from the repo only, never from the sibling's git dir (BRIEF-safegit-6: a sibling
// still working, or whose commits the repo hasn't got, refuses the set) (workers/jobs.mjs makeJobRepo); its worktree
// is a `git worktree add` of that git dir, at the usual path.
// The container mounts that git dir and the worktree read-write, and nothing of any repo (workers/contained). So
// everything in the job's git dir and worktree is the container's word, and the Mac's git never runs in either, never
// writes into either, and never reads either except three ways (the section at the end): a ref file by fs (jobRef: no
// symlink on its path), the job's objects by the pack protocol through a shim repo the Mac makes (fetchFromJob: the job's
// config, hooks, refs, logs, info/, shallow, replace refs, packed-refs and commit-graph are never read; every object is
// hashed on arrival), and rmSync when the job lands or is tidied (unlinks a symlink, never follows it). A repo's own
// .git is written only by the Mac's own git, reading the Mac's own repos: main's checkout, and the clean repos below.
//
// A gate and a land read history only in a fresh repo (fresh() below), an empty repo the Mac makes in its own temp
// folder (no container mounts it), into which `git fetch` brings only the shas the Mac read itself (main's tip from the
// repo; the job's tip from its git dir; the running server's sha). The fetch is the pack protocol, even for a local
// path: the source's upload-pack sends objects and this side's index-pack hashes every one (transfer.fsckObjects on
// too), so an object whose bytes were forged arrives under its real hash and the wanted sha is then missing: the fetch
// fails, nothing is trusted. No replace ref, graft, alternate, commit-graph, multi-pack-index, config or hook of the
// source's comes with it. landJob rebases there, fetches the result into the repo, and fast-forwards main with
// GIT_OBJECT_DIRECTORY set to the clean repo's objects (fromClean()): every file it writes comes from an object hashed
// on arrival in a folder no container sees.
//
// Defence in depth, kept from BRIEF-safegit: every call runs with the replace refs, grafts and the system config off,
// and the object-store indexes (commit-graph, multi-pack-index, bitmaps) unread, no hook, no fsmonitor, no submodule
// recursion, no transport but a local file path; and a land or a deploy is refused outright while the repo has any
// replace ref, grafts file, alternates entry or shallow file (poison(), naming it). With no container mounting a repo's
// .git, poison() should never fire: if it does, someone other than a contained job planted it.
//
// Symlinks: a job branch can commit a symlink to anywhere. Nothing here writes, deletes or checks out through one: git's
// checkout (the clean repo's rebase, main's fast-forward) writes a link as a link and never writes below a path that is
// a link (its leading-path check); the clean repo, the job's worktree and its git dir are removed with rmSync, which
// unlinks a link and never descends it, after the job's container is gone.
//
// The audit (2026-11-24, workers/contained's mounts after BRIEF-safegit-2): every path a contained job can write, and
// why no Mac-side git reads it unfetched.
//   path the container writes            how it could fool the Mac                     why no Mac-side git reads it
//   <job git dir>/config, config.worktree core.fsmonitor, gpg.program with            the Mac never runs git in the job's
//     worktrees/<name>/config.worktree    log.showSignature, include.path, aliases,     git dir or worktree: landJob rebases in
//                                         filters: run on the Mac's next git there     a clean repo; dirty checks are
//                                                                                       worktreeDirty: files hashed in Node,
//                                                                                       no git (-3); the trace of its commits
//                                                                                       (jobs.mjs reposOf) skips the worktree;
//                                                                                       the shim's upload-pack reads the shim's
//                                                                                       config, not the job's
//   <job git dir>/hooks/                  run on a Mac commit, merge, checkout there    likewise; and core.hooksPath=/dev/null
//   <job git dir>/refs/heads/job/<id>     the tip the gate checks and the land lands    read by fs only (jobRef): no symlink on
//     (and packed-refs)                   (a symlink: read a Mac file as a ref)         its path, a regular file, O_NOFOLLOW, a
//                                                                                       full sha; the gate pins the tip
//                                                                                       (REXCEL_LAND_TIP); a moved one fails
//   <job git dir>/refs/replace/*, info/   rewrite a blob, hide a commit (as in the      never read: the shim has none of its
//     grafts, shallow                     shared .git before)                          own and reads only the job's objects/;
//                                                                                       GIT_NO_REPLACE_OBJECTS, GIT_GRAFT_FILE
//   <job git dir>/objects/info/           a forged parent list / sha map                core.commitGraph, multiPackIndex,
//     commit-graph, *.midx, *.bitmap                                                    pack.useBitmaps off (SAFE_FLAGS, in the
//                                                                                       shim's upload-pack too); and index-pack
//                                                                                       hashes every object
//   <job git dir>/objects/info/           the shim's upload-pack would read objects     jobPoison refuses it, naming it, before
//     alternates, http-alternates         from a folder the container chose             any fetch (reads only, and hashed, if
//                                                                                       planted mid-fetch; landJob stops the
//                                                                                       container first)
//   <job git dir>/objects/xx/, pack/      a symlinked folder: the fetch reads (BRIEF-   jobPoison refuses a symlink there,
//     (loose objects, packs, .idx)        safegit's hole: wrote) outside; a forged      naming it; objects are only ever read
//                                         object or index                               from it, into a clean repo, hashed
//                                                                                       (fetches write the clean repo and the
//                                                                                       repo's own .git, never the job's)
//   <job git dir>/logs/ (reflogs)         a symlinked reflog: a Mac update-ref there     the Mac never runs update-ref, commit
//                                         appends a line to any file (BRIEF-safegit's   or fetch in the job's git dir; nothing
//                                         first hole)                                   reads logs/
//   <job git dir>/worktrees/<name>/,      gitdir, commondir, HEAD, index: a git run     never run there (above); the land,
//     the worktree's .git file            there follows them to a repo the container    tidy and set's undo remove the worktree
//                                         made                                          by rmSync, never `git worktree remove`
//   the worktree's files (and symlinks    a symlink out: a write through it             landed by checkout (link as link); read
//     committed or left in it)                                                          by worktreeDirty (hashes a link's
//                                                                                       target string, never follows it);
//                                                                                       removed by rmSync
//   the job git dir itself replaced?      (a mount point: the container can't swap      contained checks the record's gitDir
//                                         it; the record is the Mac's)                  is <home>/contained/<id>/git, no link
//   /scratch, the transcript folder       no git state                                  no git reads them
//   the repo's .git (any path)            -                                            not mounted, not even read-only: the
//                                                                                       container has no path to it
// Older contained jobs (set before BRIEF-safegit-2: no gitDir, their branch in the repo's .git) are landed and gated as
// before (a clean repo, poison()); workers/contained refuses to start one again. Uncontained jobs are unchanged.
//
// BRIEF-safegit-3: the Mac never runs git with a container-written folder as its work tree, cwd, GIT_DIR, index or
// object folder: a contained job's worktree and anything under it, and its own git dir (except fetchFromJob's
// pack-protocol fetch by sha into a Mac-made repo). Its checker found the last such call: worktreeDirty ran
// `git diff-files` with GIT_WORK_TREE the worktree, and for a gitlink in the tip (update-index --cacheinfo
// 160000,<sha>,sub) diff-files runs `git status` inside wt/sub, a repo the container made, whose own config (a clean
// filter, say) the -c flags don't reach. Now:
//   - worktreeDirty hashes the worktree's files in Node (lstat, no link followed, .git skipped, a gitlink's folder never
//     entered; untracked files dirty except under node_modules, dist… and .DS_Store) against `ls-tree -r` of the tip
//     in a clean repo;
//   - git() refuses a cwd, GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY or GIT_COMMON_DIR under
//     worktreeRoot() or <home>/contained/ (sealed()), except makeJobRepo at set time (unsealed: no container yet) and
//     the commit hook (jobs.mjs trailer: it runs only inside a git already running there, an uncontained job's);
//   - defence in depth on every git the Mac runs: SAFE_FLAGS/SAFE_ENV here (HARD_FLAGS/hardEnv for callers outside):
//     core.fsmonitor=false, core.hooksPath=/dev/null, diff.external=, core.pager=cat, submodule.recurse=false,
//     core.attributesFile=/dev/null, GIT_ATTR_NOSYSTEM, GIT_CONFIG_NOSYSTEM. Here, also no global config at all
//     (GIT_CONFIG_GLOBAL=/dev/null; identity passed back as -c user.name/email), and every filter.<n> and diff.<n>
//     driver the repo's own config names is blanked (scrub()). --no-ext-diff, --no-textconv and
//     --ignore-submodules=all go on the commands that look at a work tree or print a diff (HARD_FLAGS uses
//     diff.ignoreSubmodules=all instead).
//
// Every Mac-side git call (2026-11-24): where it runs, its work tree, and what makes it safe.
//   caller                                  cwd / GIT_DIR                     work tree                 notes
//   safegit git(), gitOut()                 as below                          -                         refuses sealed()
//   safegit fresh, fetchShas, fetchPack     a temp clean repo (the job's git  none (bare), or the temp  init + fetch by sha; makeJobRepo's
//                                           dir at set time: unsealed)        repo's own                seeding is the only unsealed use
//   safegit fetchFromJob                    a temp shim; its upload-pack's    none                      the one read of a job's git dir:
//                                           GIT_OBJECT_DIRECTORY is the job's                           objects only, pack protocol, hashed;
//                                           objects/                                                    its own job's (land, gates, tidy,
//                                                                                                       dirty), never at set time
//   safegit worktreeDirty, dirtyAgainst     a temp clean repo (ls-tree,       none: Node reads the      BRIEF-safegit-3's fix
//                                           rev-parse)                        worktree
//   safegit commonDir, refSha, mainBranch,  the repo (main checkout, Mac's)   its own                   refs and .git reads
//     poison
//   safegit fromClean                       the repo; objects the clean's     main's checkout           landJob's merge --ff-only
//   safegit IDENTITY, scrub                 none (~/.gitconfig); the call's   -                         config reads
//   jobs.mjs uncommitted, partlyRun         Node for a job's worktree;        that folder (refused      at close (events.mjs), rexcel jobs
//     (events.mjs close, jobs.mjs ls)       status in any other cwd           when sealed)
//   jobs.mjs makeWorktree                   job.cwd (toplevel; refused when   -; `worktree add` from    rexcel set
//                                           sealed), the repo                 the repo (uncontained)
//   jobs.mjs makeJobRepo                    the job's git dir (unsealed)      `worktree add` makes it   at set time, before any container
//   jobs.mjs unmakeWorktree                 the repo (prune, branch -D)       none: rmSync              rexcel set's undo
//   jobs.mjs withLock, dirtyPaths           the repo                          main's checkout           status --ignore-submodules=all
//   jobs.mjs landJob                        the repo; a temp clean repo       main's; the clean repo's  rexcel land; the job's worktree only
//                                           (checkout, rebase, diff)                                    by worktreeDirty, removed by rmSync
//   jobs.mjs tidyWorktrees, tidyOwn         the repo; a temp clean repo       none: rmSync, prune       rexcel tidy (never worktree remove)
//   jobs.mjs toplevel, reposOf, commitsOf,  job.repo, job.cwd, the brief's    -                         refused when sealed (the worktree
//     installHook, why                      folder, why's repo                                          and git dir are never asked)
//   jobs.mjs trailer (the commit hook)      the committing repo (unsealed)    -                         an uncontained job's commit only
//   jobs.mjs toplevel (CLI)                 rexcel set --contained's --cwd    -                         refused when sealed
//   events.mjs tipOf                        j.repo via gitOut (a contained    -                         a checker's pinned tip
//                                           job's tip: jobRef, no git)
//   rexcel                                  only set --contained's check      -                         land, tidy, jobs, why and unmake are
//                                           (jobs.mjs toplevel)                                         jobs.mjs
//   workers/contained                       none                              -                         mounts only
//   workers/web-build.sh                    log's checkout; a Mac temp        the temp worktree of a    hardened sgit()
//                                           worktree of main's sha            landed sha
//   memory.mjs, artifacts.mjs (commits)     the staging tree                  the same                  -5: stagedGitAsync
//   artifacts.mjs commitWriter, inRepo      a data repo's file: stagedGit;    -                         refused when sealed, in another
//                                           else the file's folder                                      writable root (inWritable) or by
//                                                                                                       repoGuard; HARD_FLAGS
//   todos.mjs, backup.mjs                   a data repo: stagedGit(Async)     -                         HARD_FLAGS; another writable root:
//                                           (history only); else ~/Code/*,                              no git (todos); the rest read-only
//                                           ~/Work/*                                                    to every container
//   jobs.mjs landJob                        the repo                          main's checkout           checkoutWhy (-4): no .git in a part
//                                                                                                       of it a container writes (none, -8);
//                                                                                                       landTargetWhy (-9): never a data repo
//                                                                                                       or a tree a container writes
//   jobs.mjs landData, revertData (-9)      the staging tree (dataCommit:     the Mac-only staging      a data-repo job's one commit; the tree
//                                           stagedGit); none for the hashes   tree                      only hashed in Node (treeHashes) and
//                                                                                                       copied by readIn; a revert's writes
//                                                                                                       are the job's container's, not the Mac's
//   replan/migrate.sh                       the user's repos (one-off, by hand)    their own                 hardened git()
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsc, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { logHome, worktreeRoot } from "../places.mjs";

// The environment of every call: replace refs and grafts off, no system config, never a prompt; and none of the GIT_*
// variables that redirect a repo, its objects or its config (GIT_DIR, GIT_OBJECT_DIRECTORY, GIT_CONFIG_PARAMETERS…)
// inherited from whoever ran this. Identity (GIT_AUTHOR_*, GIT_COMMITTER_*) is kept for the land's rebase.
// BRIEF-safegit-3: and no global config (GIT_CONFIG_GLOBAL=/dev/null: no filter, textconv, diff or merge driver,
// pager, editor or credential helper of ~/.gitconfig's applies; identity comes back as -c user.name/email, IDENTITY),
// no system attributes (GIT_ATTR_NOSYSTEM).
export const SAFE_ENV = Object.freeze({
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_GRAFT_FILE: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
});
export const safeEnv = (extra = {}) => {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") || /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$/.test(k)) env[k] = v;
	return { ...env, ...SAFE_ENV, ...extra };
};
// Config that no repo's own config can turn back on (command-line -c wins).
export const SAFE_FLAGS = Object.freeze([
	"-c", "core.useReplaceRefs=false",
	"-c", "core.commitGraph=false",
	"-c", "core.multiPackIndex=false",
	"-c", "pack.useBitmaps=false",
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "protocol.allow=never",
	"-c", "protocol.file.allow=always",
	"-c", "transfer.fsckObjects=true",
	"-c", "core.sshCommand=false",
	"-c", "submodule.recurse=false",
	"-c", "diff.external=",
	"-c", "core.pager=cat",
	"-c", "core.attributesFile=/dev/null",
	"-c", "advice.graftFileDeprecated=false",
]);
// The defence-in-depth flags of BRIEF-safegit-3 for git the Mac runs outside this file (memory.mjs, artifacts.mjs,
// todos.mjs, events.mjs, backup.mjs, log.mjs): the same, less the ones only
// a fetch needs. Callers add --no-ext-diff and --ignore-submodules=all on the commands that take them (status, diff,
// diff-files, log -p, show); hardEnv() is their environment (no system attributes; global config kept, for identity).
export const HARD_FLAGS = Object.freeze([
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "diff.external=",
	"-c", "core.pager=cat",
	"-c", "submodule.recurse=false",
	"-c", "core.attributesFile=/dev/null",
	"-c", "diff.ignoreSubmodules=all", // status, diff and commit's summary never run git in a nested repo
	"-c", "protocol.file.allow=never", // BRIEF-safegit-4: no transport at all (none of these callers fetches)
	"-c", "core.sshCommand=false",
	"-c", "log.showSignature=false", // no gpg.program on log or show
]);
export const hardEnv = (env = process.env) => ({ ...env, GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });

// ---- Trees a container writes (BRIEF-safegit-4) ----
// Data-repo jobs write ~/Artifacts (everything but their top .git, an empty read-only mount), and the Mac
// runs git over them (memory.mjs and artifacts.mjs commits, todos.mjs and backup.mjs history). (Log's own contained
// shell, since removed, wrote them too.) Its checker (job 20261124-095301-.00) found the hole: a nested repo the shell made there
// (sub/.git, a folder or a gitdir file) has a config of its own, and a status or diff that looks inside it (git -C <data repo>
// add sub, then status --ignore-submodules=none, or a .gitmodules with ignore = none, either of which beats
// diff.ignoreSubmodules=all) runs a git there whose config names a clean filter: run on the Mac. The class: no Mac git
// over such a tree reads config, attributes drivers, hooks or anything else from a place the container can write. So:
//   - treeWhy() refuses the tree while any .git (folder, file or link, by any spelling the Mac's case-insensitive,
//     normalising disk takes for .git) is below its top, or a .gitmodules is anywhere in it, or its index or HEAD has a
//     gitlink (mode 160000) or a .gitmodules. -5: only checkoutWhy (the gates and the land, for a data repo) still uses
//     it; every Mac git over a data repo runs on the staging tree instead (stagedGit, below), since checking a tree and
//     then letting git read it is a race by construction (-5's checker staged a gitlink between the two).
//   - HARD_FLAGS adds protocol.file.allow=never, core.sshCommand=false and log.showSignature=false (no transport, no
//     gpg on log or show).
// Drivers (filter.<n>.clean/smudge/process, diff.<n>.textconv/command, merge.<n>.driver) and every other program a git
// config can name come only from Mac files: the top repo's .git/config, the -c flags and (-5, staged git) the stage's own
// global config, which holds identity and excludesFile only. The top .git of ~/Artifacts is covered by an
// empty read-only folder in a data-repo job (BRIEF-safegit-10: jobs.mjs
// dataMounts), and no container mounts the home folder itself. The staging
// tree never holds a .git, .gitmodules or .gitattributes, so no nested repo's config and no attribute of the
// container's is ever read.
//
// Every Mac git on a container-writable tree: memory.mjs, artifacts.mjs
// (versionCommits; commitWriter and inRepo for a data repo's file), todos.mjs and backup.mjs on ~/Artifacts:
// stagedGit(Async). jobs.mjs landJob (main's checkout, checkoutWhy, before the fast-forward writes it).
// (Long-term memory was a data repo too until BRIEF-memory-rows.md made it rows of log.sqlite.)
export const dataRoots = (home = homedir()) => [join(home, "Artifacts")];
// Every folder a container can write (workers/contained: a job's worktree and git dir, a data-repo job's data repo; and
// the folders log's former contained shell wrote, kept: a superset). A superset is safe: it only refuses more. BRIEF-safegit-8: no longer ~/Code/log/briefs (nor
// ~/Work/log/briefs, the same folder): briefs live in ~/Workers/briefs, and no folder of a code repo's checkout is
// container-writable (the mount lint, workers/mountlint-check.mjs, holds every container kind's mounts to that).
export const writableRoots = (home = homedir()) =>
	[
		...dataRoots(home),
		join(home, "Ref"),
		join(home, "Workers"),
		join(logHome(), "media"),
		join(logHome(), "usage"),
		join(logHome(), "shell", "scratch"),
	].map((p) => real(resolve(p)));
const under = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
// BRIEF-safegit-5: the data repo p is in ({ root, rel }: rel "/"-separated, "" at the top), by real path; else undefined.
export const dataRootOf = (p, home = homedir()) => {
	const r = real(resolve(p));
	for (const d of dataRoots(home).map((x) => real(resolve(x)))) if (under(r, d)) return { root: d, rel: r === d ? "" : r.slice(d.length + 1).split(sep).join("/") };
};
// Whether p (by real path) is in a folder some container writes.
export const inWritable = (p, home = homedir()) => {
	const r = real(resolve(p));
	return writableRoots(home).some((w) => under(r, w));
};

// The names the Mac's disk (APFS, case-insensitive, normalisation-insensitive; and HFS+'s ignorable code points, which
// git's own core.protectHFS check strips) opens as .git or .gitmodules.
const IGNORABLE = /[​-‏‪-‮⁪-⁯﻿]/g;
const gitName = (n) => n.normalize("NFC").replace(IGNORABLE, "").toLowerCase();
// Whether the Mac's disk opens the name n as .git, .gitmodules or .gitattributes (BRIEF-safegit-9: never mounted, never committed).
export const isGitName = (n) => [".git", ".gitmodules", ".gitattributes"].includes(gitName(String(n)));
// What below root makes a git there read a config the container wrote: [relative path, why] pairs, or { why } when the
// walk itself fails (an unreadable folder could hide one; more than limit entries is too many to check).
//   own: root's own top .git is the Mac's (a data repo); false for a folder inside a repo (none since BRIEF-safegit-8).
export const nestedGit = (root, { limit = 400_000, own = true } = {}) => {
	const found = [];
	let seen = 0;
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop();
		let ents;
		try {
			ents = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
		} catch (e) {
			if (!rel && e.code === "ENOENT") return { found };
			return { why: `cannot read ${rel || root} (${e.code ?? e.message}), so cannot tell it holds no nested repo` };
		}
		for (const e of ents) {
			if (++seen > limit) return { why: `more than ${limit} entries below ${root}: too many to check for a nested repo` };
			const r = rel ? `${rel}/${e.name}` : e.name;
			const n = gitName(e.name);
			if (n === ".git") {
				if (!(own && !rel && e.name === ".git" && e.isDirectory())) found.push([r, "a nested repo's .git"]);
				continue;
			}
			if (n === ".gitmodules") found.push([r, "a .gitmodules"]);
			if (e.isDirectory()) stack.push(r);
		}
	}
	return { found };
};
// Gitlinks and .gitmodules in a repo's index and HEAD: [path, why] pairs, or { why } when they can't be read.
const hardGit = (root, args) =>
	spawnSync("git", [...HARD_FLAGS, "-C", root, ...args], { encoding: "utf8", env: { ...hardEnv(), GIT_CEILING_DIRECTORIES: dirname(root) }, cwd: "/", timeout: 60_000, maxBuffer: 256 << 20 });
const linksIn = (out, where) => {
	const found = [];
	for (const ent of out.split("\0")) {
		const tab = ent.indexOf("\t");
		if (tab < 0) continue;
		const [mode] = ent.slice(0, tab).split(" ");
		const path = ent.slice(tab + 1);
		if (mode === "160000") found.push([path, `a gitlink in ${where}`]);
		else if (gitName(path.split("/").pop()) === ".gitmodules") found.push([path, `a .gitmodules in ${where}`]);
	}
	return found;
};
export const gitlinks = (root) => {
	const idx = hardGit(root, ["ls-files", "-s", "-z"]);
	if (idx.status !== 0) return { why: `cannot read the index of ${root}: ${(idx.stderr ?? "").trim() || idx.error?.message}` };
	const found = linksIn(idx.stdout, "the index");
	if (hardGit(root, ["rev-parse", "-q", "--verify", "HEAD^{tree}"]).status === 0) {
		const head = hardGit(root, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]);
		if (head.status !== 0) return { why: `cannot read HEAD of ${root}: ${(head.stderr ?? "").trim()}` };
		found.push(...linksIn(head.stdout, "HEAD"));
	}
	return { found };
};
// undefined when the Mac's git may run over root, else why not (naming what was found). root: a repo's top (its own .git
// a real folder, the Mac's). Every folder below is walked.
export const treeWhy = (root, opts = {}) => {
	const top = resolve(root);
	try {
		if (!lstatSync(join(top, ".git")).isDirectory()) return `${top}/.git is not a folder: the Mac runs git only in a repo whose .git it made`;
	} catch {
		return `${top} has no .git of its own`;
	}
	const walk = nestedGit(top, opts);
	if (walk.why) return `refused: ${walk.why}`;
	const links = gitlinks(top);
	if (links.why) return `refused: ${links.why}`;
	return refusal(top, [...walk.found, ...links.found]);
};
const refusal = (top, all) =>
	!all.length
		? undefined
		: `refused: ${top} has ${all.slice(0, 6).map(([p, w]) => `${w} (${p})`).join("; ")}${all.length > 6 ? `; and ${all.length - 6} more` : ""}. ` +
		"A nested repo or submodule there has a config the container can write, which git would read (filters, textconv, fsmonitor run on the Mac); " +
		"no Mac git runs over the tree until it is gone (BRIEF-safegit-4). The user removes it or moves it out.";
// A code repo's checkout (gates.mjs landCheck, deployCheck; jobs.mjs landJob before main's fast-forward): no container
// writes it except the folders of it under writableRoots() (none since BRIEF-safegit-8; was ~/Code/log/briefs), so those are walked (every .git there is
// nested). The rest of the checkout is the Mac's: not walked (Claude Code's own worktrees, node_modules' git deps would
// refuse every land for nothing). A gitlink or .gitmodules in its index or HEAD (a job may land one) is
// not refused here: git looks inside a gitlink only when a .git is in its folder, which outside the walked parts only the
// Mac can make (and status, diff and log here take --ignore-submodules=all, which beats a .gitmodules). A checkout that
// is itself in a writable root is a data repo (treeWhy) or refused.
export const checkoutWhy = (repo, home = homedir()) => {
	const top = real(resolve(repo));
	if (dataRoots(home).some((d) => real(resolve(d)) === top)) return treeWhy(top);
	const roots = writableRoots(home);
	const w = roots.find((r) => under(top, r));
	if (w) return `refused: ${top} is in ${w}, which a container writes; the Mac runs no git there (BRIEF-safegit-4)`;
	const found = [];
	for (const part of roots.filter((r) => under(r, top))) {
		const n = nestedGit(part, { own: false });
		if (n.why) return `refused: ${n.why}`;
		found.push(...n.found.map(([p, why]) => [`${part.slice(top.length + 1)}/${p}`, why]));
	}
	return refusal(top, found);
};
// For a history-only git started in folder cwd (artifacts.mjs commitWriter, inRepo: log, show, rev-parse; no work tree
// read): the repo git would find there, walking up as git does (lstat of <dir>/.git, which the disk matches as git's own
// open does). undefined when it may run, else why not: a repo found at or below a writable root is the container's,
// except a data repo's top, whose .git is the Mac's (a nested repo below it is found first, on the way up). Git that
// reads the work tree (add, status, diff, commit) runs treeWhy on the whole tree instead.
export const repoGuard = (cwd, home = homedir()) => {
	let d = real(resolve(cwd));
	for (;;) {
		let hit = false;
		try {
			lstatSync(join(d, ".git"));
			hit = true;
		} catch {}
		if (hit) {
			const data = dataRoots(home).map((p) => real(resolve(p)));
			if (data.includes(d)) return undefined;
			const w = writableRoots(home).find((r) => under(d, r));
			return w ? `refused: ${d}/.git is in ${w}, which a container writes; the Mac runs no git there (BRIEF-safegit-4)` : undefined;
		}
		const up = dirname(d);
		if (up === d) return undefined;
		d = up;
	}
};

// ---- The staging tree (BRIEF-safegit-5): the Mac's git never reads a tree a container can write ----
// safegit-4 checked the tree (treeWhy), then let git read it: a race by construction. Its checker (contained Opus, job
// 20261124-111148-.110) flipped sub/.git into the old memory repo between the check and the git, staged a gitlink to the log shell's
// own repo (2 tries in the old memory repo, 7 into ~/Code/log main), and a later plain `git status` ran that repo's clean filter on
// the Mac. So no check: a copy. Git on the Mac never has a container-writable folder as its work tree, its git dir or
// any path it reads (Log 17437). stagedGit() is the one way the Mac runs git over ~/Artifacts (and the doc
// commits to ~/Code/log, whose briefs/ the log shell wrote until BRIEF-safegit-8):
//   - Node copies the files git needs from the data tree into a staging tree of the Mac's own, stageRoot()/<repo>/tree
//     (~/.log/gitstage: no container mounts it; stageGuard() refuses to run if any container mount writes it), then runs
//     git --git-dir=<repo>/.git --work-tree=<stage> (-7: for a data repo, --git-dir=<stage>/git, a git dir of Node's
//     copies of the repo's objects, refs, HEAD and index: syncIn/syncOut below) with HARD_FLAGS, GIT_CONFIG_GLOBAL a Mac-only file holding only
//     identity and core.excludesFile (stageConfig()), GIT_CONFIG_NOSYSTEM, GIT_NO_REPLACE_OBJECTS, GIT_ATTR_NOSYSTEM
//     and core.attributesFile=/dev/null. Git's cwd is the staging tree. <repo>/.git must be a real folder the Mac made
//     (the data repos' .git is never mounted writable; ~/Code/log's is read-only to every container).
//   - A copy (copyIn): every folder on the path lstat()ed (a real folder, no symlink), the file opened O_NOFOLLOW|
//     O_NONBLOCK, fstat()ed (a regular file, at most STAGE_MAX_FILE), read, and the path lstat()ed again: every folder
//     the same dev/ino, the file the same dev/ino as the open one (so a folder swapped for a symlink and back while it
//     was open is caught: the open file is then not the one at the path). A symlink, folder, fifo or device is refused,
//     and so is any name the Mac's disk opens as .git, .gitmodules or .gitattributes. The copy is written to the stage
//     (temp file, rename) and hashed as a git blob; after an add, the index must hold exactly that blob (verifyBlobs).
//   - What is copied: add and commit -- PATH… the named paths; commit -am the tracked set, read from the Mac-only index
//     (ls-files -s), a tracked path now a symlink or folder refused (a tracked symlink still one is mirrored by its
//     link text, never followed); status and diff the tracked set (unchanged files skipped by their lstat key) plus
//     every other regular file below (no .git entered) as an empty placeholder (status names it; git never needs its
//     bytes), up to STAGE_MAX_UNTRACKED; log, show, rev-parse, bundle and the other history verbs nothing.
//   - The index and HEAD: a gitlink (mode 160000) or an entry for .gitmodules or .gitattributes refuses the call, before
//     and (add, commit) after it; one an add made is taken back out (reset), never committed.
// A .git in the staging tree can't exist (nothing named .git is ever copied), so git never finds a nested repo there and
// a gitlink can't be staged; no .gitattributes is copied, so no filter or textconv is ever picked; and every config git
// reads is the Mac's: <repo>/.git/config, stageConfig() and the -c flags.
export const STAGE_MAX_FILE = 64 << 20;
export const STAGE_MAX_UNTRACKED = 50_000;
export const STAGE_MAX_WALK = 400_000;
export const stageRoot = (home = logHome()) => join(real(resolve(home)), "gitstage");
const REFUSED_NAMES = new Set([".git", ".gitmodules", ".gitattributes"]);
// Why the staging root can't be used, or undefined: it (or a folder above it) is one a container writes, or it holds
// one (writableRoots; workers/contained: a job's worktree and git dir, <home>/contained). extra: more writable paths to
// check.
export const stageGuard = (root = stageRoot(), extra = [], home = homedir()) => {
	const r = real(resolve(root));
	const writable = [...writableRoots(home), ...sealedRoots(), ...extra.map((p) => real(resolve(p)))];
	const hit = writable.find((w) => under(r, w) || under(w, r));
	if (hit) return `refused: the git staging tree ${r} is in or holds ${hit}, which a container writes (BRIEF-safegit-5: it must be the Mac's alone)`;
};
// GIT_CONFIG_GLOBAL for staged git: a Mac-only file with identity and core.excludesFile, read from ~/.gitconfig alone.
const cfgQuote = (v) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
export const stageConfig = (root = stageRoot()) => {
	const want = new Map();
	const ident = IDENTITY();
	for (let i = 1; i < ident.length; i += 2) {
		const eq = ident[i].indexOf("=");
		const v = ident[i].slice(eq + 1);
		if (!/[\n\r\0]/.test(v)) want.set(ident[i].slice(0, eq), v);
	}
	const sec = (s) => [...want].filter(([k]) => k.startsWith(`${s}.`)).map(([k, v]) => `\t${k.slice(s.length + 1)} = ${cfgQuote(v)}\n`).join("");
	const body = `# Written by workers/safegit.mjs stageConfig (BRIEF-safegit-5): identity and excludesFile only.\n[user]\n${sec("user")}[core]\n${sec("core")}`;
	const p = join(root, "gitconfig");
	let have;
	try {
		have = readFileSync(p, "utf8");
	} catch {}
	if (have !== body) {
		mkdirSync(root, { recursive: true, mode: 0o700 });
		writeFileSync(`${p}.tmp`, body, { mode: 0o600 });
		renameSync(`${p}.tmp`, p);
	}
	return p;
};
// The staging folder of a repo: <root>/<name>-<hash of its path>.
const stageOf = (repo, root) => join(root, `${repo.split(sep).pop().replace(/[^\w.-]/g, "_")}-${createHash("sha256").update(repo).digest("hex").slice(0, 10)}`);
// The repo's own git dir, which only the Mac writes: a real folder, not in a container-writable place (except a data
// repo's top .git, a read-only mount), not sealed.
const gitDirOf = (repo, home) => {
	const gd = join(repo, ".git");
	let st;
	try {
		st = lstatSync(gd);
	} catch {
		return { why: `${repo} has no .git of its own` };
	}
	if (!st.isDirectory()) return { why: `${gd} is not a folder: the Mac runs git only with a git dir it made` };
	if (real(gd) !== gd) return { why: `${gd} resolves elsewhere` };
	if (sealed(gd)) return { why: `${gd} is in a contained job's folders` };
	const data = dataRoots(home).map((d) => real(resolve(d)));
	if (!data.includes(repo)) {
		const w = writableRoots(home).find((r) => under(gd, r));
		if (w) return { why: `${gd} is in ${w}, which a container writes` };
	}
	return { gd };
};
const blobId = (buf, algo) => createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest("hex");
// rel split into checked parts, or { why }.
const relParts = (rel) => {
	if (typeof rel !== "string" || !rel || rel.startsWith("/") || /[\0\r\n]/.test(rel)) return { why: `${JSON.stringify(rel)}: not a path inside the repo` };
	const parts = rel.split("/").filter((c) => c !== "" && c !== ".");
	if (!parts.length || parts.includes("..")) return { why: `${rel}: not a path inside the repo` };
	const bad = parts.find((c) => REFUSED_NAMES.has(gitName(c)));
	if (bad) return { why: `${rel}: ${bad} is never copied into git's view (a .git, .gitmodules or .gitattributes is the container's word)` };
	return { parts };
};
const keyOf = (st) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}`;
// Each folder on the path from repo down to parts[0..n-1]: lstat, a real folder. [dev:ino…] or { why } / { gone }.
const chain = (repo, parts) => {
	const ids = [];
	for (let i = 1; i < parts.length; i++) {
		const p = join(repo, ...parts.slice(0, i));
		let st;
		try {
			st = lstatSync(p);
		} catch (e) {
			if (e.code === "ENOENT" || e.code === "ENOTDIR") return { gone: true };
			return { why: `${p}: ${e.code ?? e.message}` };
		}
		if (st.isSymbolicLink()) return { why: `${p} is a symlink: never followed` };
		if (!st.isDirectory()) return { gone: true };
		ids.push(`${st.dev}:${st.ino}`);
	}
	return { ids };
};
// Read repo/rel by the rules above: { buf, exec, key } (a regular file), { link } (a symlink, only when links: its text),
// { gone } (not there), or { why }.
export const readIn = (repo, rel, { links = false, max = STAGE_MAX_FILE } = {}) => {
	const rp = relParts(rel);
	if (rp.why) return rp;
	const { parts } = rp;
	const full = join(repo, ...parts);
	const before = chain(repo, parts);
	if (!before.ids) return before;
	let st0;
	try {
		st0 = lstatSync(full);
	} catch (e) {
		if (e.code === "ENOENT" || e.code === "ENOTDIR") return { gone: true };
		return { why: `${full}: ${e.code ?? e.message}` };
	}
	if (st0.isSymbolicLink()) {
		if (!links) return { why: `${rel} is a symlink: refused (only a regular file is copied)` };
		let link;
		try {
			link = readlinkSync(full);
		} catch (e) {
			return { why: `${full}: ${e.code ?? e.message}` };
		}
		const st1 = lstatSync(full, { throwIfNoEntry: false });
		const after = chain(repo, parts);
		if (!st1 || keyOf(st1) !== keyOf(st0) || after.ids?.join() !== before.ids.join()) return { why: `${rel} changed while it was read` };
		return { link, key: keyOf(st0) };
	}
	if (st0.isDirectory()) return { why: `${rel} is a folder: refused (name the files)` };
	if (!st0.isFile()) return { why: `${rel} is not a regular file (a fifo, socket or device): refused` };
	let fd;
	try {
		fd = openSync(full, fsc.O_RDONLY | fsc.O_NOFOLLOW | (fsc.O_NONBLOCK ?? 0));
	} catch (e) {
		if (e.code === "ELOOP" || e.code === "EMLINK") return { why: `${rel} is a symlink: refused (O_NOFOLLOW)` };
		if (e.code === "ENOENT") return { gone: true };
		return { why: `${full}: ${e.code ?? e.message}` };
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return { why: `${rel} is not a regular file: refused` };
		if (st.size > max) return { why: `${rel} is ${st.size} bytes, more than the ${max} a staged copy takes` };
		const chunks = [];
		let total = 0;
		const b = Buffer.allocUnsafe(1 << 20);
		for (;;) {
			const n = readSync(fd, b, 0, b.length, null);
			if (!n) break;
			total += n;
			if (total > max) return { why: `${rel} grew past ${max} bytes while it was read` };
			chunks.push(Buffer.from(b.subarray(0, n)));
		}
		const after = chain(repo, parts);
		const st1 = lstatSync(full, { throwIfNoEntry: false });
		if (!after.ids || after.ids.join() !== before.ids.join() || !st1 || !st1.isFile() || st1.dev !== st.dev || st1.ino !== st.ino)
			return { why: `${rel} changed while it was read (a folder or the file swapped): refused` };
		return { buf: Buffer.concat(chunks, total), exec: (st.mode & 0o111) !== 0, key: keyOf(st1) };
	} finally {
		closeSync(fd);
	}
};
// The stage side (the Mac's alone): make the folders down to rel (a file in the way goes), then put what().
const stagePut = (tree, rel, put) => {
	const parts = rel.split("/").filter((c) => c && c !== ".");
	let d = tree;
	for (const c of parts.slice(0, -1)) {
		d = join(d, c);
		const st = lstatSync(d, { throwIfNoEntry: false });
		if (st && !st.isDirectory()) rmSync(d, { force: true });
		if (!st || !st.isDirectory()) mkdirSync(d);
	}
	const p = join(tree, ...parts);
	const st = lstatSync(p, { throwIfNoEntry: false });
	if (st && (st.isDirectory() || st.isSymbolicLink())) rmSync(p, { recursive: true, force: true });
	put(p);
};
const stageWrite = (tree, rel, buf, exec) =>
	stagePut(tree, rel, (p) => {
		const st = lstatSync(p, { throwIfNoEntry: false });
		const mode = exec ? 0o755 : 0o644;
		if (st?.isFile() && st.size === buf.length && (st.mode & 0o777) === mode && readFileSync(p).equals(buf)) return; // unchanged: git's stat cache holds
		writeFileSync(`${p}.safegit-tmp`, buf, { mode });
		renameSync(`${p}.safegit-tmp`, p);
	});
const stageLink = (tree, rel, link) =>
	stagePut(tree, rel, (p) => {
		const st = lstatSync(p, { throwIfNoEntry: false });
		if (st?.isSymbolicLink() && readlinkSync(p) === link) return;
		rmSync(p, { force: true });
		symlinkSync(link, p);
	});
const stageDrop = (tree, rel) => rmSync(join(tree, ...rel.split("/").filter((c) => c && c !== ".")), { recursive: true, force: true });
// Index entries (from the Mac-only index): [{ mode, sha, path }] or { why }.
const indexOf = (run) => {
	const r = run(["ls-files", "-s", "-z"]);
	if (r.status !== 0) return { why: `cannot read the index: ${(r.stderr ?? "").trim() || r.error?.message}` };
	const out = [];
	for (const rec of r.stdout.split("\0")) {
		if (!rec) continue;
		const m = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(rec);
		if (!m) return { why: `cannot read index entry ${JSON.stringify(rec.slice(0, 80))}` };
		out.push({ mode: m[1], sha: m[2], stage: m[3], path: m[4] });
	}
	return { entries: out };
};
const badEntries = (entries, where) =>
	entries.flatMap((e) => {
		if (e.mode === "160000") return [[e.path, `a gitlink in ${where}`]];
		const n = gitName(e.path.split("/").pop());
		return n === ".gitmodules" || n === ".gitattributes" ? [[e.path, `a ${n} in ${where}`]] : [];
	});
const linksWhy = (run, top) => {
	const ix = indexOf(run);
	if (ix.why) return `refused: ${ix.why}`;
	const found = badEntries(ix.entries, "the index");
	if (run(["rev-parse", "-q", "--verify", "HEAD^{tree}"]).status === 0) {
		const h = run(["ls-tree", "-r", "-z", "--full-tree", "HEAD"]);
		if (h.status !== 0) return `refused: cannot read HEAD: ${(h.stderr ?? "").trim()}`;
		found.push(...badEntries(h.stdout.split("\0").filter(Boolean).map((l) => {
			const tab = l.indexOf("\t");
			const [mode, , sha] = l.slice(0, tab).split(" ");
			return { mode, sha, path: l.slice(tab + 1) };
		}), "HEAD"));
	}
	return found.length ? stageRefusal(top, found) : undefined;
};
const stageRefusal = (top, all) =>
	`refused: ${top} has ${all.slice(0, 6).map(([p, w]) => `${w} (${p})`).join("; ")}${all.length > 6 ? `; and ${all.length - 6} more` : ""}. ` +
	"A submodule or attributes entry would have git read what the container wrote (BRIEF-safegit-5); the user removes it from the index (git rm --cached) and commits.";
// Writing calls (a copy, or a commit) take the stage's lock: in this process a queue (stagedGitAsync), across processes
// (the server, backup) a mkdir lock, stale after 10 minutes. History-only calls (log, show, rev-parse,
// merge-base, bundle, diff --cached…) read only the Mac's .git and take none.
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const tryLock = (dir) => {
	const l = join(dir, "lock");
	try {
		mkdirSync(l);
		return () => rmSync(l, { recursive: true, force: true });
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
		const st = lstatSync(l, { throwIfNoEntry: false });
		if (st && Date.now() - st.mtimeMs > 600_000) rmSync(l, { recursive: true, force: true });
		return undefined;
	}
};
const LOCK_WAIT = 60_000;
const lockSync = (dir) => {
	for (const t = Date.now(); Date.now() - t < LOCK_WAIT; sleepMs(50)) {
		const u = tryLock(dir);
		if (u) return u;
	}
	throw new Error(`the git staging tree ${dir} is locked (${join(dir, "lock")})`);
};
const lockAsync = async (dir) => {
	for (const t = Date.now(); Date.now() - t < LOCK_WAIT; await new Promise((ok) => setTimeout(ok, 50))) {
		const u = tryLock(dir);
		if (u) return u;
	}
	throw new Error(`the git staging tree ${dir} is locked (${join(dir, "lock")})`);
};
const queues = new Map(); // stage dir -> the tail of this process's writing calls on it
const held = new Set(); // stage dirs a writing call in this process holds
const lastKeys = new Map(); // stage tree -> Map(rel -> data lstat key), for status/diff syncs in this process
// Every regular file (and symlink, fifo…) below repo but .git: [rel], or { why }. No link followed, no .git entered.
const walkData = (repo, limit = STAGE_MAX_WALK) => {
	const out = [];
	let seen = 0;
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop();
		let ents;
		try {
			ents = readdirSync(rel ? join(repo, rel) : repo, { withFileTypes: true });
		} catch (e) {
			if (rel && (e.code === "ENOENT" || e.code === "ENOTDIR")) continue; // gone since
			return { why: `cannot read ${rel || repo} (${e.code ?? e.message})` };
		}
		for (const e of ents) {
			if (++seen > limit) return { why: `more than ${limit} entries below ${repo}` };
			if (REFUSED_NAMES.has(gitName(e.name))) continue;
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) stack.push(r);
			else out.push(r);
		}
	}
	return { files: out };
};
// Everything in the stage tree that is not in keep (a Set of rel paths; their parent folders are kept): removed.
const pruneStage = (tree, keep) => {
	const dirs = new Set([""]);
	for (const k of keep) {
		const p = k.split("/");
		for (let i = 1; i < p.length; i++) dirs.add(p.slice(0, i).join("/"));
	}
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop();
		for (const e of readdirSync(rel ? join(tree, rel) : tree, { withFileTypes: true })) {
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory() && dirs.has(r)) stack.push(r);
			else if (!keep.has(r)) rmSync(join(tree, r), { recursive: true, force: true });
		}
	}
};
// ---- The stage's own git dir (BRIEF-safegit-7): the Mac's git never reads a data repo's .git as its git dir ----
// Its checker (contained Opus, job 20261124-123018-.00) wrote the old memory repo's .GIT/config through the log shell's write tool (a
// Mac-side JS path check, case-sensitive, on a case-insensitive disk), and stagedGit then ran that config's gpg.program.
// No Mac git takes a data repo's .git (~/Artifacts/.git) as its git dir any more, so nothing written there is ever read as config, hooks, info or attributes:
//   - A data repo's git runs with --git-dir=<stage>/git (stageRoot()/<repo>-<hash>/git, beside the staging tree: Mac
//     only, no container mounts it, stageGuard). Its config is written here (syncConfig: format, core flags, gc.auto=0;
//     identity is the stage's global config) and is the only repo config git reads.
//   - syncIn, before every call (under the stage's lock): Node copies from <repo>/.git into it the objects (loose
//     objects/xx/<sha> and objects/pack/pack-*.{pack,rev,idx}: names checked, regular files opened O_NOFOLLOW, new ones
//     only), the refs (every loose ref below refs/ that is a sha or a symbolic ref, and packed-refs, mirrored exactly),
//     HEAD and index. Never config, hooks, info/, objects/info (alternates, commit-graph), logs, attributes, shallow or
//     anything else.
//   - syncOut, after a writing call (add, commit, status…): what git changed goes back by Node copies, as git's own
//     lock protocol does it (<name>.lock opened O_EXCL, then renamed): new objects first, then the index, then each ref
//     git moved (and HEAD), each only if the data repo still holds what syncIn copied (else the call fails, naming it;
//     the objects stay, harmless).
// The prepare-commit-msg trailer hook isn't carried over: core.hooksPath=/dev/null kept it from ever running on a staged
// commit (it names jobs, and the log shell's commits are not a job's).
const LOOSE_DIR = /^[0-9a-f]{2}$/;
const LOOSE = /^[0-9a-f]{38}(?:[0-9a-f]{24})?$/;
const PACK_FILE = /^pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(pack|rev|idx)$/;
const REF_TEXT = /^(?:([0-9a-f]{40}|[0-9a-f]{64})|ref: (refs\/[^\s]+))\n?$/;
const REF_PART = /^[\w.+@-]+$/;
// A regular file at p, opened without following a symlink: its bytes, null if not there; throws if not plain.
const plainBytes = (p, max = STAGE_MAX_FILE * 16) => {
	let fd;
	try {
		fd = openSync(p, fsc.O_RDONLY | fsc.O_NOFOLLOW | (fsc.O_NONBLOCK ?? 0));
	} catch (e) {
		if (e.code === "ENOENT") return null;
		throw new Error(`${p}: ${e.code === "ELOOP" ? "a symlink (refused)" : e.code ?? e.message}`);
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`${p} is not a regular file`);
		if (st.size > max) throw new Error(`${p} is ${st.size} bytes, more than ${max}`);
		const chunks = [];
		const b = Buffer.allocUnsafe(1 << 20);
		for (let n; (n = readSync(fd, b, 0, b.length, null)); ) chunks.push(Buffer.from(b.subarray(0, n)));
		return Buffer.concat(chunks);
	} finally {
		closeSync(fd);
	}
};
// Copy the regular file src to dst (no symlink followed at src; written to a temp name beside dst, then renamed).
const copyPlain = (src, dst, mode = 0o444) => {
	const fd = openSync(src, fsc.O_RDONLY | fsc.O_NOFOLLOW | (fsc.O_NONBLOCK ?? 0));
	const tmp = `${dst}.safegit-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${src} is not a regular file`);
		const out = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, mode);
		try {
			const b = Buffer.allocUnsafe(1 << 20);
			for (let n; (n = readSync(fd, b, 0, b.length, null)); ) for (let o = 0; o < n; ) o += writeSync(out, b, o, n - o);
		} finally {
			closeSync(out);
		}
		renameSync(tmp, dst);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	} finally {
		closeSync(fd);
	}
};
// A folder that must be a real folder (no symlink): its entries, or [] when it isn't there.
const realDirents = (p) => {
	const st = lstatSync(p, { throwIfNoEntry: false });
	if (!st) return [];
	if (!st.isDirectory()) throw new Error(`${p} is not a real folder`);
	return readdirSync(p, { withFileTypes: true });
};
// The objects of src/objects not yet in dst/objects, copied (loose objects and pack files; nothing else). Each folder's
// listing is compared with the other's (no mtime shortcut: a coarse clock would hide a new object). move: rename
// instead of copy (dst's side of the stage's own new objects). mirror: dst ends with exactly src's objects (one src
// lacks, e.g. pruned by a gc there, goes: git writes no object it finds already, so the stage must never hold one the
// data repo lacks, or a commit would leave the data repo without it).
const syncObjects = (srcGd, dstGd, { srcObjects = join(srcGd, "objects"), move = false, mirror = false } = {}) => {
	const doo = join(dstGd, "objects");
	mkdirSync(join(doo, "pack"), { recursive: true });
	let n = 0;
	const srcDirs = new Set();
	for (const e of realDirents(srcObjects)) {
		if (!e.isDirectory() || !(LOOSE_DIR.test(e.name) || e.name === "pack")) continue;
		srcDirs.add(e.name);
		const sd = join(srcObjects, e.name);
		const dd = join(doo, e.name);
		mkdirSync(dd, { recursive: true });
		const have = new Set(readdirSync(dd));
		const all = realDirents(sd).filter((f) => f.isFile() && (e.name === "pack" ? PACK_FILE.test(f.name) : LOOSE.test(f.name)));
		if (mirror) {
			const names = new Set(all.map((f) => f.name));
			// A pack's .idx first, so git never sees an .idx whose .pack is gone.
			for (const h of [...have].sort((a, b) => b.endsWith(".idx") - a.endsWith(".idx"))) if (!names.has(h)) rmSync(join(dd, h), { force: true });
		}
		const ents = all.filter((f) => !have.has(f.name));
		// A pack's .idx last: git finds a pack by its .idx, so the .pack is there by then.
		ents.sort((a, b) => a.name.endsWith(".idx") - b.name.endsWith(".idx"));
		for (const f of ents) {
			if (e.name === "pack" && f.name.endsWith(".idx") && !have.has(f.name.replace(/\.idx$/, ".pack")) && !existsSync(join(dd, f.name.replace(/\.idx$/, ".pack")))) continue;
			if (move) renameSync(join(sd, f.name), join(dd, f.name));
			else copyPlain(join(sd, f.name), join(dd, f.name));
			n++;
		}
	}
	if (mirror) for (const d of readdirSync(doo)) if (!srcDirs.has(d) && (LOOSE_DIR.test(d) || d === "pack")) rmSync(join(doo, d), { recursive: true, force: true });
	if (mirror) mkdirSync(join(doo, "pack"), { recursive: true });
	return n;
};
// Every loose ref below gd/refs: Map(name -> text). A name that isn't a plain ref, or text that isn't a sha or a
// symbolic ref, refuses (throws).
const looseRefs = (gd) => {
	const out = new Map();
	const stack = ["refs"];
	while (stack.length) {
		const rel = stack.pop();
		for (const e of realDirents(join(gd, rel))) {
			const r = `${rel}/${e.name}`;
			if (!REF_PART.test(e.name) || e.name.endsWith(".lock") || e.name.startsWith(".")) {
				if (e.name.endsWith(".lock")) continue; // git's own lock, mid-update: its ref is the file without .lock
				throw new Error(`${join(gd, r)}: not a plain ref name`);
			}
			if (e.isDirectory()) stack.push(r);
			else if (e.isFile()) {
				const t = plainBytes(join(gd, r), 4096)?.toString("utf8");
				if (t === undefined) continue;
				if (!REF_TEXT.test(t)) throw new Error(`${join(gd, r)}: not a ref`);
				out.set(r, t);
			} else throw new Error(`${join(gd, r)} is not a regular file`);
		}
	}
	return out;
};
// The sha a ref has in gd, read by fs (loose, else packed-refs): or null.
const refIn = (gd, name) => {
	const loose = plainBytes(join(gd, ...name.split("/")), 4096)?.toString("utf8");
	if (loose != null) return REF_TEXT.exec(loose)?.[1] ?? null;
	const packed = plainBytes(join(gd, "packed-refs"))?.toString("utf8") ?? "";
	for (const l of packed.split("\n")) {
		const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(l);
		if (m && m[2] === name) return m[1];
	}
	return null;
};
// The stage git dir's own config: the only repo config staged git reads.
const syncConfig = (dstGd, sha256) => {
	const darwin = process.platform === "darwin";
	const body =
		"# Written by workers/safegit.mjs syncConfig (BRIEF-safegit-7): a data repo's staged git dir. Nothing here comes from the data repo.\n" +
		`[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n` +
		(darwin ? "\tignorecase = true\n\tprecomposeunicode = true\n" : "") +
		"[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n" +
		(sha256 ? "[extensions]\n\tobjectformat = sha256\n" : "");
	const p = join(dstGd, "config");
	if (plainBytes(p)?.toString("utf8") !== body) {
		writeFileSync(`${p}.tmp`, body, { mode: 0o600 });
		renameSync(`${p}.tmp`, p);
	}
};
const bytesHash = (b) => (b == null ? "-" : createHash("sha256").update(b).digest("hex"));
const writeIfChanged = (p, b) => {
	if (b == null) return rmSync(p, { force: true });
	const have = plainBytes(p);
	if (have && have.equals(b)) return;
	writeFileSync(`${p}.safegit-tmp`, b, { mode: 0o644 });
	renameSync(`${p}.safegit-tmp`, p);
};
// Copy the data repo's git state into the stage git dir. Returns { snap } (what was copied, for syncOut) or { why }.
export const syncIn = (ctx) => {
	const { src, gd } = ctx;
	try {
		for (const no of ["reftable", "commondir"])
			if (lstatSync(join(src, no), { throwIfNoEntry: false })) return { why: `refused: ${src} has ${no}: staged git takes only a plain repo's objects, refs, HEAD and index` };
		mkdirSync(join(gd, "refs"), { recursive: true, mode: 0o700 });
		const head = plainBytes(join(src, "HEAD"), 4096);
		if (!head || !REF_TEXT.test(head.toString("utf8"))) return { why: `refused: ${src}/HEAD is not a ref` };
		const refs = looseRefs(src);
		const packed = plainBytes(join(src, "packed-refs"));
		const shas = [head.toString("utf8"), ...refs.values(), packed?.toString("utf8").slice(0, 200) ?? ""].join("\n");
		const sha256 = /(^|[^0-9a-f])[0-9a-f]{64}([^0-9a-f]|$)/.test(shas);
		syncConfig(gd, sha256);
		syncObjects(src, gd, { mirror: true });
		// The refs: mirrored exactly (one the data repo dropped goes here too).
		const have = looseRefs(gd);
		for (const [name, text] of refs) writeIfChanged(join(gd, ...name.split("/")), (mkdirSync(dirname(join(gd, ...name.split("/"))), { recursive: true }), Buffer.from(text)));
		for (const name of have.keys()) if (!refs.has(name)) rmSync(join(gd, ...name.split("/")), { force: true });
		for (const sub of ["heads", "tags"]) mkdirSync(join(gd, "refs", sub), { recursive: true });
		writeIfChanged(join(gd, "packed-refs"), packed);
		writeIfChanged(join(gd, "HEAD"), head);
		const index = plainBytes(join(src, "index"));
		writeIfChanged(join(gd, "index"), index);
		const snap = { head: head.toString("utf8"), index: bytesHash(index) };
		if (ctx.writes) {
			snap.refs = refMap(ctx.run);
			// What the call writes goes to an object folder of its own (the stage's objects an alternate), so syncOut
			// carries exactly the new objects back.
			snap.fresh = join(ctx.dir, `objects-${process.pid}-${Math.random().toString(36).slice(2)}`);
			mkdirSync(join(snap.fresh, "pack"), { recursive: true, mode: 0o700 });
			ctx.env = { ...ctx.env, GIT_OBJECT_DIRECTORY: snap.fresh, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gd, "objects") };
		}
		return { snap };
	} catch (e) {
		return { why: `refused: syncing ${src} into the staging git dir failed: ${e.message}` };
	}
};
const refMap = (run) => {
	const r = run(["for-each-ref", "--format=%(refname) %(objectname)"]);
	if (r.status !== 0) throw new Error(`for-each-ref: ${(r.stderr ?? "").trim()}`);
	return new Map(r.stdout.split("\n").filter(Boolean).map((l) => l.split(" ")));
};
// git's lock protocol on the data repo: <p>.lock O_EXCL, check, write, rename. check() returns why not, or undefined.
const lockedWrite = (p, bytes, check) => {
	const lock = `${p}.lock`;
	let fd;
	try {
		fd = openSync(lock, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o644);
	} catch (e) {
		return e.code === "EEXIST" ? `${lock} exists (another git is writing it)` : `${lock}: ${e.code ?? e.message}`;
	}
	try {
		const why = check();
		if (why) return why;
		for (let o = 0; o < bytes.length; ) o += writeSync(fd, bytes, o, bytes.length - o);
		closeSync(fd);
		fd = undefined;
		renameSync(lock, p);
	} catch (e) {
		return `${p}: ${e.message}`;
	} finally {
		if (fd !== undefined) closeSync(fd);
		rmSync(lock, { force: true });
	}
};
// The call's own object folder goes (syncOut, or a call that stopped before it).
const endSync = (ctx, snap) => {
	if (snap?.fresh) rmSync(snap.fresh, { recursive: true, force: true });
	if (ctx.base) ctx.env = ctx.base;
};
// After a writing call: what git changed in the stage git dir goes back to the data repo's .git. res: the call's result.
export const syncOut = (ctx, snap, res) => {
	const { src, gd } = ctx;
	const fails = [];
	try {
		// 1. The objects the call wrote (its own folder): into the data repo, then into the stage's.
		syncObjects(null, src, { srcObjects: snap.fresh });
		syncObjects(null, gd, { srcObjects: snap.fresh, move: true });
		// 2. The index.
		const index = plainBytes(join(gd, "index"));
		if (bytesHash(index) !== snap.index && index) {
			const why = lockedWrite(join(src, "index"), index, () => (bytesHash(plainBytes(join(src, "index"))) === snap.index ? undefined : `${src}/index changed meanwhile`));
			if (why) fails.push(why);
		}
		// 3. Each ref git moved, then HEAD (a detached HEAD a commit moved).
		const after = refMap(ctx.run);
		for (const [name, sha] of after) {
			const was = snap.refs.get(name);
			if (was === sha) continue;
			if (!name.split("/").every((x) => REF_PART.test(x) && !x.endsWith(".lock"))) {
				fails.push(`${name}: not a plain ref name`);
				continue;
			}
			const p = join(src, ...name.split("/"));
			mkdirSync(dirname(p), { recursive: true });
			const why = lockedWrite(p, Buffer.from(`${sha}\n`), () => ((refIn(src, name) ?? undefined) === was ? undefined : `${name} in ${src} moved meanwhile`));
			if (why) fails.push(why);
		}
		for (const name of snap.refs.keys()) if (!after.has(name)) fails.push(`${name} was deleted in the staging git dir: not carried over`);
		const head = plainBytes(join(gd, "HEAD"), 4096)?.toString("utf8");
		if (head !== snap.head && head && REF_TEXT.test(head)) {
			const why = lockedWrite(join(src, "HEAD"), Buffer.from(head), () => (plainBytes(join(src, "HEAD"), 4096)?.toString("utf8") === snap.head ? undefined : `${src}/HEAD moved meanwhile`));
			if (why) fails.push(why);
		}
	} catch (e) {
		fails.push(e.message);
	}
	endSync(ctx, snap);
	if (!fails.length) return res;
	const why = `refused: carrying the call back to ${src} failed: ${fails.join("; ")}`;
	return { ...res, status: res.status || 1, why: [res.why, why].filter(Boolean).join("; "), stderr: `${res.stderr}${res.stderr ? "\n" : ""}${why}` };
};
// Run git with the Mac's git dir over a staging tree of copies. repo: a data repo's top (~/Artifacts) or a
// code repo whose own .git only the Mac writes (~/Code/log). args: git's, after the global flags (pathspecs relative
// to the repo top; give a copied path as :(literal)REL). opts:
//   copy: "none" (history: log, show, rev-parse, bundle, ls-files, diff --cached…), "named" (paths: the REL paths to
//         copy; a gone one is dropped from the stage, so add records the delete), "tracked" (commit -am), "all"
//         (status, diff)
//   paths, verify ("index": after the run, the index holds exactly the copied blobs, else they are reset and it fails),
//   timeout, maxBuffer, input, home (for the writable roots), root (the staging root).
// Returns { status, stdout, stderr, note? } as spawnSync, or { status: 1, why, stdout: "", stderr: why } when refused.
export const stagedGit = (repoIn, args, opts = {}) => {
	const ctx = stageCtx(repoIn, args, opts);
	if (ctx.why) return refused(ctx.why);
	let unlock = () => {};
	let sync;
	try {
		if (ctx.locks) {
			if (held.has(ctx.dir)) return refused(`refused: the git staging tree ${ctx.dir} is busy with another call in this process`);
			unlock = lockSync(ctx.dir);
			held.add(ctx.dir);
		}
		sync = ctx.data ? syncIn(ctx) : {};
		if (sync.why) return refused(sync.why);
		const prep = stageCopy(ctx, opts);
		if (prep.why) return refused(prep.why);
		// encoding "buffer" (BRIEF-safegit-9: a blob's bytes for a revert): stdout a Buffer, stderr still text.
		const r = ctx.run(args, { timeout: opts.timeout ?? 120_000, maxBuffer: opts.maxBuffer ?? 256 << 20, input: opts.input, ...(opts.encoding && { encoding: opts.encoding }) });
		const err = Buffer.isBuffer(r.stderr) ? r.stderr.toString("utf8") : r.stderr;
		const res = stageFinish(prep, { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: (err ?? "") || (r.error ? r.error.message : "") });
		return ctx.data && ctx.writes ? syncOut(ctx, sync.snap, res) : res;
	} catch (e) {
		return refused(`refused: ${e.message}`);
	} finally {
		endSync(ctx, sync?.snap);
		if (ctx.locks) held.delete(ctx.dir);
		unlock();
	}
};
const refused = (why) => ({ status: 1, why, stdout: "", stderr: why });
// The same, git itself run by execFile (the copy and checks are synchronous, git is not): a Promise of the same shape.
export const stagedGitAsync = async (repoIn, args, opts = {}) => {
	const ctx = stageCtx(repoIn, args, opts);
	if (ctx.why) return refused(ctx.why);
	if (!ctx.locks) return stageRunAsync(ctx, args, opts);
	const prev = queues.get(ctx.dir) ?? Promise.resolve();
	let done;
	const mine = new Promise((ok) => (done = ok));
	queues.set(ctx.dir, mine);
	await prev;
	let unlock = () => {};
	try {
		unlock = await lockAsync(ctx.dir);
		held.add(ctx.dir);
		return await stageRunAsync(ctx, args, opts);
	} catch (e) {
		return refused(`refused: ${e.message}`);
	} finally {
		held.delete(ctx.dir);
		unlock();
		done();
		if (queues.get(ctx.dir) === mine) queues.delete(ctx.dir);
	}
};
const stageRunAsync = async (ctx, args, opts) => {
	let sync;
	try {
		sync = ctx.data ? syncIn(ctx) : {};
		if (sync.why) return refused(sync.why);
		const prep = stageCopy(ctx, opts);
		if (prep.why) return refused(prep.why);
		const { execFile } = await import("node:child_process");
		const r = await new Promise((done) =>
			execFile("git", ctx.argv(args), { cwd: ctx.tree, env: ctx.env, timeout: opts.timeout ?? 120_000, maxBuffer: opts.maxBuffer ?? 256 << 20, encoding: "utf8" }, (e, stdout, stderr) =>
				done({ status: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: stdout ?? "", stderr: (stderr ?? "") || (e && typeof e.code !== "number" ? e.message : "") }),
			),
		);
		const res = stageFinish(prep, r);
		return ctx.data && ctx.writes ? syncOut(ctx, sync.snap, res) : res;
	} catch (e) {
		return refused(`refused: ${e.message}`);
	} finally {
		endSync(ctx, sync?.snap);
	}
};
// The context of a call: the guard, the repo's own git dir, the staging tree, git's argv and env. { why } if refused.
const stageCtx = (repoIn, args, opts) => {
	const home = opts.home ?? homedir();
	const root = opts.root ?? stageRoot();
	const g = stageGuard(root, [], home);
	if (g) return { why: g };
	const repo = real(resolve(repoIn));
	const gdr = gitDirOf(repo, home);
	if (gdr.why) return { why: `refused: ${gdr.why}` };
	const dir = stageOf(repo, root);
	const tree = join(dir, "tree");
	try {
		mkdirSync(tree, { recursive: true, mode: 0o700 });
	} catch (e) {
		return { why: `refused: cannot make the staging tree ${tree}: ${e.message}` };
	}
	const env = safeEnv({ GIT_CONFIG_GLOBAL: stageConfig(root) });
	// BRIEF-safegit-7: a data repo's git dir is the stage's own (syncIn/syncOut); ~/Code/log's (no container writes any
	// of it) is its own .git.
	// opts.data: run as a data repo anyway (scripts/memory-rows.mjs over the old memory repo, no longer a data root).
	const data = opts.data === true || dataRoots(home).some((d) => real(resolve(d)) === repo);
	const gd = data ? join(dir, "git") : gdr.gd;
	const argv = (a) => [...HARD_FLAGS, "-c", "core.attributesFile=/dev/null", "-c", "advice.graftFileDeprecated=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", `--git-dir=${gd}`, `--work-tree=${tree}`, ...a];
	const run = (a, o = {}) => spawnSync("git", argv(a), { cwd: tree, env: ctx.env, encoding: "utf8", maxBuffer: 256 << 20, timeout: 120_000, ...o });
	const writes = (opts.copy ?? "none") !== "none" || ["commit", "add", "reset", "rm", "mv", "status", "update-index"].includes(args[0]);
	const ctx = { repo, gd, src: gdr.gd, data, dir, tree, env, base: env, argv, run, writes, locks: writes || data };
	return ctx;
};
// The index and HEAD check, kept 5 s for history-only calls while the index, HEAD and refs are as they were.
const linksSeen = new Map();
const linksCached = (ctx) => {
	if (ctx.writes) return linksWhy(ctx.run, ctx.repo);
	const st = (p) => {
		const x = lstatSync(join(ctx.gd, p), { throwIfNoEntry: false });
		return x ? `${x.ino}:${x.size}:${x.mtimeMs}` : "-";
	};
	let head = "";
	try {
		head = readFileSync(join(ctx.gd, "HEAD"), "utf8");
	} catch {}
	const ref = /^ref: (refs\/[^\s]+)/.exec(head)?.[1];
	const key = [st("index"), head, st("packed-refs"), ref ? st(ref) : ""].join("|");
	const c = linksSeen.get(ctx.gd);
	if (c && c.key === key && Date.now() - c.at < 5000) return c.why;
	const why = linksWhy(ctx.run, ctx.repo);
	linksSeen.set(ctx.gd, { key, at: Date.now(), why });
	return why;
};
// Copies what opts.copy asks for into the staging tree (the call holds the stage's lock when it copies). { why } if refused.
const stageCopy = (ctx, opts) => {
	const { repo, tree, run } = ctx;
	const fail = (why) => ({ why });
	try {
		const lw = linksCached(ctx);
		if (lw) return fail(lw);
		const copy = opts.copy ?? "none";
		const copied = new Map(); // rel -> blob id
		const algo = copy !== "none" && run(["rev-parse", "--show-object-format"]).stdout?.trim() === "sha256" ? "sha256" : "sha1";
		let note;
		if (copy === "named") {
			for (const rel of opts.paths ?? []) {
				const rp = relParts(rel);
				if (rp.why) return fail(`refused: ${rp.why}`);
				const r = readIn(repo, rel);
				if (r.why) return fail(`refused: ${r.why}`);
				// BRIEF-safegit-9: opts.expect (rel -> a treeHashes key, "-" for gone): the copy must be what was hashed.
				if (opts.expect?.has(rel) && opts.expect.get(rel) !== (r.gone ? "-" : fileKey(r))) return fail(`refused: ${rel} changed since it was hashed (${r.gone ? "gone now" : "other bytes now"})`);
				const clean = rp.parts.join("/");
				if (r.gone) stageDrop(tree, clean);
				else {
					stageWrite(tree, clean, r.buf, r.exec);
					copied.set(clean, blobId(r.buf, algo));
				}
			}
		} else if (copy === "tracked" || copy === "all") {
			const ix = indexOf(run);
			if (ix.why) return fail(`refused: ${ix.why}`);
			const keys = lastKeys.get(tree) ?? new Map();
			const keep = new Set();
			for (const e of ix.entries) {
				if (keep.has(e.path)) continue; // a conflicted path's stages
				const r = readIn(repo, e.path, { links: e.mode === "120000" });
				if (r.why) {
					if (copy === "tracked") return fail(`refused: ${r.why}`);
					keys.delete(e.path);
					stageDrop(tree, e.path);
					continue; // status: left out of the stage (shown as deleted), never followed
				}
				if (r.gone) {
					keys.delete(e.path);
					stageDrop(tree, e.path); // commit -am records the delete
					continue;
				}
				keep.add(e.path);
				if (r.link !== undefined) stageLink(tree, e.path, r.link);
				else {
					if (!(copy === "all" && keys.get(e.path) === r.key && existsSync(join(tree, e.path)))) stageWrite(tree, e.path, r.buf, r.exec);
					if (copy === "tracked") copied.set(e.path, blobId(r.buf, algo));
				}
				keys.set(e.path, r.key);
			}
			if (copy === "all") {
				const w = walkData(repo);
				if (w.why) return fail(`refused: ${w.why}`);
				let n = 0;
				for (const f of w.files) {
					if (keep.has(f)) continue;
					if (++n > STAGE_MAX_UNTRACKED) {
						note = `(safegit: more than ${STAGE_MAX_UNTRACKED} untracked files; the rest are not shown)`;
						break;
					}
					const base = gitName(f.split("/").pop());
					if (base === ".gitignore") {
						const r = readIn(repo, f, { max: 1 << 20 });
						if (r.buf) stageWrite(tree, f, r.buf, false);
						else stageWrite(tree, f, Buffer.alloc(0), false);
					} else stageWrite(tree, f, Buffer.alloc(0), false); // a placeholder: status names it, nothing reads it
					keep.add(f);
				}
				pruneStage(tree, keep);
				lastKeys.set(tree, keys);
			} else lastKeys.delete(tree); // the stage now differs from what a status sync left
		} else if (copy !== "none") return fail(`stagedGit: copy ${copy}?`);
		return { ...ctx, copied, verify: opts.verify, note };
	} catch (e) {
		return fail(`refused: staging ${repo} failed: ${e.message}`);
	}
};
const stageFinish = (prep, res) => {
	const out = { ...res };
	if (prep.note) out.stderr = `${out.stderr}${out.stderr ? "\n" : ""}${prep.note}`;
	if (!prep.writes) return out;
	// After any run: still no gitlink, .gitmodules or .gitattributes in the index (nothing in the stage can make one;
	// this is the second lock on the door). One an add made is taken back out.
	const lw = linksWhy(prep.run, prep.repo);
	const wrong = [];
	if (prep.verify === "index" && prep.copied.size) {
		const ix = indexOf(prep.run);
		const at = new Map((ix.entries ?? []).map((e) => [e.path, e.sha]));
		for (const [p, sha] of prep.copied) if (at.get(p) !== sha) wrong.push(p);
	}
	if (!lw && !wrong.length) return out;
	const back = [...wrong];
	if (lw) for (const e of indexOf(prep.run).entries ?? []) if (badEntries([e], "").length) back.push(e.path);
	let undo = "";
	if (back.length) {
		const r = prep.run(["reset", "-q", "--", ...back.map((p) => `:(literal)${p}`)]);
		undo = r.status === 0 ? " (taken back out of the index)" : ` (taking it back out failed: ${(r.stderr ?? "").trim()})`;
	}
	const why = [lw, wrong.length && `refused: the index does not hold the copied bytes of ${wrong.join(", ")}`].filter(Boolean).join("; ") + undo;
	return { ...out, status: out.status || 1, why, stderr: `${out.stderr}${out.stderr ? "\n" : ""}${why}` };
};

// What stagedGit copies for a git form ({ args }: add, commit, status, diff or a history verb, PATHs after --), and each
// PATH as :(literal)REL. repo: the physical repo.
export const stagedForm = (repo, f) => {
	const a = f.args;
	const dd = a.indexOf("--", a[0] === "commit" ? 3 : 1); // after commit's -m MSG (a MSG may be "--")
	const paths = dd < 0 ? [] : a.slice(dd + 1);
	const rels = paths.map((p) => {
		const abs = resolve(repo, p);
		return abs === repo ? "." : abs.slice(repo.length + 1).split(sep).join("/");
	});
	const args = dd < 0 ? [...a] : [...a.slice(0, dd), "--", ...rels.map((r) => `:(literal)${r}`)];
	switch (a[0]) {
		case "add":
			return { repo, args, copy: "named", paths: rels, verify: "index" };
		case "commit":
			return a[1] === "-am" ? { repo, args, copy: "tracked" } : dd < 0 ? { repo, args, copy: "none" } : { repo, args, copy: "named", paths: rels };
		case "status":
			return { repo, args, copy: "all" };
		case "diff":
			return { repo, args, copy: a.includes("--cached") ? "none" : "all" };
	}
	return { repo, args, copy: "none" };
};

// ---- Data-repo jobs (BRIEF-safegit-9): no Mac checkout, merge or reset ever writes a tree a container can write ----
// The checker of safegit-8 (contained Opus, job 20261124-140006-.0) found the last one: a job whose --cwd was in
// ~/Artifacts got a worktree of ~/Artifacts, and its land fast-forwarded the real ~/Artifacts (fromClean's merge
// --ff-only), a tree the log shell writes; a subfolder swapped for a symlink during that checkout sent the landed files
// anywhere. Log 17437's choice: ~/Artifacts stay read-write (threads write the user's notes there), so jobs over
// them don't land at all. A data-repo job (its --cwd in ~/Artifacts: workers/jobs.mjs makeDataJob) gets no
// worktree and no git dir; its container mounts its --cwd read-write and the rest of that repo's top folders read-only,
// never the repo's .git (workers/contained); it writes the files in place, so the mount decides, as for the log shell.
// When it ends DONE, the Mac makes one commit of what it changed under its --cwd, through stagedGit (dataCommit): which
// files, by hashing in Node against the hashes taken at set time (treeHashes), and their bytes copied into the Mac-only
// staging tree (readIn: O_NOFOLLOW, every folder lstat()ed before and after, dev/ino rechecked). The Mac writes nothing
// in the data tree: git's work tree is the staging tree, and its git dir the stage's own (-7), carried back to the
// repo's .git by syncOut. A revert (rexcel revert JOB, jobs.mjs revertData) writes the old bytes back from inside the
// job's own container (the same mounts: its --cwd only), then commits the same way.
// landTargetWhy: why the Mac's git may not check out, merge or reset into repo's work tree (a data repo, or any tree a
// container writes, or a contained job's folders), or undefined. landJob and makeWorktree refuse such a repo first, and
// the mount lint (workers/mountlint-check.mjs) calls this on every tree a container mounts read-write.
export const landTargetWhy = (repo, home = homedir()) => {
	if (!repo) return "no repo";
	const d = dataRootOf(repo, home);
	if (d) return `${d.root} is a data repo (a tree the log shell and data-repo jobs write): no Mac git checks out, merges or resets there; its jobs commit through stagedGit (BRIEF-safegit-9)`;
	if (inWritable(repo, home)) return `${real(resolve(repo))} is in a folder a container writes: no Mac git checks out there (BRIEF-safegit-9)`;
	if (sealed(repo)) return `${real(resolve(repo))} is a contained job's folder: no Mac git runs there (BRIEF-safegit-3)`;
	const r = real(resolve(repo));
	const hit = writableRoots(home).find((w) => under(w, r));
	if (hit) return `${r} holds ${hit}, which a container writes: no Mac git checks out over it (BRIEF-safegit-9)`;
	return undefined;
};
// The state of every entry below root/rel (rel "/"-separated, "" for root), by path relative to root: Map(path -> key).
// A regular file's key is its bytes' sha256 (read by readIn: no symlink followed, dev/ino checked) and its x bit; a
// symlink's is its link text (never followed); a folder is walked by lstat-typed entries (a symlinked folder is a
// symlink, never entered); a fifo, socket or device "o"; a file that changed or went while it was read "?" (landData
// refuses to commit then). A folder that goes mid-walk refuses the walk. A name
// the Mac's disk opens as .git, .gitmodules or .gitattributes is "g" (never entered, never committed). { files } or { why }.
const fileKey = (x) => `f${x.exec ? "x" : ""}:${createHash("sha256").update(x.buf).digest("hex")}`;
export const treeHashes = (root, rel = "", { limit = STAGE_MAX_WALK } = {}) => {
	const files = new Map();
	let seen = 0;
	const stack = [rel];
	while (stack.length) {
		const d = stack.pop();
		let ents;
		try {
			// Every folder down to d a real one (a symlink swapped in: refused, never listed through).
			const c = d ? chain(root, [...d.split("/"), "x"]) : { ids: [] };
			if (c.why) return { why: c.why };
			// A folder gone mid-walk (renamed aside for a swap, or removed): refused, never read as its files deleted.
			if (c.gone) return { why: d === rel ? `${join(root, d)} is not a folder` : `${d} went while it was read` };
			ents = readdirSync(d ? join(root, ...d.split("/")) : root, { withFileTypes: true });
		} catch (e) {
			if (d !== rel && (e.code === "ENOENT" || e.code === "ENOTDIR")) continue;
			return { why: `cannot read ${join(root, d)} (${e.code ?? e.message})` };
		}
		for (const e of ents) {
			if (++seen > limit) return { why: `more than ${limit} entries below ${join(root, rel)}` };
			const r = d ? `${d}/${e.name}` : e.name;
			if (REFUSED_NAMES.has(gitName(e.name))) files.set(r, "g");
			else if (e.isDirectory()) stack.push(r);
			else if (e.isSymbolicLink()) {
				try {
					files.set(r, `l:${readlinkSync(join(root, ...r.split("/")))}`);
				} catch {
					files.set(r, "?");
				}
			} else if (e.isFile()) {
				// Listed, then gone or changed when read (a swap): "?", which refuses the commit (landData).
				const x = readIn(root, r);
				files.set(r, x.buf ? fileKey(x) : "?");
			} else files.set(r, "o"); // a fifo, socket or device: never committed
		}
	}
	return { files };
};
// What changed between two treeHashes maps: { commit: [path] (regular files added, changed or gone), left: [[path, why]] (a
// symlink, a .git name, something not a regular file: never committed) }.
export const changedPaths = (before, after) => {
	const commit = [];
	const left = [];
	for (const p of new Set([...before.keys(), ...after.keys()])) {
		const a = before.get(p);
		const b = after.get(p);
		if (a === b && b !== "?") continue;
		if (b === undefined) commit.push(p);
		else if (b === "g") left.push([p, "a .git, .gitmodules or .gitattributes name: never committed"]);
		else if (b.startsWith("l:")) left.push([p, "a symlink: never committed"]);
		else if (b === "o") left.push([p, "not a regular file: never committed"]);
		else commit.push(p); // "?" too: landData refuses a map holding one
	}
	return { commit: commit.sort(), left: left.sort((x, y) => (x[0] < y[0] ? -1 : 1)) };
};
// One commit of rels (paths relative to the data repo's top, regular files or gone) in the data repo, through stagedGit:
// add (their bytes copied into the staging tree, the index checked to hold exactly them), then a commit of just those
// paths (--only), message as given. A path already as HEAD has it is skipped. { ok, commit, paths } | { ok: false, why }.
const nulSpecs = (paths) => paths.map((p) => `:(literal)${p}\0`).join("");
//   opts.expect: Map(rel -> treeHashes key, "-" gone): each copy must match it, else nothing is committed.
export const dataCommit = (repoIn, rels, message, opts = {}) => {
	const repo = real(resolve(repoIn));
	const run = (args, o) => stagedGit(repo, args, { ...opts, ...o });
	const fail = (r, what) => ({ ok: false, why: `${what}: ${(r.why ?? r.stderr ?? "").trim().split("\n").slice(-1)[0] || `exit ${r.status}`}` });
	if (!rels.length) return { ok: true, paths: [] };
	const ls = run(["ls-files", "-z"], { copy: "none" });
	if (ls.status !== 0) return fail(ls, "reading the index");
	const tracked = new Set(ls.stdout.split("\0").filter(Boolean));
	// A path gone now and never tracked has nothing to commit (made and removed by the job, or never git's).
	const keep = rels.filter((p) => tracked.has(p) || (opts.expect ? opts.expect.get(p) !== "-" : lstatSync(join(repo, ...p.split("/")), { throwIfNoEntry: false })));
	if (!keep.length) return { ok: true, paths: [] };
	const add = run(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { copy: "named", paths: keep, verify: "index", input: nulSpecs(keep) });
	if (add.status !== 0) return fail(add, "git add");
	const st = run(["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only", "-z"], { copy: "none" });
	if (st.status !== 0) return fail(st, "reading what is staged");
	const want = new Set(keep);
	const staged = st.stdout.split("\0").filter((p) => p && want.has(p));
	if (!staged.length) return { ok: true, paths: [] };
	const c = run(["commit", "-q", "--no-verify", "-m", message, "--pathspec-from-file=-", "--pathspec-file-nul"], { copy: "named", paths: staged, input: nulSpecs(staged) });
	if (c.status !== 0) {
		// Staged but not committed: taken back out of the index (index only), so no later bare `commit -m` takes them.
		run(["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { copy: "none", input: nulSpecs(staged) });
		return fail(c, "git commit");
	}
	const head = run(["rev-parse", "HEAD"], { copy: "none" });
	return { ok: true, commit: head.stdout.trim(), paths: staged };
};

// The user's identity, read once from ~/.gitconfig alone (a Mac file), passed back as -c: the land's rebase commits with
// it. And core.excludesFile (a Mac path), so a status in main's checkout still ignores what ~/.gitconfig ignores.
let identity;
const IDENTITY = () => {
	if (identity) return identity;
	identity = [];
	for (const k of ["user.name", "user.email", "core.excludesFile"]) {
		const r = spawnSync("git", ["config", "--global", "--get", k], { encoding: "utf8", cwd: "/", env: Object.fromEntries(Object.entries(safeEnv()).filter(([k]) => k !== "GIT_CONFIG_GLOBAL")) });
		const v = (r.stdout ?? "").trim();
		if (r.status === 0 && v) identity.push("-c", `${k}=${v}`);
	}
	return identity;
};

// The rule (BRIEF-safegit-3): the Mac never runs git with a container-written folder as its cwd, work tree, GIT_DIR,
// index or object folder: a contained job's worktree (under worktreeRoot()) and its own git dir (under
// <home>/contained/). git() refuses one ({ ok: false }, err naming it) unless opts.unsealed (makeJobRepo, at set time,
// before any container exists). The one way in is fetchFromJob's upload-pack, whose GIT_OBJECT_DIRECTORY is the job's
// objects/ (the pack protocol into a Mac-made repo, every object hashed).
const real = (p) => {
	try {
		return realpathSync(p);
	} catch {
		// Not there (yet): its nearest existing parent's real path, plus the rest.
		const up = dirname(p);
		return up === p ? p : join(real(up), p.slice(up.length));
	}
};
export const sealedRoots = () => [worktreeRoot(), join(logHome(), "contained")].map((p) => real(resolve(p)));
export const sealed = (p) => {
	if (!p) return false;
	const r = real(resolve(String(p)));
	return sealedRoots().some((root) => r === root || r.startsWith(root.endsWith(sep) ? root : root + sep));
};

// Every filter and diff driver the repo's own config names, blanked on the command line (-c filter.<n>.clean= …): an
// attribute (a .gitattributes a job committed) naming one then runs nothing (an empty clean/smudge/process is skipped;
// an empty textconv or diff command fails the call instead of running). Merge drivers: only rebases run merges, in
// clean repos, whose config is empty. Cached per repo for the process.
const scrubbed = new Map();
const scrub = (cwd, env) => {
	const key = `${real(resolve(cwd))}\0${env.GIT_DIR ?? ""}`;
	if (scrubbed.has(key)) return scrubbed.get(key);
	const r = spawnSync("git", ["-C", cwd, ...SAFE_FLAGS, "config", "--name-only", "--get-regexp", "^(filter|diff)\\."], { encoding: "utf8", env, timeout: 10_000 });
	const out = [];
	for (const name of new Set((r.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean))) {
		const m = /^(filter|diff)\.(.+)\.([^.]+)$/.exec(name);
		if (!m) continue;
		const [, kind, drv] = m;
		const keys = kind === "filter" ? [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] : [["textconv", ""], ["command", ""]];
		for (const [k, v] of keys) out.push("-c", `${kind}.${drv}.${k}=${v}`);
	}
	const flags = [...new Set(out.filter((x, i) => i % 2))].flatMap((x) => ["-c", x]);
	scrubbed.set(key, flags);
	return flags;
};

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// git -C cwd args: { ok, out (trimmed), raw, err }. opts: env (added to the safe env), input, timeout, maxBuffer.
export const git = (cwd, args, opts = {}) => {
	const env = safeEnv(opts.env);
	if (!opts.unsealed) {
		const bad = [cwd, env.GIT_DIR, env.GIT_WORK_TREE, env.GIT_INDEX_FILE, env.GIT_OBJECT_DIRECTORY, env.GIT_COMMON_DIR].find((p) => p && sealed(p));
		if (bad) return { ok: false, out: "", raw: "", err: `safegit: refused: ${bad} is a container's to write (BRIEF-safegit-3: the Mac never runs git there)` };
	}
	const r = spawnSync("git", ["-C", cwd, ...SAFE_FLAGS, ...IDENTITY(), ...scrub(cwd, env), ...args], {
		encoding: "utf8",
		timeout: opts.timeout ?? 120_000,
		maxBuffer: opts.maxBuffer ?? 64 << 20,
		input: opts.input,
		env,
	});
	const raw = r.stdout ?? "";
	return { ok: r.status === 0, out: raw.trim(), raw, err: (r.stderr ?? "").trim() || (r.error ? String(r.error.message) : "") };
};
// The same, null on failure.
export const gitOut = (cwd, args, opts) => {
	const r = git(cwd, args, opts);
	return r.ok ? r.out : null;
};

// What is uncommitted in a job's worktree (BRIEF-safegit-3): no git runs in it, nor with it as a work tree. The tip's
// tree is read in clean (a repo the Mac made with fresh(), holding tip: `ls-tree -r`), and the worktree's files are
// hashed here in Node as git blob ids (hash("blob <len>\0" + bytes), sha1 or sha256 as clean's format), by lstat, never
// following a symlink (a link's blob is its target string; a link is never opened, never descended):
//   - a tracked file whose blob or executable bit differs, a type change (file, link, folder), or a missing one: dirty;
//   - a gitlink (160000) in the tip is clean when a folder is there; nothing inside it is looked at;
//   - every .git entry, at any depth, is skipped (a file or folder: never read);
//   - an untracked file (or link, or fifo…) is dirty, except under a folder named node_modules, dist, dist-ssr,
//     dist-runtime or .wrangler, or named .DS_Store (UNTRACKED_OK). Of the two options in the brief, this one: no
//     .gitignore is read, so nothing the job committed decides what is ignored. Empty folders are clean, as in git.
// [] clean, [paths] dirty (sorted), null unreadable (no tip in clean, the worktree not a plain folder).
const UNTRACKED_OK = new Set(["node_modules", "dist", "dist-ssr", "dist-runtime", ".wrangler", ".DS_Store"]);
export const worktreeDirty = (clean, worktree, tip) => {
	if (!clean || !tip || !SHA_RE.test(tip) || !worktree) return null;
	try {
		if (!lstatSync(worktree).isDirectory()) return null;
	} catch {
		return null;
	}
	const fmt = gitOut(clean, ["rev-parse", "--show-object-format"]) || "sha1";
	const ls = git(clean, ["ls-tree", "-r", "-z", "--full-tree", tip], { timeout: 60_000 });
	if (!ls.ok) return null;
	const tree = new Map(); // path -> { mode, oid }
	const dirsWithTracked = new Set(); // every leading folder of a tracked path
	for (const ent of ls.raw.split("\0")) {
		if (!ent) continue;
		const tab = ent.indexOf("\t");
		const [mode, , oid] = ent.slice(0, tab).split(" ");
		const path = ent.slice(tab + 1);
		tree.set(path, { mode, oid });
		for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) dirsWithTracked.add(path.slice(0, i));
	}
	const dirty = new Set();
	const seen = new Set();
	const blobId = (buf) => createHash(fmt === "sha256" ? "sha256" : "sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
	const fileId = (p) => {
		let fd;
		try {
			fd = openSync(p, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
			const st = fstatSync(fd);
			if (!st.isFile()) return null;
			const h = createHash(fmt === "sha256" ? "sha256" : "sha1").update(`blob ${st.size}\0`);
			const b = Buffer.alloc(Math.min(1 << 20, Math.max(1, st.size)));
			let left = st.size;
			for (let pos = 0; left > 0; ) {
				const n = readSync(fd, b, 0, Math.min(b.length, left), pos);
				if (n <= 0) return null; // shrank while read
				h.update(b.subarray(0, n));
				pos += n;
				left -= n;
			}
			return { oid: h.digest("hex"), exec: !!(st.mode & 0o100), size: st.size };
		} catch {
			return null;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	};
	const walk = (dir, rel, ignored) => {
		let ents;
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			if (rel) dirty.add(`${rel}/`);
			return;
		}
		for (const e of ents) {
			if (e.name === ".git") continue;
			const r = rel ? `${rel}/${e.name}` : e.name;
			const p = join(dir, e.name);
			let st;
			try {
				st = lstatSync(p);
			} catch {
				continue; // gone meanwhile: a tracked one is reported missing below
			}
			const t = tree.get(r);
			const ign = ignored || UNTRACKED_OK.has(e.name);
			if (t?.mode === "160000") {
				seen.add(r);
				if (!st.isDirectory()) dirty.add(r);
				continue; // a gitlink: never looked inside
			}
			if (st.isDirectory()) {
				if (t) dirty.add(r); // a file in the tip, a folder here
				if (!ign || dirsWithTracked.has(r)) walk(p, r, ign);
				continue;
			}
			if (!t) {
				if (!ign) dirty.add(r);
				continue;
			}
			seen.add(r);
			if (st.isSymbolicLink()) {
				let target;
				try {
					target = readlinkSync(p, { encoding: "buffer" });
				} catch {
					dirty.add(r);
					continue;
				}
				if (t.mode !== "120000" || blobId(target) !== t.oid) dirty.add(r);
			} else if (st.isFile()) {
				if (t.mode !== "100644" && t.mode !== "100755") dirty.add(r);
				else {
					const f = fileId(p);
					if (!f || f.oid !== t.oid || f.exec !== (t.mode === "100755")) dirty.add(r);
				}
			} else dirty.add(r); // a fifo, socket or device where the tip has a file
		}
	};
	walk(resolve(worktree), "", false);
	for (const path of tree.keys()) if (!seen.has(path)) dirty.add(path); // deleted
	return [...dirty].sort();
};
// The same against a tip fresh() fetches first from src (a repo path, or { gitDir } for a contained job's own git dir),
// into a clean repo that goes after. format: the object format when src is a job's.
export const dirtyAgainst = (src, worktree, tip, { format } = {}) => {
	if (!tip || !SHA_RE.test(tip)) return null;
	const c = fresh(src, [tip], { format });
	try {
		return c.ok ? worktreeDirty(c.dir, worktree, tip) : null;
	} finally {
		drop(c.dir);
	}
};
// The repo's .git, from the repo's own checkout (a folder the Mac owns; never a container's .git file).
export const commonDir = (repo) => {
	const r = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	return r.ok && r.out ? r.out : null;
};
// A ref's sha, read without peeling (no object is read, so no replace or forged object can change it). null if none.
export const refSha = (repo, ref, opts) => {
	const r = git(repo, ["rev-parse", "--verify", "-q", "--end-of-options", ref], opts);
	return r.ok && SHA_RE.test(r.out) ? r.out : null;
};
// The branch checked out in the repo's main checkout (its HEAD, in the common .git: read-only to every container).
export const mainBranch = (repo) => gitOut(repo, ["symbolic-ref", "--short", "HEAD"]);

// What a container could have planted that redirects a read: every replace ref, a grafts file, an alternates
// entry, a shallow file. [] when clean; else each entry named ("refs/replace/<sha>", "info/grafts: <first line>", …).
export const poison = (repo) => {
	const common = commonDir(repo);
	if (!common) return [`${repo}: not a git repo`];
	const out = [];
	const reps = git(repo, ["for-each-ref", "--format=%(refname)", "refs/replace/"]);
	if (!reps.ok) out.push(`refs/replace: unreadable (${reps.err.split("\n")[0]})`);
	for (const r of reps.out.split("\n").filter(Boolean)) out.push(r);
	// A loose file for-each-ref skipped (a malformed name) still counts.
	const walk = (d, rel) => {
		let ents = [];
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const p = `${rel}/${e.name}`;
			if (e.isDirectory()) walk(join(d, e.name), p);
			else if (!out.includes(p)) out.push(p);
		}
	};
	walk(join(common, "refs", "replace"), "refs/replace");
	const lines = (p) => {
		try {
			return readFileSync(p, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
		} catch {
			return existsSync(p) ? ["(unreadable)"] : [];
		}
	};
	for (const [rel, what] of [
		["info/grafts", "info/grafts"],
		["objects/info/alternates", "objects/info/alternates"],
		["objects/info/http-alternates", "objects/info/http-alternates"],
		["shallow", "shallow"],
	]) {
		const p = join(common, rel);
		const l = lines(p);
		if (l.length) for (const x of l.slice(0, 5)) out.push(`${what}: ${x}`);
		else if (existsSync(p) && rel === "info/grafts") {
			try {
				if (statSync(p).size) out.push(`${what}: present`);
			} catch {}
		}
	}
	return out;
};
export const poisonWhy = (what, repo, entries) =>
	`${what}: refused: ${repo}'s .git has ${entries.slice(0, 6).join("; ")}${entries.length > 6 ? `; and ${entries.length - 6} more` : ""}. ` +
	`A replace ref, grafts file or alternates entry redirects what git reads, and a contained job can write the .git: the user removes it (after looking at who made it) before anything is landed or deployed.`;

// The structural fix: a fresh repo at dir (made if absent: a temp folder) holding only shas, fetched from src by the pack protocol,
// each at refs/pinned/<sha>. { ok, dir, err }. A sha src doesn't have, or whose objects don't hash right, fails it.
// bare: no work tree (gates); else a work tree, nothing checked out (the land checks out the tip to rebase it).
// src: a repo path (the Mac's own), or { gitDir } (a contained job's own git dir: fetchFromJob); format: the object
// format when src is a job's (its repo's).
// unsealed: dir is a job's own git dir being made (makeJobRepo, before any container exists).
export const fresh = (src, shas, { dir, bare = true, prefix = "log-clean-", format, unsealed } = {}) => {
	const d = dir ?? mkdtempSync(join(tmpdir(), prefix));
	const fmt = (typeof src === "string" && gitOut(src, ["rev-parse", "--show-object-format"])) || format || "sha1";
	const init = spawnSync("git", ["init", "-q", ...(bare ? ["--bare"] : []), `--object-format=${fmt}`, "--template=", resolve(d)], { encoding: "utf8", cwd: "/", env: safeEnv() });
	if (init.status !== 0) return { ok: false, dir: d, err: `git init failed: ${(init.stderr ?? "").trim()}` };
	return { ...fetchShas(d, src, shas, { unsealed }), dir: d };
};
// More shas from src into a repo fresh() made, the same way: { ok, err }.
// src as for fresh(): a repo path, or { gitDir } for a contained job's own git dir (fetchFromJob).
// A job's git dir is never read at set time (BRIEF-safegit-6): unsealed (makeJobRepo) fetches from a repo only.
export const fetchShas = (dir, src, shas, opts = {}) => {
	if (src && typeof src === "object") {
		if (opts.unsealed) return { ok: false, err: "a job's git dir is never read while another job's git dir is made (BRIEF-safegit-6)" };
		return fetchFromJob(dir, src.gitDir, shas, opts);
	}
	return fetchPack(dir, resolve(src), shas, UPLOAD_PACK, src, opts);
};
const fetchPack = (dir, from, shas, uploadPack, name, { unsealed } = {}) => {
	const want = [...new Set(shas.filter(Boolean))];
	if (!want.length || want.some((s) => !SHA_RE.test(s))) return { ok: false, err: "fresh: no sha, or not a full sha" };
	const f = git(dir, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", `--upload-pack=${uploadPack}`, from, ...want.map((s) => `+${s}:refs/pinned/${s}`)], { timeout: 600_000, unsealed });
	if (!f.ok) return { ok: false, err: `fetch from ${name} failed: ${f.err.split("\n").slice(-1)[0]}` };
	for (const s of want) if (refSha(dir, `refs/pinned/${s}`, { unsealed }) !== s) return { ok: false, err: `fetch from ${name}: ${s.slice(0, 7)} missing` };
	return { ok: true };
};
// The source side of that fetch. git clears GIT_GRAFT_FILE, GIT_NO_REPLACE_OBJECTS and GIT_CONFIG_PARAMETERS for the
// upload-pack of a local repo, so without this it would walk the source's history through its grafts, replace refs
// and commit-graph: never a forged view here (index-pack hashes every object and checks the wanted history arrived
// whole), but a fetch that fails. With it, a forged commit-graph in the source is simply not read.
const UPLOAD_PACK = ["env", ...Object.entries(SAFE_ENV).map(([k, v]) => `${k}=${v}`), "git", ...SAFE_FLAGS, "upload-pack"].join(" ");
const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
export const drop = (dir) => {
	if (dir) rmSync(dir, { recursive: true, force: true });
};

// Run git in repo (the Mac's main checkout: its own .git, refs, index and work tree) reading objects only from the
// clean repo at dir: GIT_OBJECT_DIRECTORY is dir's, and no alternates. What it checks out is what fresh() hashed.
export const fromClean = (repo, dir, args, opts = {}) => {
	const objects = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
	if (!objects.ok || !objects.out) return { ok: false, out: "", raw: "", err: `no objects folder in ${dir}` };
	return git(repo, args, { ...opts, env: { ...(opts.env ?? {}), GIT_OBJECT_DIRECTORY: objects.out } });
};

// ---- A contained job's own git dir (BRIEF-safegit-2) ----
// A contained job never mounts any part of a repo's .git: the Mac makes it a git dir of its own at set time (jobGitDir:
// <home>/contained/<id>/git, a bare repo seeded by fresh() from the repo's HEAD sha, so no hardlink, alternate or shared
// object), and its worktree is a checkout of that (workers/jobs.mjs makeWorktree). The container mounts that git dir
// and the worktree read-write, nothing else of any repo (workers/contained). Everything in the job's git dir is then the
// container's word, so the Mac never runs git in it (nor in the worktree) and never writes into it; it reads it three
// ways only:
//   jobRef: a ref file (or packed-refs), read by fs: no symlink in its path, a regular file, a full sha;
//   fetchFromJob: the pack protocol, from a shim repo the Mac makes in its own temp folder whose object store is the
//     job's objects/ (GIT_OBJECT_DIRECTORY): the job's config, hooks, refs, logs, info/grafts, shallow, replace refs and
//     packed-refs are never read; its commit-graph, multi-pack-index and bitmaps are off (SAFE_FLAGS); index-pack on
//     the receiving side hashes every object (transfer.fsckObjects), so the wanted sha arrives as itself or not at all;
//     and a job dir with an alternates entry, or a symlink where objects live, is refused, naming it (jobPoison);
//   rmJobDir: rmSync, which unlinks a symlink and never descends one, after the container is gone.

// The job's own git dir under a home.
export const jobGitDir = (home, id) => join(home, "contained", String(id), "git");

const linkFree = (root, rel) => {
	let p = root;
	for (const part of rel.split("/")) {
		if (!part || part === "." || part === "..") return null;
		p = join(p, part);
		try {
			if (lstatSync(p).isSymbolicLink()) return null;
		} catch {
			return null;
		}
	}
	return p;
};
// A small regular file, opened without following a symlink (O_NOFOLLOW) or blocking on a fifo: its text, or null.
const readPlain = (p, max = 1 << 20) => {
	let fd;
	try {
		fd = openSync(p, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > max) return null;
		const b = Buffer.alloc(st.size);
		const n = readSync(fd, b, 0, st.size, 0);
		return b.subarray(0, n).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};
// A ref's sha in a job's git dir (refs/heads/job/<id>), read by fs only: the loose file, else its packed-refs line. No
// symbolic ref, no symlink anywhere on the path, nothing but a full sha. null if none.
export const jobRef = (gitDir, ref) => {
	if (!gitDir || !/^refs\/[\w./+-]+$/.test(ref) || ref.split("/").some((x) => !x || x === "." || x === ".." || x.endsWith(".lock"))) return null;
	const loose = linkFree(gitDir, ref);
	if (loose) {
		const t = readPlain(loose, 4096)?.trim();
		if (t !== undefined) return SHA_RE.test(t) ? t : null;
	}
	const packed = linkFree(gitDir, "packed-refs");
	const text = packed && readPlain(packed, 64 << 20);
	if (!text) return null;
	for (const line of text.split("\n")) {
		const [sha, name] = line.trim().split(" ");
		if (name === ref && SHA_RE.test(sha)) return sha;
	}
	return null;
};
// What in a job's git dir would make fetchFromJob read outside the job's objects: objects/ not a plain folder, an
// alternates or http-alternates entry, a symlink in objects/, objects/pack or objects/info, or in a loose objects/xx
// folder. [] when none, else each named.
export const jobPoison = (gitDir) => {
	const out = [];
	const objects = join(gitDir ?? "", "objects");
	let st;
	try {
		st = lstatSync(objects);
	} catch {
		return [`objects: missing`];
	}
	if (st.isSymbolicLink()) return [`objects: a symlink (to ${safeReadlink(objects)})`];
	if (!st.isDirectory()) return [`objects: not a folder`];
	const scan = (d, rel, depth) => {
		let ents = [];
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents) {
			const p = join(d, e.name);
			const r = `${rel}/${e.name}`;
			if (e.isSymbolicLink()) out.push(`${r}: a symlink (to ${safeReadlink(p)})`);
			else if (e.isDirectory() && depth > 0) scan(p, r, depth - 1);
		}
	};
	scan(objects, "objects", 1); // objects/xx/*, objects/pack/*, objects/info/*
	for (const f of ["info/alternates", "info/http-alternates"]) {
		const p = join(objects, f);
		if (!existsSync(p) && !isLink(p)) continue;
		const t = readPlain(p);
		const first = t?.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
		out.push(`objects/${f}${first ? `: ${first}` : ""}`);
	}
	return [...new Set(out)];
};
const isLink = (p) => {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
};
const safeReadlink = (p) => {
	try {
		return readlinkSync(p);
	} catch {
		return "?";
	}
};
export const jobPoisonWhy = (what, gitDir, entries) =>
	`${what}: refused: the job's git dir ${gitDir} has ${entries.slice(0, 6).join("; ")}${entries.length > 6 ? `; and ${entries.length - 6} more` : ""}. ` +
	`Its objects are read only from its own objects/ folder; an alternates entry or a symlink there points the read at a folder the container chose. The user looks at it; the job is kept.`;
// Shas from a job's git dir into dir (a repo the Mac made: fresh()), by the pack protocol from a shim: { ok, err }.
export const fetchFromJob = (dir, gitDir, shas, opts = {}) => {
	const bad = jobPoison(gitDir);
	if (bad.length) return { ok: false, err: jobPoisonWhy("fetch", gitDir, bad) };
	const shim = mkdtempSync(join(tmpdir(), "log-jobshim-"));
	try {
		const init = spawnSync("git", ["init", "-q", "--bare", "--template=", resolve(shim)], { encoding: "utf8", cwd: "/", env: safeEnv() });
		if (init.status !== 0) return { ok: false, err: `git init failed: ${(init.stderr ?? "").trim()}` };
		const up = [
			"env",
			...Object.entries(SAFE_ENV).map(([k, v]) => `${k}=${v}`),
			`GIT_OBJECT_DIRECTORY=${shq(resolve(gitDir, "objects"))}`,
			"git",
			...SAFE_FLAGS,
			"-c", "uploadpack.allowAnySHA1InWant=true",
			"upload-pack",
		].join(" ");
		return fetchPack(dir, shim, shas, up, `the job's git dir ${gitDir}`, opts);
	} finally {
		rmSync(shim, { recursive: true, force: true });
	}
};
// Remove a job's git dir (or its worktree): rmSync never follows a symlink, it unlinks it. { ok, err }.
export const rmJobDir = (p) => {
	if (!p) return { ok: true };
	try {
		rmSync(p, { recursive: true, force: true });
		return { ok: true };
	} catch (e) {
		return { ok: false, err: String(e.message) };
	}
};
