// Job records: the one thing Rexcel leaves behind for log. log writes formulas (`rexcel set` / `rexcel rm`); Rexcel
// runs them and keeps one record per job; log reads the records. Nothing else crosses.
//
// A job is one formula on one cel: it opens when a formula appears or changes in $REXCEL_HOME/macros and closes when
// it ends (DONE:, FAILED:, VERIFIED:), when the cel exits or closes, when its lease expires, or when the formula is
// replaced or removed. A reused cel gets a new job, so it never carries the previous job's name.
//
// Storage: one file per job, $REXCEL_HOME/jobs/<id>.json. Chosen over one jobs.jsonl because a record is updated
// several times while its job runs (start, each turn, the checker's verdict, the token join minutes later) by two
// writers (`rexcel set` creates it queued, events.mjs fills it in): a file per job is replaced atomically (write, then
// rename) without rewriting or locking the others, and `ls -t jobs | head` or `cat jobs/<id>.json` is all log needs.
// id: <set time, local, YYYYMMDD-HHMMSS>-<address>, e.g. 20300102-140500-1.0 (an address alone repeats; with the second
// it was set it doesn't, and it sorts by time).
//
// A record: { id, formula, kind: agent|shell, addr, block, cwd, brief, todo, name, checks (the address a checker's
// formula reads with -b), agent, model, set, start, end, wall (ms), outcome, result, verdict { outcome, result, at, job },
// retries, runs: [{ start, end, outcome, result }], events: [{ at, kind, text }], usage { calls, input, output,
// cacheRead, cacheWrite, cacheWrite1h, tokens, cost, unpriced, models, sessions, confidence, why, at }, closed (when it
// closed), closedBy (why: its outcome, or replaced / removed), replacedBy { job, name, at } (the job set in its place;
// `rexcel set` refuses a working cel without --replace), stuck (when the watchdog last found it stuck),
// "result-source" (an agent job's last run: "message" when its mark was read after the echo of its own message,
// "fallback" when that echo wasn't on screen and a mark no record on the cel had yet counted), setBy ("macros": the
// watcher opened it on seeing the formula, so its set may trail the message; resultFrom), fixed (a note on a record
// corrected afterwards, with a "fixed" event: `rexcel fix ID` marks it refix and the watcher re-reads its transcript),
// from (the log thread that set it: `rexcel set --from ID`, else $REXCEL_THREAD, which log's bash tool sets per thread;
// its notes go to that thread as well as the main chat), and for a `rexcel set --worktree` job (see Worktrees): repo,
// worktree, branch, base, landed { commit, onto, count, at, left } once `rexcel land` lands it, tidied { at, worktree,
// branch } once `rexcel tidy` removes it unlanded }, cleaned { at, gone, stayed, branchInRepo, worktreeGone } once its
// own residue went at its close (see Job-end cleanup; gitDirWas then names a contained job's git dir that went), continues
// (the id of the record whose agent, worktree, scratch and container a rename or a rerun carried over to this one) and
// scratch (that scratch folder, when it is another record's), and (see Job trailer) transcript, the path of its Claude Code session's
// .jsonl, and commits, the hashes whose "Job:" trailer names it. No result older than its set time is ever a job's (resultFrom). A run marked
// adopted: true was seen only as it ended (its start went to the job this one replaced, or came while the watcher was
// away). Lists (`rexcel jobs`, /api/jobs) show "waiting on ADDR" for a job engine.lua's "waits" records have waiting.
// model: the model the job's agent runs on: `rexcel set --model` (haiku|sonnet|opus) when given, then what engine.lua
// saw it run on once its message was delivered (its "cwds" record; "default" for an agent started without --model, which the
// token join then names from its transcript); modelWanted and modelWarning ("agent runs on X, not Y") when --model asked
// for another and the formula had no /clear to restart the agent on it.
// cwd: the folder `rexcel set` gave, then (an agent job, once its message is delivered) the folder its agent really ran
// in (engine.lua's "cwds" records); warning "agent runs in X, not DIR" and cwdWanted DIR when --cwd asked for another.
// outcome: queued (set, not started), waiting (a cel it reads with -b is still busy; waitingOn names it, e.g. "1.00",
// and the outcome goes back once that cel settles), running, stopped (an agent ended its turn without a mark; still open), DONE,
// FAILED, VERIFIED (its own line, or a checker's verdict on a DONE), lease expired, exited, closed (its cel), replaced,
// removed. A job with -b refs (a checker, or a shell formula that follows a cel) stands: it reruns whenever that cel
// settles, keeps each run, and closes only when its formula is replaced or removed.
//
// Tokens and cost come from the Claude Code session the job ran in (~/.claude/projects/*/*.jsonl and their
// subagents/, message.usage, one per message.id), counted between the job's start and end, priced from PRICES. The
// session is found by the cel's block id (Rex's SessionStart hook prints REX_BLOCK=… into every Claude Code session),
// the job's message among the session's prompts, and the time. confidence: high (block and message), medium (one of
// the two), low (time and folder only), none.
import { closeSync, constants as fsc, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { withJobTrailer } from "./container/trailer.mjs";
import { dirtyAgainst, fresh, git as sgit, jobRef, refSha, sealed } from "./safegit.ts";
import { containerOf, dataChanged, git, runningContainers, short, tilde } from "./jobs-shared.ts";
import { byKey, set as setRecord } from "../server/state.ts";
import { readUsage } from "./jobs-usage-schema.ts";
import { putJobRun } from "../server/runs.ts";
export { withJobTrailer };

export const ADDR = /^[01]*\.[01]*$/;
const pad = (n, w = 2) => String(n).padStart(w, "0");

// ---- The macros file: the only registry ----

// address -> formula, as engine.lua reads it.
export const parseMacros = (text) => {
	const m = new Map();
	for (const line of String(text ?? "").split("\n")) {
		const x = line.match(/^\s*([01]*\.[01]*)\s*=\s*(.*?)\s*$/);
		if (x && x[2]) m.set(x[1], x[2]);
	}
	return m;
};
// The addresses a formula reads with -b (a checker reads its builder).
// "-b ADDR" only as a word of its own: a file name like notes-b.md is not a reference to cel ".".
export const refsOf = (formula) => [...String(formula).matchAll(/(?:^|\s)-b[\s=]*([01]*\.[01]*)/g)].map((m) => m[1]);
// The first *.md a formula names: its brief.
// A brief the formula names: a .md in a briefs/ folder or named BRIEF-*, not any .md it mentions (an output
// file like REPORT.md is no brief). Any other file is a brief only by --task.
export const briefIn = (formula) => [...String(formula).matchAll(/[A-Za-z0-9_./~-]+\.md/g)].map((m) => m[0]).find((p) => /(^|\/)briefs\/|(^|\/)BRIEF[-_][^/]*$/.test(p));
const expand = (p, cwd) => {
	if (!p) return undefined;
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	if (p.startsWith("/")) return p;
	return cwd ? join(cwd, p) : p;
};
// The todo a brief names on a line of its own, "Todo: ID".
export const todoOf = (path) => {
	try {
		return readFileSync(path, "utf8").match(/^[ \t]*Todo:[ \t]*([A-Za-z0-9_.-]+)[ \t]*$/m)?.[1];
	} catch {
		return undefined;
	}
};
// The paths a brief names on its "Files:" line (comma-separated, relative to its repo: the nearest folder above the
// brief holding .git), as absolute paths without a trailing slash; undefined for a brief without one.
export const repoOf = (path) => {
	for (let d = dirname(path); ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return d;
		if (dirname(d) === d) return dirname(path);
	}
};
export const filesOf = (path) => {
	let line;
	try {
		line = readFileSync(path, "utf8").match(/^[ \t]*Files:[ \t]*(.*?)[ \t]*$/m)?.[1];
	} catch {
		return undefined;
	}
	if (!line) return undefined;
	const repo = repoOf(path);
	const files = line
		.split(",")
		.map((p) => p.trim().replace(/^\.\//, "").replace(/\/+$/, ""))
		.filter(Boolean)
		.map((p) => (p.startsWith("/") ? p : p.startsWith("~/") ? join(homedir(), p.slice(2)) : join(repo, p)));
	return files.length ? files : undefined;
};
// The paths two Files lists share: the same path, or a folder in one holding a path in the other (the narrower one).
export const sharedFiles = (a = [], b = []) => {
	const within = (p, d) => p === d || p.startsWith(`${d}/`);
	const out = new Set();
	for (const x of a) for (const y of b) if (within(x, y)) out.add(x);
	else if (within(y, x)) out.add(y);
	return [...out];
};
// ---- Briefs ----
// Briefs live in ~/Workers/briefs, which only threads on the Mac write (no container mounts it) and which is no git tree.
// A brief is copied into a job's branch at set time (briefCommit), so the job's own copy is the one it reads.
export const briefsDir = (h = homedir()) => join(h, "Workers", "briefs");
// The bytes of a regular file of at most 1 MiB (a symlink is not one). { bytes } | { why }.
export const BRIEF_MAX = 1 << 20;
export const readRegular = (path) => {
	try {
		const st = lstatSync(path);
		if (!st.isFile()) return { why: `${tilde(path)} is not a regular file` };
		if (st.size > BRIEF_MAX) return { why: `${tilde(path)} is over ${BRIEF_MAX} bytes` };
		return { bytes: readFileSync(path) };
	} catch (e) {
		return { why: `${tilde(path)}: ${e.code ?? e.message}` };
	}
};
// The bytes of a brief: directly in ~/Workers/briefs, a regular file, at most 1 MiB. { bytes } | { why }.
export const readBrief = (path, h = homedir()) => {
	const dir = briefsDir(h);
	if (dirname(path) !== dir) return { why: `${tilde(path)} is not in ${tilde(dir)}` };
	return readRegular(path);
};
// A job's brief, for its worktree (makeWorktree): only one in ~/Workers/briefs. undefined (no brief there), { name,
// bytes } or { why } (one there that can't be read: the set is refused).
export const briefFor = (job) => {
	if (!job.brief || dirname(job.brief) !== briefsDir()) return undefined;
	const r = readBrief(job.brief);
	return r.why ? r : { name: basename(job.brief), bytes: r.bytes };
};
// The commit that puts a job's brief in its branch, as briefs/<name>, on top of base: made by the Mac at set time,
// before the worktree is checked out (so no git runs in the worktree, and none in a job's git dir once its container
// can write it), from objects alone: hash-object, mktree, commit-tree. run(args, input) is git in the repo (an
// uncontained job) or the job's own git dir (a contained one, still the Mac's). { sha } (base itself when the repo
// has those bytes there already) | { why }.
export const briefCommit = (run, base, { name, bytes }, job) => {
	const blob = run(["hash-object", "-w", "--no-filters", "--stdin"], bytes);
	if (!blob.ok) return { why: `hash-object: ${blob.err}` };
	const ls = (t) => {
		const r = run(["ls-tree", "-z", t]);
		if (!r.ok) return null;
		return r.raw
			.split("\0")
			.filter(Boolean)
			.map((l) => {
				const tab = l.indexOf("\t");
				const [mode, type, sha] = l.slice(0, tab).split(" ");
				return { mode, type, sha, name: l.slice(tab + 1) };
			});
	};
	const root = ls(`${base}^{tree}`);
	if (!root) return { why: `reading ${short(base)}'s tree failed` };
	const dir = root.find((e) => e.name === "briefs");
	if (dir && dir.type !== "tree") return { why: "briefs in the repo is not a folder" };
	const inside = dir ? ls(dir.sha) : [];
	if (!inside) return { why: "reading the repo's briefs/ failed" };
	const have = inside.find((e) => e.name === name);
	if (have && have.type !== "blob") return { why: `briefs/${name} in the repo is not a file` };
	if (have?.mode === "100644" && have.sha === blob.out) return { sha: base, same: true };
	const mk = (entries) => run(["mktree", "-z"], entries.map((e) => `${e.mode} ${e.type} ${e.sha}\t${e.name}\0`).join(""));
	const sub = mk([...inside.filter((e) => e.name !== name), { mode: "100644", type: "blob", sha: blob.out, name }]);
	if (!sub.ok) return { why: `mktree: ${sub.err}` };
	const top = mk([...root.filter((e) => e.name !== "briefs"), { mode: "040000", type: "tree", sha: sub.out, name: "briefs" }]);
	if (!top.ok) return { why: `mktree: ${top.err}` };
	const msg = withJobTrailer(`brief: briefs/${name}, copied from ~/Workers/briefs at set time\n${job.todo ? `\nTodo: ${job.todo}\n` : ""}`, job.id);
	const c = run(["commit-tree", top.out, "-p", base, "-F", "-"], msg);
	if (!c.ok) return { why: `commit-tree: ${c.err}` };
	return { sha: c.out };
};
// rexcel move-briefs: the briefs still in ~/Code/log/briefs (one step after the land) go to
// ~/Workers/briefs. Regular files only (a symlink or folder is left, and said); one not in git moves, one git has is
// copied (git's record stays, read-only to every container); a name taken by other bytes keeps both (code-X). Never
// leaves a symlink. Returns lines.
export const moveBriefs = (repo = join(homedir(), "Code", "log"), h = homedir()) => {
	const from = join(repo, "briefs");
	const to = briefsDir(h);
	const out = [];
	let names;
	try {
		if (!lstatSync(from).isDirectory()) return [`${tilde(from)} is not a folder; nothing to move`];
		names = readdirSync(from);
	} catch {
		return [`no ${tilde(from)}; nothing to move`];
	}
	mkdirSync(to, { recursive: true });
	const tracked = new Set(sgit(repo, ["ls-files", "-z", "--", "briefs/"]).raw?.split("\0").filter(Boolean) ?? []);
	for (const n of names.sort()) {
		const src = join(from, n);
		const st = lstatSync(src);
		if (!st.isFile()) {
			out.push(`left ${tilde(src)}: not a regular file`);
			continue;
		}
		let fd;
		let bytes;
		try {
			fd = openSync(src, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
			if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
			bytes = readFileSync(fd);
		} catch (e) {
			out.push(`left ${tilde(src)}: ${e.code ?? e.message}`);
			continue;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		let dst = join(to, n);
		let same = false;
		try {
			const o = lstatSync(dst);
			same = o.isFile() && readFileSync(dst).equals(bytes);
			if (!same) dst = join(to, `code-${n}`);
		} catch {}
		if (!same) {
			try {
				writeFileSync(dst, bytes, { flag: fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, mode: st.mode & 0o644 });
			} catch (e) {
				out.push(`left ${tilde(src)}: ${tilde(dst)}: ${e.code ?? e.message}`);
				continue;
			}
		}
		const git = tracked.has(`briefs/${n}`);
		if (!git) rmSync(src);
		out.push(`${git ? "copied" : "moved"} ${tilde(src)} -> ${tilde(dst)}${same ? " (there already)" : ""}${git ? " (git keeps its record)" : ""}`);
	}
	return out;
};
// A job's fields that follow from its formula (and the overrides `rexcel set` was given).
export const describe = (addr, formula, { cwd, name, brief, todo } = {}) => {
	const agent = formula.startsWith(">");
	const checks = refsOf(formula)[0];
	const path = expand(brief ?? briefIn(formula), cwd);
	const b = path && basename(path, ".md");
	return {
		formula,
		kind: agent ? "agent" : "shell",
		addr,
		...(cwd && { cwd }),
		...(path && { brief: path }),
		todo: todo ?? (path ? todoOf(path) : undefined),
		name: name ?? (b ? (agent && checks ? `${b}-check` : b) : `cel-${addr}`),
		...(checks && { checks }),
	};
};

// ---- The store ----

export const jobId = (at, addr) => {
	const d = new Date(at);
	return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${addr}`;
};
// Outcomes that end a job (the rest leave it open).
// ended: the cel went back to a bare shell (its agent exited) without a result line.
export const FINAL = new Set(["DONE", "FAILED", "VERIFIED", "lease expired", "exited", "ended", "closed", "replaced", "removed"]);
export const OK = new Set(["DONE", "VERIFIED"]);
export const FAIL = new Set(["FAILED", "lease expired", "exited", "ended", "closed"]);

export const openStore = (home) => {
	const dir = join(home, "jobs");
	mkdirSync(dir, { recursive: true });
	let cache = { key: "", jobs: [] };
	const file = (id) => join(dir, `${id}.json`);
	const read = (id) => {
		try {
			const j = JSON.parse(readFileSync(file(id), "utf8"));
			if (j.usage !== undefined) j.usage = readUsage(j.usage);
			return j;
		} catch {
			return undefined;
		}
	};
	// Every record, oldest first; cached until the folder changes (every write is a rename into it, which changes its
	// mtime) or this process writes one.
	let writes = 0;
	const all = () => {
		let key = "";
		try {
			key = `${statSync(dir).mtimeMs}:${writes}`;
		} catch {}
		if (key && key === cache.key) return cache.jobs;
		let names = [];
		try {
			names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
		} catch {}
		const jobs = names.map((n) => read(n.slice(0, -5))).filter(Boolean);
		cache = { key, jobs };
		return jobs;
	};
	const write = (job) => {
		writes++;
		const tmp = `${file(job.id)}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(job, null, 1)}\n`);
		renameSync(tmp, file(job.id));
		try {
			putJobRun(job, home); // its run row in log.sqlite (server/runs.ts)
		} catch {}
		return job;
	};
	// Open: not closed yet (events.mjs closes a job once, with closed: <time> and closedBy: <why>).
	return { dir, read, all, write, open: () => all().filter((j) => !j.closed) };
};

// ---- Guarding a set (rexcel set) ----
// A working job: open, running, waiting on its inputs or queued to start, and its formula still the cel's (a record a
// watcher that was away left open, whose formula is gone, isn't). A stopped job (its turn ended without a mark) and a
// checker between runs (its last verdict) are not working: setting onto their cel replaces them, as before.
export const WORKING = new Set(["queued", "waiting", "running"]);
// A job that never started: no start, never "working" (its message may sit typed in the box, unsent); a give-up's run
// is one instant.
export const neverStarted = (j) =>
	!!j && !j.start && j.outcome !== "running" && !(j.events ?? []).some((e) => e.kind === "working") && !(j.runs ?? []).some((r) => r.start && r.end !== r.start);
// The log_state store "resend": address -> { formula, job, at }, for the engine (engine.lua, read each second): deliver this formula again, though the macros
// file didn't change (the same line set again on a job that never started).
// Message formulas only: a shell formula set again never has its command run again by this; it
// writes nothing and returns false.
export const isMessage = (formula) => /^\s*>/.test(String(formula ?? ""));
export const resend = (home, addr, job) => {
	if (!isMessage(job?.formula)) return false;
	setRecord("resend", addr, { formula: job.formula, job: job.id, at: Date.now() }, home);
	return true;
};
// The very same line set again onto refuse (the cel's working jobs): { same } the job whose run the new record takes,
// or { fresh } the never-started job it replaces and types again (a message formula only: a shell formula set again
// takes the running job and types nothing, as before set-enter-5, even if the watcher hasn't recorded its start yet).
export const sameFormula = (refuse, job) => {
	const sameAny = refuse.filter((j) => j.formula === job.formula).at(-1);
	return sameAny && isMessage(job.formula) && neverStarted(sameAny) ? { fresh: sameAny } : { same: sameAny };
};
export const workingJobs = (store, macrosText) => {
	const formulas = parseMacros(macrosText);
	return store.open().filter((j) => WORKING.has(j.outcome) && formulas.get(j.addr) === j.formula);
};
// What setting `job` onto its cel meets: refuse, the working jobs on that cel (the set is refused unless replace);
// overlaps, [{ job, shared }] for each working job elsewhere whose brief's Files share paths with the new brief's (not
// a job of the same brief, and not a checker on either side: a checker reads, it doesn't edit).
export const guard = (store, macrosText, job) => {
	const working = workingJobs(store, macrosText);
	const refuse = working.filter((j) => j.addr === job.addr);
	const mine = !job.checks && job.brief && filesOf(job.brief);
	const overlaps = [];
	if (mine)
		for (const j of working) {
			if (j.addr === job.addr || j.checks || !j.brief || j.brief === job.brief) continue;
			const shared = sharedFiles(mine, filesOf(j.brief));
			if (shared.length) overlaps.push({ job: j, shared });
		}
	return { refuse, overlaps };
};
// A todo already has a job: the latest record for `job`'s todo that holds its lease, or was set
// less than TODO_SET_MS before `now`. Two threads setting the job for one todo within minutes of each other is the
// collision this refuses; --replace overrides it. Not for a job with no todo, a checker (it shares its builder's brief,
// so its todo), or a record its setter ended on purpose (rexcel stop / rm).
// An open record blocks by its lease, never by its outcome's name. It holds the lease while its
// heartbeat (heartbeat(): the latest time anything was written of it) is under TODO_SET_MS old, or while its cel has a
// live agent (live: a run the watcher saw start and not end, or its container running). A record a
// rename left open "ended", with nothing alive behind it, refused every new job for its todo.
export const TODO_SET_MS = 10 * 60_000;
export const heartbeat = (j) =>
	Math.max(j.set ?? 0, j.start ?? 0, j.end ?? 0, j.stuck?.at ?? (typeof j.stuck === "number" ? j.stuck : 0), ...(j.events ?? []).map((e) => e.at ?? 0), ...(j.runs ?? []).flatMap((r) => [r.start ?? 0, r.end ?? 0]));
export const liveAgent = (j, running = runningContainers) => {
	const r = j.runs?.at(-1);
	if (r?.start && !r.end) return true;
	return !!j.contained && !!running()?.has(containerOf(j)); // a failed listing: not live here (todoGuard removes nothing)
};
export const todoGuard = (store, job, now = Date.now(), { live } = {}) => {
	if (!job.todo || job.checks) return undefined;
	let running = false; // listed once, when first needed (null: the listing failed)
	live ??= (j) => liveAgent(j, () => (running === false ? (running = runningContainers()) : running));
	return store
		.all()
		.filter((j) => j.todo === job.todo && !j.checks && j.id !== job.id && !["stopped", "removed"].includes(j.closedBy))
		.filter((j) => (j.closed ? now - (j.set ?? 0) < TODO_SET_MS : now - heartbeat(j) < TODO_SET_MS || live(j)))
		.sort((a, b) => (a.set ?? 0) - (b.set ?? 0))
		.at(-1);
};
const hhmm = (ms) => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`;
export const todoRefusal = (j) => `refused: todo ${j.todo} already has job ${j.id} in cel(${j.addr}), set ${hhmm(j.set ?? 0)}, ${j.outcome}`;
// ---- Stopping a job (rexcel stop) ----
// `rexcel stop ADDR` interrupts the cel (Escape to its agent, Ctrl-C to its shell) and closes its open record
// "stopped": its last run ends there, and an event says who stopped it and when. The formula stays, so the formula
// bar still says why the cel exists; a closed record isn't working, so a later `rexcel set` needs no --replace.
// rexcel closes the record before it sends the keys, so the watcher (events.mjs) finds no open job when the cel goes
// idle, and neither ends a run of its own nor tells log "stopped" without saying who.
export const stopJob = (job, at, by = "rexcel stop") => {
	const partly = partlyRun(job);
	const r = job.runs?.at(-1);
	if (r && !r.end) Object.assign(r, { end: at, outcome: "stopped" });
	Object.assign(job, { outcome: "stopped", closed: at, closedBy: "stopped" });
	job.end ??= at;
	if (job.start) job.wall = job.end - job.start;
	delete job.waitingOn;
	delete job.waitedFrom;
	job.events = [...(job.events ?? []), { at, kind: "stopped", text: `stopped by ${by}` }];
	if (partly) job.events.push({ at, kind: "closed", text: `stopped · ${partly}` });
	return job;
};

// ---- Partial runs ----
// fx's wording for an interrupted tool (its changelog, line 371): a job closed stopped, replaced or lease expired in
// the middle of its work says it "may have partly run", and whether its folder had uncommitted changes when it closed
// (git status there, then). Wording only: nothing reruns. undefined for a job that never started, or whose work ended
// on its own mark (a checker's last verdict, say) before it closed.
// A job's worktree is the container's to write (its .git file included): git never runs there, nor with it as a work
// tree; worktreeDirty (safegit.mjs) hashes its files in Node against its branch's tip, read in a clean repo
// Any other folder a container writes (sealed) gets no git status either.
export const uncommitted = (cwd, job) => {
	if (!cwd) return "its folder unknown";
	let n;
	// A data-repo job: its files under --cwd against the set-time hashes, in Node.
	if (job?.data?.base && cwd === job.data.cwd) {
		const c = existsSync(job.data.base) ? dataChanged(job) : undefined;
		if (!c || c.why) return `no hashes for ${tilde(cwd)}`;
		const k = c.paths.length;
		return k ? `${k} file${k === 1 ? "" : "s"} changed in ${tilde(cwd)}, not committed` : `no changes in ${tilde(cwd)}`;
	}
	if (job?.repo && job.worktree && job.branch && cwd === job.worktree) n = (job.gitDir ? ownDirty(job) : dirtyAgainst(job.repo, cwd, refSha(job.repo, `refs/heads/${job.branch}`)))?.length;
	else if (!job?.contained && !sealed(cwd)) {
		const st = sgit(cwd, ["status", "--porcelain", "--ignore-submodules=all"], { timeout: 3000 });
		n = st.ok ? st.out.split("\n").filter(Boolean).length : undefined;
	}
	if (n == null) return `no git status in ${tilde(cwd)}`;
	return n ? `${n} uncommitted change${n === 1 ? "" : "s"} in ${tilde(cwd)}` : `no uncommitted changes in ${tilde(cwd)}`;
};
// A contained job's worktree against its tip: the tip read from its own git dir (jobRef) and fetched from its objects
// into a clean repo (fetchFromJob), whose tree worktreeDirty compares with the files. [] clean, [paths] dirty, null unreadable.
const ownDirty = (job) => {
	const tip = jobRef(job.gitDir, `refs/heads/${job.branch}`);
	if (!tip || !existsSync(job.worktree)) return null;
	return dirtyAgainst({ gitDir: job.gitDir }, job.worktree, tip, { format: sgit(job.repo, ["rev-parse", "--show-object-format"]).out || "sha1" });
};
export const partlyRun = (job) => {
	if (!(job.runs?.length || job.start) || ["DONE", "VERIFIED", "FAILED"].includes(job.outcome)) return undefined;
	return `may have partly run · ${uncommitted(job.cwd, job)}`;
};

export const briefName = (j) => (j.brief ? basename(j.brief) : "no brief");
export const relTo = (repo, p) => (p.startsWith(`${repo}/`) ? p.slice(repo.length + 1) : p);

// ---- Supervision over the records ----

// key's failed runs within the window, since its last success (Sestoft's #ERR counts these). A run is one stretch of
// work in a job; key is the job's todo, else its name.
export const failStreak = (jobs, key, now = Date.now(), windowHours = 24) => {
	const runs = jobs.filter((j) => (j.todo ?? j.name) === key).flatMap((j) => j.runs ?? []).filter((r) => r.end).sort((a, b) => a.end - b.end);
	const lastOk = runs.findLast((r) => OK.has(r.outcome))?.end ?? 0;
	return runs.filter((r) => FAIL.has(r.outcome) && r.end > lastOk && r.end > now - windowHours * 3_600_000);
};

// ---- Tokens and cost from Claude Code's sessions ----

// The table, the session reader and the file walk are claudecode.mjs, shared with the Usage modal's Claude Code series.
// The engine's "waits" records (engine.lua waiting; log_state in log.sqlite): address -> { formula, on, since }.
export const readWaits = (home) => {
	try {
		return byKey("waits", home);
	} catch {
		return {};
	}
};
// A job's outcome as a list shows it: "waiting on ADDR" while the engine's "waits" has its formula waiting, else its outcome
// (a record still saying "waiting" after the wait ended shows what it goes back to).
export const shownOutcome = (job, waits = {}) => {
	const w = !job.closed && waits[job.addr];
	if (w && w.formula === job.formula && typeof w.on === "string") return `waiting on ${w.on}`;
	if (job.outcome === "waiting") return job.waitedFrom ?? "queued";
	return job.outcome;
};

// ---- GET /api/jobs[?from=<ms>&to=<ms>] ----
// { jobs: records whose set/start falls in the window (default: all), newest first, without events; outcome as
// shownOutcome gives it, so a job the engine has waiting reads "waiting on ADDR" }.
export const handleJobs = (store) => (req, res, url) => {
	if (url.pathname !== "/api/jobs" || req.method !== "GET") return false;
	const from = Number(url.searchParams.get("from")) || 0;
	const to = Number(url.searchParams.get("to")) || Infinity;
	const waits = readWaits(dirname(store.dir));
	const jobs = store
		.all()
		.filter((j) => {
			const at = j.start ?? j.set ?? 0;
			return at >= from && at <= to;
		})
		.map(({ events, ...j }) => ({ ...j, outcome: shownOutcome(j, waits), events: events?.length ?? 0 }))
		.reverse();
	res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ jobs }));
	return true;
};

// A checker reads another cel with -b, or its formula asks for VERIFIED:. It ends on VERIFIED:/FAILED:, never DONE:.
// Decided from the formula alone: a builder's brief may quote an earlier "VERIFIED: sha", so the brief is never read.
export const isChecker = (formula) => refsOf(formula).length > 0 || /VERIFIED:/.test(formula);
