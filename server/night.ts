// The night's fixed routine. At one local time (config `routine`, default 23:30) the server sets the routine's jobs
// as ordinary jobs, the way any thread would (`rexcel set` with a brief and a todo); there is no AI planning step, no
// Tonight card, no hourly ticks and no morning note: a fixed
// routine, no card. The jobs are listed in ROUTINE below or in the config's `jobs`; their reports go to each todo's
// owner as usual. NIGHT.md keeps the rule for what may run unattended.
// Config: log_state "night" ({ routine, enabled, beside, jobs }; `node state.mjs set night '<json>'`). State:
// log_state "night-state": { last (the
// night's date, named by the routine's own date), runs: [{ night, at, name, todo, kind, set|error, id, dir }] }. It
// fires at most once a night; after downtime it runs once on the next start if the time passed unfired, never twice.
// The morning list of landed commits (Todos) carries one line per job from nightResults(since).
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { constants as fsc, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { getDoc, setDoc } from "./state.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { logHome, placePath } from "./places.ts";
import { git as sgit, readIn } from "../workers/safegit.ts";
import { memoryDb, readTopic, stringOf } from "../memory/memtable.ts";

// The routine. A job with `brief` is set as `> Read /vetdb/brief.md and do it.` (or `formula`) in a cel beside
// `beside`. `todo` is the job's todo, whose owner hears its report.
//
// The night's folder (the class: the Mac never creates, renames or deletes by name inside a folder
// a container can write). A routine job's brief is a template in this repo (night/briefs/<x>.md: read-only to every
// container, changed only by a landed commit); the routine never reads ~/Workers/briefs, which the log shell writes.
// Before the job is set, the Mac makes its folder <log home>/vetdb/<night>/<job name> (fillNight) and fills it:
//   brief.md          the template with tonight's digest (digestOf: today's ~/Code/log commit subjects, today's
//                     decisions-history entries (the memory topic, memtable.mjs; git read by safegit's git)
//   UI.md             a copy of ~/Artifacts/Log/UI.md (readIn: a regular file, every folder on its way a real one)
//   night-log.sqlite  `db: true` only: a consistent copy of log.sqlite (VACUUM INTO, read-only on the source)
// then sets it with `--task <that folder>/brief.md`. workers/contained mounts that one folder (never the night's, never
// vetdb) read-only at /vetdb when the record's brief is there and the folder's name is the record's name
// (workers/mountlist.ts lists it). No container can write <log home>/vetdb or any parent of it (the mount lint,
// workers/mountlint-check.ts), so the Mac's mkdir, writes and deletes there go only where it means them to. The files exist when the
// container starts: no waiting. The server removes a folder once its job's record closes (reapCopies, every check), and
// the next routine's start removes any left from an earlier night (sweepCopies); each by lstat, only the names the Mac
// writes, never through a link, one try per folder so one bad entry can't stop the routine.
// vet-memos and rex-experiment are data-repo jobs: each --cwd must be a subfolder of ~/Artifacts (jobs.mjs dataCwd
// refuses the repo's top), has no worktree and doesn't land; the Mac commits its changes when it ends DONE. Their
// "job <id>: <cwd> (data-repo job)" line parses with jobIdOf like a worktree job's.
export const ROUTINE = [
	{ name: "vet-code", brief: "night/briefs/vet-code.md", cwd: "~/Code/log", todo: "vet-nightly-code", model: "sonnet", db: true, note: "the code and explainers part" },
	{ name: "vet-memos", brief: "night/briefs/vet-memos.md", cwd: "~/Artifacts/Log", todo: "vet-nightly-memos", model: "sonnet", note: "the memos part (a data-repo job on ~/Artifacts/Log)" },
	{ name: "rex-experiment", brief: "night/briefs/rex-experiment.md", cwd: "~/Artifacts/Log", todo: "rex-experiment", model: "sonnet", note: "the Rex experiment (a data-repo job on ~/Artifacts/Log)" },
];
export const COPY_NAME = "night-log.sqlite";
// beside: the cel the routine's jobs are set next to. "1.10" was gone from the layout, and every night failed
// ("? cel(1.10) is not in the layout"); now ".00", and a beside cel not in the layout falls back (besideFallback).
export const DEFAULTS = { routine: "23:30", enabled: true, beside: ".00", jobs: ROUTINE };
// The cel a job goes beside when the configured one isn't in the layout: from `rexcel cels` (the layout's cels), the
// default if it is there, else the first in address order other than cel(.1) and the one that failed. undefined: none.
export const NOT_IN_LAYOUT = /is not in the layout/;
export const besideFallback = (cels, wanted) => {
	const ok = [...new Set(cels)].filter((a) => /^[01]*\.[01]*$/.test(a) && a !== ".1" && a !== wanted).sort();
	return ok.includes(DEFAULTS.beside) ? DEFAULTS.beside : ok[0];
};

const pad = (n) => String(n).padStart(2, "0");
const dateOf = (t) => {
	const d = new Date(t);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const hm = (s) => {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? ""));
	return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};
const at = (date, min) => {
	const [y, m, d] = date.split("-").map(Number);
	return new Date(y, m - 1, d, Math.floor(min / 60), min % 60).getTime();
};

export const readConfig = (home) => {
	let c = {};
	try {
		c = getDoc("night", {}, home);
	} catch {}
	const out = { ...DEFAULTS };
	if (hm(c.routine) !== undefined) out.routine = c.routine;
	if (c.enabled === false) out.enabled = false;
	if (typeof c.beside === "string") out.beside = c.beside;
	if (typeof c.dbCopy === "string") out.dbCopy = c.dbCopy;
	if (Array.isArray(c.jobs)) out.jobs = c.jobs.filter((j) => j && typeof j.name === "string");
	return out;
};

// The night now belongs to: the date of the latest routine time that has come ("2030-01-02" from 23:30 that evening
// until 23:30 the next).
export const nightOf = (cfg, now) => {
	const today = dateOf(now);
	return now >= at(today, hm(cfg.routine)) ? today : dateOf(at(today, 12 * 60) - 86_400_000);
};

const tilde = (p) => (p ?? "").replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// The job as `rexcel set` arguments (the formula in the cel, the folder, the todo, the model). `dir`: the job's night
// folder (fillNight), whose brief.md it reads at /vetdb and whose path is its --task.
export const setArgs = (job, cfg, dir) => {
	const base = job.formula ?? `> Read /vetdb/${BRIEF_NAME} and do it${job.note ? ` (${job.note})` : ""}.`;
	const formula = job.db ? `${base} The database part reads /vetdb/${COPY_NAME}, a read-only copy of log.sqlite the Mac made before your container started (a snapshot from the start of this night's routine): open it with { readOnly: true }. If it isn't there, skip the database part and say so. Raise a gate only for a finding you can't fix within NIGHT.md's auto rules, never just to run.` : base;
	const task = job.brief ? ["--task", join(dir ?? "<log home>/vetdb/<night>/<name>", BRIEF_NAME)] : [];
	return ["set", "--beside", cfg.beside, formula, ...(job.cwd ? ["--cwd", tilde(job.cwd)] : []), ...task, ...(job.todo ? ["--todo", job.todo] : []), "--model", job.model ?? "sonnet", "--name", job.name];
};
// A consistent copy of the live log.sqlite (VACUUM INTO, read-only on the source) at `to`, a new name in a folder only
// the Mac writes (fillNight's): VACUUM INTO refuses a file that is there.
export const snapshotDb = (from, to) => {
	const db = new DatabaseSync(from, { readOnly: true });
	try {
		db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`);
	} finally {
		db.close();
	}
	return to;
};
// The job id in `rexcel set`'s output ("job <id>: <worktree>", on stderr).
export const jobIdOf = (out) => /(?:^|\n)job (\S+?): /.exec(String(out ?? ""))?.[1];

// ---- The night's folder: <log home>/vetdb/<night>/<job name> (see the top) ----

export const VETDB = "vetdb";
export const BRIEF_NAME = "brief.md";
export const UI_NAME = "UI.md";
// The only names the Mac writes in a job's night folder, and so the only ones it removes.
const MADE = new Set([BRIEF_NAME, UI_NAME, COPY_NAME]);
const NIGHT_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const TEMPLATE_RE = /^night\/briefs\/[A-Za-z0-9][\w.-]*\.md$/;
export const nightDir = (home, night, name) => join(home, VETDB, night, name);
const lst = (p) => {
	try {
		return lstatSync(p);
	} catch (e) {
		if (e.code === "ENOENT") return undefined;
		throw e;
	}
};
const realDir = (s) => s && s.isDirectory() && !s.isSymbolicLink();
// A folder of the Mac's: made here if missing (its parent must be one already), and a real folder, never a link.
const macDir = (p) => {
	if (!lst(p)) mkdirSync(p, { mode: 0o755 });
	if (!realDir(lst(p))) throw new Error(`${p}: not a folder (a link or a file): not used`);
};
// A file the Mac writes: a new name, never through a link.
const writeNew = (p, data) => writeFileSync(p, data, { flag: fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, mode: 0o644 });
// Remove a job's night folder: by lstat, only regular files named in MADE, then the folder. Anything else (a link, a
// folder, another name) is left and named; the folder stays then. A link is never followed, the folder itself included.
export const removeMade = (dir) => {
	const st = lst(dir);
	if (!st) return;
	if (!realDir(st)) throw new Error(`${dir}: ${st.isSymbolicLink() ? "a symlink" : "not a folder"}, not made by the Mac: left`);
	const left = [];
	for (const n of readdirSync(dir)) {
		const p = join(dir, n);
		const s = lst(p);
		if (s && MADE.has(n) && s.isFile()) unlinkSync(p);
		else if (s) left.push(n);
	}
	if (left.length) throw new Error(`${dir}: left ${left.join(", ")} (not made by the Mac)`);
	rmdirSync(dir);
};
// The brief template of a routine job: only night/briefs/<x>.md of this repo (readIn: a regular file, no link).
export const templateOf = (job, repo) => {
	if (!TEMPLATE_RE.test(String(job.brief ?? ""))) throw new Error(`its brief ${job.brief} is not a template in night/briefs/ (the routine reads no other)`);
	const r = readIn(repo, job.brief, { max: 1 << 20 });
	if (!r.buf) throw new Error(`${job.brief}: ${r.why ?? "not there"}`);
	return r.buf.toString("utf8");
};
// Tonight's digest for the briefs: the subjects of ~/Code/log's commits since `since` (safegit's git, in the Mac's own
// checkout `repo`), the entries of the memory topic decisions-history dated `night` (each "- <date> …" line and the
// indented lines under it; memtable.mjs, a row of log.sqlite), and the bytes of ~/Artifacts/Log/UI.md. ~/Artifacts is the
// log shell's to write: it is read by safegit readIn (every folder on the way a real one, the file opened O_NOFOLLOW,
// checked again after), so no link there makes the Mac copy another file into the job's folder. { text, ui } (ui
// undefined when unreadable).
export const digestOf = ({ repo, night, since, home = homedir(), mem = logHome() }) => {
	const out = [`### Commits to ~/Code/log since ${new Date(since).toISOString().slice(0, 16)}Z`];
	const g = sgit(repo, ["log", `--since=${new Date(since).toISOString()}`, "--format=%h %s", "HEAD"], { timeout: 30_000 });
	out.push(...(g.ok ? (g.out ? g.out.split("\n").map((l) => `- ${l}`) : ["- none"]) : [`- (git log failed: ${g.err.split("\n")[0]})`]));
	out.push("", `### Decisions dated ${night} (the memory topic decisions-history)`);
	let d;
	try {
		d = readTopic(memoryDb(mem), "decisions-history");
	} catch (e) {
		d = { why: e.message };
	}
	if (d?.text !== undefined) {
		const got = [];
		let on = false;
		for (const l of stringOf(d.text).split("\n")) {
			if (/^- /.test(l)) on = l.startsWith(`- ${night}`);
			else if (!/^\s+\S/.test(l)) on = false;
			if (on) got.push(l);
		}
		out.push(...(got.length ? got : ["- none"]));
	} else out.push(`- (not read: ${d?.why ?? "not there"})`);
	const u = readIn(placePath("artifacts", home), "Log/UI.md", { max: 8 << 20 });
	out.push("", `### The UI memo`, u.buf ? `~/Artifacts/Log/UI.md as it was at the routine's start: /vetdb/${UI_NAME} (${u.buf.length} bytes).` : `~/Artifacts/Log/UI.md was not copied (${u.why ?? "not there"}).`);
	return { text: out.join("\n"), ui: u.buf };
};
// Make and fill a job's night folder before it is set (see the top). Resolves to { dir, dbError? }; throws when its
// brief can't be written (the job is then not set).
export const fillNight = async (home, night, job, { repo, digest, snapshot }) => {
	if (!NIGHT_RE.test(night) || !NAME_RE.test(String(job.name))) throw new Error(`no night folder for ${night}/${job.name}`);
	const brief = templateOf(job, repo);
	macDir(join(home, VETDB));
	macDir(join(home, VETDB, night));
	const dir = nightDir(home, night, job.name);
	removeMade(dir); // one from a routine that stopped before setting it
	mkdirSync(dir, { mode: 0o755 });
	writeNew(join(dir, BRIEF_NAME), brief.replaceAll("{{night}}", night).replaceAll("{{digest}}", digest.text));
	if (digest.ui) writeNew(join(dir, UI_NAME), digest.ui);
	const r = { dir };
	if (job.db)
		try {
			await snapshot(join(dir, COPY_NAME));
		} catch (e) {
			r.dbError = String(e?.message ?? e).slice(0, 200); // the job still runs; its formula skips the database part
		}
	return r;
};
// Walk <home>/vetdb/<night>/<name>, removing each folder `drop(night, name)` says, each in its own try. Returns the
// problems, one line each (never throws).
const walkNight = (home, drop) => {
	const bad = [];
	const root = join(home, VETDB);
	let nights = [];
	try {
		const s = lst(root);
		if (!s) return bad;
		if (!realDir(s)) return [`${root}: not a folder: left`];
		nights = readdirSync(root);
	} catch (e) {
		return [`${root}: ${e.code ?? e.message}`];
	}
	for (const night of nights) {
		const nd = join(root, night);
		try {
			if (!NIGHT_RE.test(night) || !realDir(lst(nd))) throw new Error(`${nd}: not a night folder the Mac made: left`);
			for (const name of readdirSync(nd))
				try {
					if (drop(night, name)) removeMade(join(nd, name));
				} catch (e) {
					bad.push(String(e?.message ?? e));
				}
			if (!readdirSync(nd).length) rmdirSync(nd);
		} catch (e) {
			bad.push(String(e?.message ?? e));
		}
	}
	return bad;
};
const runOf = (home, night, name) => (getDoc("night-state", {}, home).runs ?? []).findLast((r) => r.night === night && r.name === name && r.dir);
const open = (home, id) => {
	const rec = id && /^[\w.+-]+$/.test(id) ? readJson(`${home}/jobs/${id}.json`, undefined) : undefined;
	return !!rec && !rec.closed;
};
// The server's delete: a folder whose job's record is closed or gone, or whose job was not set. One with no run yet (the
// routine is filling it), or whose set printed no job id, stays (the next routine's sweep takes it).
export const reapCopies = (home) =>
	walkNight(home, (night, name) => {
		const r = runOf(home, night, name);
		return !!r && (r.error ? true : r.id ? !open(home, r.id) : false);
	});
// A routine's start: every folder of an earlier night, unless its job is still open (reapCopies takes it when it closes).
export const sweepCopies = (home, tonight) => walkNight(home, (night, name) => night < tonight && !open(home, runOf(home, night, name)?.id));
const listCels = (home) =>
	new Promise((resolve, reject) =>
		execFile("rexcel", ["cels"], { env: { ...process.env, REXCEL_HOME: home, LOG_HOME: home }, timeout: 60_000 }, (e, out, err) => (e ? reject(new Error((err || out || e.message).trim().split("\n").at(-1))) : resolve(out.split("\n").map((l) => l.trim()).filter(Boolean)))),
	);
const runSet = (args, home) =>
	new Promise((resolve, reject) =>
		execFile("rexcel", args, { env: { ...process.env, REXCEL_HOME: home, LOG_HOME: home }, timeout: 120_000 }, (e, out, err) => (e ? reject(new Error((err || out || e.message).trim().split("\n").at(-1))) : resolve(`${out}\n${err}`.trim()))),
	);

// ---- The morning's results ----

const readJson = (file, fallback) => {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
};
const money = (n) => `$${(n ?? 0).toFixed(2)}`;

// One computed line per routine job run since `since` (ms): its result line and cost. For the morning list Todos
// delivers (card 3): `nightResults(since)` → ["vet-code: DONE, 3 fixes ($1.20)", …].
// An agent job's outcome, result and cost come from its record in $REXCEL_HOME/jobs (the newest one on its todo set
// since it was run).
export const nightResults = (since = 0, home = logHome()) => {
	const runs = getDoc("night-state", {}, home).runs ?? [];
	let jobs;
	const records = () => {
		if (jobs) return jobs;
		jobs = [];
		try {
			for (const f of readdirSync(`${home}/jobs`)) if (f.endsWith(".json")) jobs.push(readJson(`${home}/jobs/${f}`, undefined));
		} catch {}
		return (jobs = jobs.filter(Boolean));
	};
	return runs
		.filter((r) => r.at >= since)
		.map((r) => {
			if (r.error) return `${r.name}: not set (${r.error})`;
			const j = records()
				.filter((x) => x.todo === r.todo && (x.set ?? 0) >= r.at - 60_000)
				.sort((a, b) => (b.set ?? 0) - (a.set ?? 0))[0];
			if (!j) return `${r.name}: no record`;
			const result = String(j.result ?? "").split("\n")[0].slice(0, 160);
			return `${r.name}: ${j.outcome}${result ? `, ${result}` : ""} (${money(j.usage?.cost)})`;
		});
};

// ---- Running it ----

// opts: { home, setJob: (args) => Promise, cels: () => Promise<[address]> (default `rexcel cels`), now: () => ms, repo (this
// checkout: the templates and the commits), digest: (night, t) => { text, ui } (default digestOf), snapshot: (to) => … }
export const startNight = ({
	home,
	setJob = (args) => runSet(args, home),
	cels = () => listCels(home),
	now = Date.now,
	every = 20_000,
	repo = join(import.meta.dirname, ".."),
	digest = (night, t) => digestOf({ repo, night, since: t - 86_400_000 }),
	snapshot = (to) => snapshotDb(`${home}/log.sqlite`, to),
}) => {
	const write = (s) => setDoc("night-state", s, home);
	const said = new Set(); // a problem the reap finds every check is said once
	const say = (what, bad) => {
		for (const b of bad) if (!said.has(b)) said.add(b), console.log(`log: night ${what}:`, b);
	};
	let busy = false;
	const check = async () => {
		say("reap", reapCopies(home)); // a closed job's night folder goes (the server's own delete, see the top)
		if (busy) return;
		try {
			const cfg = readConfig(home);
			if (!cfg.enabled) return;
			const t = now();
			const D = nightOf(cfg, t);
			const s = getDoc("night-state", {}, home);
			if (s.last === D) return;
			busy = true;
			const runs = (s.runs ?? []).slice(-60);
			write({ last: D, runs }); // before setting: a crash mid-routine never fires the night twice
			console.log(`log: night routine (${D}): ${cfg.jobs.map((j) => j.name).join(", ")}`);
			say("sweep", sweepCopies(home, D)); // fallback: folders left from an earlier night go
			let dg, fellBack;
			for (const job of cfg.jobs) {
				const r = { night: D, at: now(), name: job.name, todo: job.todo, kind: job.kind ?? "agent" };
				let dir;
				try {
					if (job.db && !job.brief) throw new Error("db: true needs a brief template (the copy goes in its night folder)");
					if (job.brief) {
						// Its folder is made and filled before the set, so it is there when the container starts.
						dg ??= digest(D, t);
						const f = await fillNight(home, D, job, { repo, digest: dg, snapshot });
						dir = f.dir;
						r.dir = `${D}/${job.name}`;
						if (f.dbError) {
							r.dbError = f.dbError;
							console.log("log: night snapshot failed:", r.dbError);
						}
					}
					// The beside cel not in the layout: once a night, the routine's jobs go beside another (besideFallback),
					// and each run record says so ({ beside, note }); the night isn't lost to a stale config.
					try {
						r.set = await setJob(setArgs(job, cfg, dir));
					} catch (e) {
						if (!NOT_IN_LAYOUT.test(String(e?.message ?? e))) throw e;
						const wanted = cfg.beside;
						const to = besideFallback(await cels(), wanted);
						if (!to) throw new Error(`${String(e?.message ?? e)}; no other cel in the layout to set it beside`);
						cfg.beside = to;
						console.log(`log: night: cel(${wanted}) is not in the layout; the routine's jobs go beside cel(${to})`);
						fellBack = { beside: to, note: `beside cel(${wanted}) is not in the layout; set beside cel(${to})` };
						r.set = await setJob(setArgs(job, cfg, dir));
					}
					if (fellBack) Object.assign(r, fellBack);
					const id = jobIdOf(r.set);
					if (id) r.id = id;
				} catch (e) {
					r.error = String(e?.message ?? e).slice(0, 200);
					console.log(`log: night ${job.name} not set:`, r.error);
					if (dir && !r.set)
						try {
							removeMade(dir);
						} catch (e2) {
							console.log("log: night:", e2.message);
						}
				}
				runs.push(r);
				write({ last: D, runs: runs.slice(-60) });
			}
		} catch (e) {
			console.log("log: night check failed", e);
		} finally {
			busy = false;
		}
	};
	// A fresh install: the night in progress counts as fired, so the first start runs nothing stale.
	if (!getDoc("night-state", undefined, home)) write({ last: nightOf(readConfig(home), now()), runs: [] });
	check();
	return setInterval(check, every).unref();
};

// `node night.mjs [home]` prints the routine and tonight's time, then the last results.
if (import.meta.url === `file://${process.argv[1]}`) {
	const home = process.argv[2] ?? logHome();
	const cfg = readConfig(home);
	const D = nightOf(cfg, Date.now());
	console.log(`routine at ${cfg.routine} (night ${D}):`);
	for (const j of cfg.jobs) console.log(`- ${j.name}: rexcel ${setArgs(j, cfg, j.brief ? nightDir(home, D, j.name) : undefined).map(quote).join(" ")}`);
	console.log(nightResults(0, home).join("\n"));
}

// The night's jobs land themselves once DONE (Workers landed them by hand each morning): `rexcel land`, then the web
// build when the job was on ~/Code/log. events.ts calls it a minute after the DONE, once the record has closed.
export const landRoutine = (job, home = logHome(), jobs = ROUTINE) => {
	if (!job?.id || job.landed || !jobs.some((r) => r.todo === job.todo)) return false;
	const env = { ...process.env, REXCEL_HOME: home, LOG_HOME: home, PATH: `${homedir()}/.bun/bin:${process.env.PATH}` };
	setTimeout(() => {
		execFile("rexcel", ["land", job.id], { env, timeout: 300_000 }, (e, out, err) => {
			console.log(`night: land ${job.id}: ${String(e ? err || out || e.message : out).trim().split("\n")[0]}`);
			if (!e && /Code\/log$/.test(String(job.repo ?? job.cwd ?? "")))
				execFile("bun", ["run", "build"], { cwd: join(homedir(), "Code/log/web"), env, timeout: 300_000 }, (b) => b && console.log(`night: web build after ${job.id} failed`, b.message));
		});
	}, 60_000).unref();
	return true;
};
// A night job's DONE note needs nobody (it lands itself; the morning list carries it): no Workers wake for it.
export const quietNight = (note, jobs = ROUTINE) => note?.kind === "done" && jobs.some((r) => r.todo === note.todo);
