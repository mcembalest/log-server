// Small helpers the other workers/jobs-*.mjs modules share: paths, git, the container CLI, Claude Code's trust file, a job's
// changed files. No module of jobs-*.mjs sits below this one (see jobs.mjs for the layers).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { logHome, worktreeRoot } from "../places.mjs";
import { basename, dirname, join } from "node:path";
import { changedPaths, dirtyAgainst, git as sgit, refSha, treeHashes } from "./safegit.mjs";

export const tilde = (p) => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);

export const DAY = 86_400_000;

export const git = (cwd, args, opts = {}) => sgit(cwd, args, { timeout: 60_000, ...opts });
export const short = (sha) => String(sha ?? "").slice(0, 8);

// Claude Code's trust, for the worktrees rexcel makes (log's call, BRIEF-worktrees addendum, main 21:46): a new worktree
// is a git folder Claude Code hasn't trusted (no inheritance from a trusted parent), so rexcel marks exactly that path
// trusted in ~/.claude.json (projects[<path>].hasTrustDialogAccepted) and removes the entry when the job lands or is
// tidied. No other project's entry is touched. Running Claude Code processes rewrite the file often: the write is a temp
// file in the same folder renamed over it, and rexcel set re-reads the entry just before starting the agent (jobs.mjs
// trust again once if it's gone). The key is the real path, as rexcel untrusted resolves it.
export const claudeConfig = () => join(homedir(), ".claude.json");
export const realOr = (p) => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};
const editClaudeConfig = (fn, file = claudeConfig()) => {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return { error: `no ${file}` };
	}
	const cfg = JSON.parse(text);
	if (!fn(cfg)) return { ok: true, unchanged: true };
	const tmp = join(dirname(file), `.${basename(file)}.rexcel-${process.pid}-${Date.now()}`);
	writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: statSync(file).mode & 0o777 });
	renameSync(tmp, file);
	return { ok: true };
};
export const isTrusted = (path, file = claudeConfig()) => {
	try {
		return JSON.parse(readFileSync(file, "utf8")).projects?.[realOr(path)]?.hasTrustDialogAccepted === true;
	} catch {
		return false;
	}
};
export const trustWorktree = (path, file = claudeConfig()) =>
	editClaudeConfig((cfg) => {
		const key = realOr(path);
		cfg.projects ??= {};
		if (cfg.projects[key]?.hasTrustDialogAccepted === true) return false;
		cfg.projects[key] = { ...(cfg.projects[key] ?? {}), hasTrustDialogAccepted: true };
		return true;
	}, file);
// Remove the entry for a worktree rexcel made (path is the job's worktree, which may already be gone).
export const untrustWorktree = (path, file = claudeConfig()) => {
	const root = worktreeRoot();
	const keys = [...new Set([path, realOr(path), join(realOr(root), basename(path))])];
	return editClaudeConfig((cfg) => {
		const hit = keys.filter((k) => cfg.projects && k in cfg.projects);
		for (const k of hit) delete cfg.projects[k];
		return hit.length > 0;
	}, file);
};

// A job's worktree (one whose branch is in the repo) against its branch's tip, fetched into a clean repo: worktreeDirty
// (no git runs in the worktree). Unreadable is dirty.
export const dirtyWorktree = (job, tip) => dirtyAgainst(job.repo, job.worktree, tip ?? refSha(job.repo, `refs/heads/${job.branch}`)) ?? ["(its files unreadable)"];

// A data-repo job's files changed under its --cwd since the set: { paths, left } | { why }.
export const dataChanged = (job) => {
	let base;
	try {
		base = JSON.parse(readFileSync(job.data.base, "utf8"));
	} catch (e) {
		return { why: `its set-time hashes ${tilde(job.data.base ?? "")} can't be read (${e.code ?? e.message})` };
	}
	if (base.id !== job.id || base.repo !== job.data.repo || base.rel !== job.data.rel) return { why: `${tilde(job.data.base)} is not this job's` };
	// Twice, the same both times, and no file that changed while it was read: a folder swapped (for a symlink, or aside)
	// mid-walk refuses rather than reading as files deleted. The commit then copies each path only as hashed (expect).
	const now = treeHashes(job.data.repo, job.data.rel);
	if (now.why) return { why: `hashing ${tilde(job.data.cwd)} failed: ${now.why}` };
	const again = treeHashes(job.data.repo, job.data.rel);
	const key = (m) => [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).join("\n");
	if (again.why || key(again.files) !== key(now.files)) return { why: `${tilde(job.data.cwd)} changed while it was hashed${again.why ? ` (${again.why})` : ""}` };
	const odd = [...now.files].filter(([, k]) => k === "?").map(([p]) => p);
	if (odd.length) return { why: `${odd.slice(0, 3).join(", ")}${odd.length > 3 ? ` and ${odd.length - 3} more` : ""} changed while read, or are not regular files` };
	const c = changedPaths(new Map(Object.entries(base.files ?? {})), now.files);
	const expect = new Map(c.commit.map((p) => [p, now.files.get(p) ?? "-"]));
	return { paths: c.commit, left: c.left, expect };
};

// A contained job is a worktree job whose agent runs in an Apple container (workers/contained; image log-worker, built by
// workers/container/build.sh) named containerName(id), on a network of the same name, both labelled log.job=<id>, with
// a scratch folder <home>/contained/<id>. The record keeps contained { name, image }. The container goes when the job
// ends (events.mjs, on close: cleanupJob), when it lands, and with `rexcel tidy` (tidyContainers: every log.job container
// or network whose job is closed, not running and held by no open record, and those jobs' scratch folders).
export const CONTAINER = process.env.CONTAINER || join(homedir(), ".local/container/bin/container");
// Runs of anything not a letter or digit become one "-", none at the end: Apple container refuses a name ending in "-"
// (cel(.) gives "…-."), so "20261117-183541-." is log-20261117-183541 and "…-1.000" stays log-…-1-000.
export const containerName = (id) => `log-${String(id).replace(/[^A-Za-z0-9]+/g, "-").replace(/-+$/, "")}`;
export const ctr = (args) => {
	if (!existsSync(CONTAINER)) return { ok: false, out: "", err: "no container CLI" };
	const r = spawnSync(CONTAINER, args, { encoding: "utf8", timeout: 60_000 });
	return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
// Stop and delete a job's container, then its network: { container, network } (true if it was there and went).
export const removeContainer = (job) => {
	const name = job.contained?.name ?? containerName(job.id);
	const c = ctr(["rm", "-f", name]);
	const n = ctr(["network", "rm", name]);
	return { container: c.ok, network: n.ok };
};
// The CLI's JSON list, [] when there is no CLI (no container can exist), or null when the CLI is there but its listing
// failed or wasn't JSON (unknown: BRIEF-cruft-jobend class 1 never reads that as "none running").
export const listJsonOrNull = (args) => {
	if (!existsSync(CONTAINER)) return [];
	const r = ctr(args);
	try {
		const v = r.ok ? JSON.parse(r.out || "[]") : null;
		return Array.isArray(v) ? v : null;
	} catch {
		return null;
	}
};
export const listJson = (args) => listJsonOrNull(args) ?? [];
// The containers that are running now, by name and by their log.job label (container ls; empty without the CLI), or
// null when the listing failed: then nothing is known to be stopped. Nothing removes one of these.
export const isRunning = (c) => [c?.status, c?.state, c?.status?.state].some((x) => String(x ?? "").toLowerCase() === "running");
export const runningOf = (list) =>
	list && new Set(list.filter(isRunning).flatMap((c) => [c?.configuration?.id, c?.id, c?.configuration?.labels?.["log.job"], c?.configuration?.labels?.["log.job"] && containerName(c.configuration.labels["log.job"])]).filter(Boolean));
export const runningContainers = () => runningOf(listJsonOrNull(["ls", "-a", "--format", "json"]));

export const scratchOf = (job, home = logHome()) => job.scratch ?? join(home, "contained", String(job.id));
export const containerOf = (job) => job.contained?.name ?? containerName(job.id);


// ---- Directory locks (mkdir), shared by a repo's landings and cleanups (withLock) and a data-repo job's land ----
// BRIEF-workers-tla-locks-cleanup (found by model checking): a lock is a folder made by mkdir, holding an "owner" file
// with its holder's token. A waiter that finds it gone between its mkdir and its stat (the holder just let go) tries
// mkdir again, never removes anything; a lock older than staleMs is broken by one breaker at a time, which checks again
// that it is the stale one it saw and renames it aside (breakStale); its holder
// removes it at the end only if the owner file still holds its token (someone broke it meanwhile: theirs now).
// acquireDirLock: { ok: true, token, release } | { ok: false, busy, reason }. waitMs: how long to keep trying (sleepMs
// apart); tries: mkdir attempts per round.
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockToken = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ownerOf = (dir) => {
	try {
		return readFileSync(join(dir, "owner"), "utf8");
	} catch {
		return undefined;
	}
};
// Break a stale lock (st: the stat that found it stale): true if this call took it away. One breaker at a time (a
// "<lock>.breaking" folder, itself stale after BREAK_STALE_MS), which stats the lock again under it: the one it saw
// stale, still stale, or nothing is done (a faster breaker took it and made a fresh one: eight processes racing for a
// stale lock showed two holders without this). Then it goes aside by one rename, checked to be that one, and is removed.
const BREAK_STALE_MS = 30_000;
const sameDir = (a, b) => a.ino === b.ino && a.dev === b.dev;
const breakStale = (lock, st, staleMs) => {
	const guard = `${lock}.breaking`;
	try {
		mkdirSync(guard);
	} catch (e) {
		try {
			if (e?.code === "EEXIST" && Date.now() - statSync(guard).mtimeMs > BREAK_STALE_MS) rmSync(guard, { recursive: true, force: true }); // a breaker died
		} catch {}
		return false;
	}
	try {
		let now;
		try {
			now = statSync(lock);
		} catch {
			return false;
		}
		if (!sameDir(now, st) || Date.now() - now.mtimeMs < staleMs) return false;
		const aside = `${lock}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
		try {
			renameSync(lock, aside);
		} catch {
			return false; // its holder let it go just now
		}
		let moved;
		try {
			moved = statSync(aside);
		} catch {}
		if (moved && (!sameDir(moved, st) || Date.now() - moved.mtimeMs < staleMs)) {
			// Not the stale one (its holder let it go and another made one, between the stat and the rename): back it goes.
			try {
				renameSync(aside, lock);
			} catch {} // another waiter already made a new lock: that one stays, and aside is left alone
			return false;
		}
		rmSync(aside, { recursive: true, force: true });
		return true;
	} finally {
		rmSync(guard, { recursive: true, force: true });
	}
};
export const acquireDirLock = (lock, { staleMs = 600_000, waitMs = 0, sleepMs = 500, tries = 5 } = {}) => {
	const until = Date.now() + waitMs;
	for (;;) {
		let busy = false;
		for (let i = 0; i < tries && !busy; i++) {
			try {
				mkdirSync(lock);
			} catch (e) {
				if (e?.code !== "EEXIST") return { ok: false, reason: `${lock}: ${e?.code ?? e?.message}` };
				let st;
				try {
					st = statSync(lock);
				} catch (e2) {
					if (e2?.code === "ENOENT") continue; // let go just now: mkdir again, never rm
					return { ok: false, reason: `${lock}: ${e2?.code ?? e2?.message}` };
				}
				if (Date.now() - st.mtimeMs < staleMs) busy = true;
				else breakStale(lock, st, staleMs);
				continue;
			}
			const token = lockToken();
			try {
				writeFileSync(join(lock, "owner"), token, { flag: "wx" });
			} catch {
				continue; // not ours after all (a broken lock put back over it): never removed here
			}
			const release = () => {
				if (ownerOf(lock) === token) rmSync(lock, { recursive: true, force: true });
			};
			return { ok: true, token, release };
		}
		if (Date.now() >= until) return { ok: false, busy: true, reason: `another holds ${lock}` };
		sleepSync(sleepMs);
	}
};
// fn under the lock: its value, or { ok: false, reason } when it can't be had.
export const withDirLock = (lock, opts, fn) => {
	const l = acquireDirLock(lock, opts);
	if (!l.ok) return { ok: false, reason: l.reason };
	try {
		return fn();
	} finally {
		l.release();
	}
};
// A lock in the repo's .git (shared by its worktrees): one landing at a time per repo, and a job-end cleanup never
// removes a worktree or git dir mid-land (cleanupJob); a lock older than 10 min is stale.
export const repoLockPath = (repo) => join(sgit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out || join(repo, ".git"), "rexcel-land.lock");
export const withLock = (repo, fn, { waitMs = 120_000, ...opts } = {}) => {
	const lock = repoLockPath(repo);
	const l = acquireDirLock(lock, { waitMs, ...opts });
	if (!l.ok) return { ok: false, busy: !!l.busy, reason: l.busy ? `another landing holds ${lock}` : l.reason };
	try {
		return fn();
	} finally {
		l.release();
	}
};
