// Listeners (analysis/listeners/DESIGN.md): a thread defines a stream of outside events
// to watch, and what each new event does. Built so far: source software, action note. Every fresh event is delivered (no filter; the `filter` column stays in the table, '{}' on insert, for old rows).
//
// - Rows in log.sqlite: `listeners` {id, thread, name, source, params, filter, action, every, cap, cursor, paused,
//   created, last_run} and `listener_runs` {listener, event_id, at, matched, cost}, unique on (listener, event_id): every event a
//   listener has looked at, so nothing is looked at (or delivered) twice. matched: 1 delivered, 0 skipped (the source
//   had no event for the id), -1 matched but the delivery failed (not retried: at most once). Rows older than 30 days
//   are pruned. paused: 0 runs, 1 paused by its thread, 2 paused by its cap.
// - One scheduler tick every 60 s (startListeners) walks the rows that are due (`every`, ≥ 1 min; when each last ran is
//   the row's `last_run` (ms, written when a run starts; null = never ran, due), so a restart doesn't make every listener
//   due at the first tick). No per-listener timers.
// - Action `note`: a latent `[event · listener NAME]` note to the owning thread (log.mjs's deliver), with the message id, date, sender, subject and the verbatim plain-text body. Its dedupe row (and, on a
//   batch's last event, the cursor) is committed in one transaction just before the note is queued.
// - Cap: N matches per local day; the next match pauses the listener (paused 2), is not delivered and not recorded (so a
//   resume delivers it), and the thread is told once.
// - daily (dailySource): params {at: "HH:MM" local, label}; due once per local day at or after `at` (the cursor holds the last round's
//   day, newest entry id and time, so a restart doesn't refire). Every day one latent `[event · daily round]` note: a wake against the
//   thread's goals (its standing asks, the todos it owns, its memo), with what arrived since its previous round when anything did
//   Rows come from scripts/organ-daily-seed.ts (organs and every thread with goals); a thread may also add its own wakes.
// - software (softwareSource, updateSoftware): params {tool}; each poll (default every 1d) runs ~/Ref/software/<tool>/update.sh
//   in a temp copy, diffs it against the folder, swaps it in, and for a change writes /media/software-<tool>-DATE-HHMM.md (files,
//   diffstat, the diff cut at 200 lines) and returns one event; no change, no event; a failed script swaps nothing, is reduced to
//   an exit code, and three in a row tell the thread once. The note carries files, diffstat and the report path, and asks the thread
//   to decide (nothing / todo / tell) and to check for cruft a new upstream feature could replace.
//
// The tool (log.mjs wraps listenerOp in defineTool as LISTENER_TOOL, a script-only tool like standing):
// add / list / remove / pause / resume / test, on the calling thread's own listeners only, at most 10 per thread.
import { mailbox } from "../harness/mail.ts";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { logHome, placed, placePath, tilde } from "./places.ts";

export const TICK_MS = 60_000;
export const MAX_PER_THREAD = 10;
export const TEST_N = 5;
const KEEP_RUNS_MS = 30 * 86_400_000;
const MIN_EVERY = 60_000;
const DEFAULT_EVERY = "5m";
const DEFAULT_CAP = 20;
const MAX_CAP = 500;

// ---- The store ----

export const openListenerStore = (dbPath) => {
	const db = new DatabaseSync(dbPath, { timeout: 5000 });
	db.exec(`CREATE TABLE IF NOT EXISTS listeners (
		id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
		params TEXT NOT NULL, filter TEXT NOT NULL, action TEXT NOT NULL, every INTEGER NOT NULL, cap INTEGER NOT NULL,
		cursor TEXT, paused INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, UNIQUE (thread, name));
	CREATE TABLE IF NOT EXISTS listener_runs (
		listener INTEGER NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL, matched INTEGER NOT NULL,
		cost REAL NOT NULL DEFAULT 0, PRIMARY KEY (listener, event_id));`);
	// Older tables have no last_run.
	if (!db.prepare("PRAGMA table_info(listeners)").all().some((c) => c.name === "last_run")) db.exec("ALTER TABLE listeners ADD COLUMN last_run INTEGER");
	const row = (r) => r && { ...r, params: JSON.parse(r.params) };
	const q = {
		all: db.prepare("SELECT * FROM listeners ORDER BY id"),
		mine: db.prepare("SELECT * FROM listeners WHERE thread = ? ORDER BY id"),
		get: db.prepare("SELECT * FROM listeners WHERE id = ?"),
		count: db.prepare("SELECT count(*) AS n FROM listeners WHERE thread = ?"),
		add: db.prepare("INSERT INTO listeners (thread, name, source, params, filter, action, every, cap, created) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?)"),
		del: db.prepare("DELETE FROM listeners WHERE id = ?"),
		delRuns: db.prepare("DELETE FROM listener_runs WHERE listener = ?"),
		pause: db.prepare("UPDATE listeners SET paused = ? WHERE id = ?"),
		cursor: db.prepare("UPDATE listeners SET cursor = ? WHERE id = ?"),
		lastRun: db.prepare("UPDATE listeners SET last_run = ? WHERE id = ?"),
		seen: db.prepare("SELECT 1 FROM listener_runs WHERE listener = ? AND event_id = ?"),
		run: db.prepare("INSERT INTO listener_runs (listener, event_id, at, matched, cost) VALUES (?, ?, ?, ?, ?)"),
		mark: db.prepare("UPDATE listener_runs SET matched = ? WHERE listener = ? AND event_id = ?"),
		fired: db.prepare("SELECT count(*) AS n FROM listener_runs WHERE listener = ? AND matched = 1 AND at >= ?"),
		stats: db.prepare("SELECT count(*) AS seen, sum(matched = 1) AS fired, sum(matched = -1) AS failed, max(CASE WHEN matched = 1 THEN at END) AS last, sum(cost) AS cost FROM listener_runs WHERE listener = ?"),
		prune: db.prepare("DELETE FROM listener_runs WHERE at < ?"),
	};
	const tx = (fn) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const r = fn();
			db.exec("COMMIT");
			return r;
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
	};
	return {
		db,
		all: (log = (s) => console.log(s)) => q.all.all().flatMap((r) => {
			try { return [row(r)]; } catch (e) { log(`log: listener ${r.id}: params aren't valid JSON, skipped (${e?.message ?? e})`); return []; }
		}),
		mine: (thread) => q.mine.all(thread).map(row),
		get: (id) => row(q.get.get(id)),
		count: (thread) => q.count.get(thread).n,
		add: (l, at) => Number(q.add.run(l.thread, l.name, l.source, JSON.stringify(l.params), l.action, l.every, l.cap, at).lastInsertRowid),
		remove: (id) => tx(() => (q.delRuns.run(id), q.del.run(id))),
		setPaused: (id, p) => q.pause.run(p, id),
		setCursor: (id, c) => q.cursor.run(String(c), id),
		setLastRun: (id, t) => q.lastRun.run(t, id),
		seen: (id, eid) => !!q.seen.get(id, String(eid)),
		// The event's dedupe row, and the cursor with it when given, in one transaction.
		record: (id, eid, matched, at, cursor) =>
			tx(() => {
				q.run.run(id, String(eid), at, matched, 0);
				if (cursor !== undefined) q.cursor.run(String(cursor), id);
			}),
		mark: (id, eid, matched) => q.mark.run(matched, id, String(eid)),
		firedSince: (id, t) => q.fired.get(id, t).n,
		stats: (id) => q.stats.get(id),
		prune: (now) => q.prune.run(now - KEEP_RUNS_MS),
		close: () => db.close(),
	};
};

// ---- software ----

// Docs of a tool I follow, kept in ~/Ref/software/<tool>/ and refreshed by that folder's own update.sh. updateSoftware is
// the method the old updates.mjs's docs step used (moved here): update.sh runs in a temp copy (just the script), the result is
// compared with the folder, and only then swapped in. What update.sh made is what is compared and swapped (its top-level
// entries); what else the folder holds (history/, notes) stays. fetched-at.txt moves on every run and never counts as a change.
const UPDATE_MS = 600_000;
// Under launchd PATH is just /usr/bin:/bin:..., so uv, curl wrappers and brew tools the scripts use aren't found (the
// pipe then fails and leaves empty files). Give update.sh the usual tool folders as well.
const updateEnv = () => {
	const home = homedir();
	const extra = [`${home}/.local/bin`, `${home}/.cargo/bin`, "/opt/homebrew/bin", "/usr/local/bin"];
	const have = (process.env.PATH ?? "").split(":").filter(Boolean);
	return { ...process.env, PATH: [...have, ...extra.filter((d) => !have.includes(d)), "/usr/bin", "/bin"].filter((d, i, a) => a.indexOf(d) === i).join(":") };
};
const DIFF_LINES = 200;
const NOISE = new Set(["fetched-at.txt", "update.sh"]);
const readTree = (root, top) => {
	const m = new Map();
	for (const t of top) {
		const p = join(root, t);
		if (!existsSync(p)) continue;
		if (!statSync(p).isDirectory()) m.set(t, readFileSync(p));
		else for (const f of readdirSync(p, { recursive: true })) if (statSync(join(p, f)).isFile()) m.set(join(t, f), readFileSync(join(p, f)));
	}
	return m;
};
const dayOf = (t) => {
	const d = new Date(t);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const run = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => execFile(cmd, args, { encoding: "utf8", timeout: UPDATE_MS, maxBuffer: 256 << 20, ...opts }, (err, stdout) => (err ? reject(Object.assign(err, { stdout })) : resolve(stdout))));
// diff -ruN of the top-level entries; stdout with exit 1 is "they differ".
const treeDiff = async (a, b, top) => {
	let out = "";
	for (const t of top) {
		try {
			await run("diff", ["-ruN", join(a, t), join(b, t)]);
		} catch (e) {
			if (e.code !== 1) throw e;
			out += e.stdout;
		}
	}
	return out.replaceAll(`${a}/`, "before/").replaceAll(`${b}/`, "now/");
};
// Per file {f, add, del} from a unified diff, by its hunk counts (so a removed line starting "-- " isn't a header).
const statOf = (diff) => {
	const per = [];
	let old = 0, now = 0;
	for (const l of diff.split("\n")) {
		if (old > 0 || now > 0) {
			if (l[0] === "+") (per.at(-1).add++, now--);
			else if (l[0] === "-") (per.at(-1).del++, old--);
			else if (l[0] === " ") (old--, now--);
			continue;
		}
		const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
		if (h) [old, now] = [Number(h[1] ?? 1), Number(h[2] ?? 1)];
		else if (l.startsWith("+++ ")) per.push({ f: l.slice(4).split("\t")[0].replace(/^now\//, ""), add: 0, del: 0 });
	}
	return per;
};

// Runs <ref>/<tool>/update.sh in a temp copy. Throws "update.sh failed (exit N)" (nothing of its output) and leaves the
// folder as it was. commit false: compare only (the dry run of `test`). Resolves {files:[{path, status}], diff, stat, any}.
export const updateSoftware = async (ref, tool, { commit = true, at = Date.now() } = {}) => {
	const dir = join(ref, tool);
	const tmp = mkdtempSync(join(tmpdir(), `software-${tool}-`));
	try {
		let stderr = "";
		cpSync(join(dir, "update.sh"), join(tmp, "update.sh"));
		try {
			stderr = await new Promise((resolve, reject) =>
				execFile("sh", [join(tmp, "update.sh")], { encoding: "utf8", timeout: UPDATE_MS, maxBuffer: 256 << 20, env: updateEnv() }, (err, _out, errText) => (err ? reject(err) : resolve(errText ?? ""))));
		} catch (e) {
			throw new Error(`update.sh failed (${e.killed ? "timeout" : `exit ${e.code ?? "?"}`})`);
		}
		// A fetch that failed inside the script (it warns and still exits 0) must not be swapped in.
		if (/\bWARN/.test(stderr)) throw new Error("update.sh failed (warned)");
		const top = readdirSync(tmp).filter((f) => !NOISE.has(f));
		const before = readTree(dir, top), after = readTree(tmp, top);
		// Guard: a file that had content and is now empty is a failed fetch. Missing files can be an upstream removal, so
		// they only count when half or more of what was there is gone (a script that produced next to nothing).
		const emptied = [...before.keys()].filter((f) => before.get(f).length > 0 && after.has(f) && after.get(f).length === 0);
		const gone = [...before.keys()].filter((f) => !after.has(f));
		if (emptied.length || (before.size && gone.length * 2 >= before.size)) throw new Error(`update.sh failed (emptied ${emptied.length + (emptied.length ? 0 : gone.length)} file${emptied.length + (emptied.length ? 0 : gone.length) === 1 ? "" : "s"})`);
		const files = [
			...[...after.keys()].filter((f) => !before.has(f)).map((path) => ({ path, status: "added" })),
			...[...before.keys()].filter((f) => !after.has(f)).map((path) => ({ path, status: "removed" })),
			...[...after.keys()].filter((f) => before.has(f) && !before.get(f).equals(after.get(f))).map((path) => ({ path, status: "changed" })),
		].sort((x, y) => x.path.localeCompare(y.path));
		const diff = files.length ? await treeDiff(dir, tmp, top) : "";
		if (commit) {
			if (files.length && before.has("llms-full.txt")) {
				// Keep the before (once, if history is empty) and the new llms-full.txt, gzipped and dated.
				const history = join(dir, "history");
				mkdirSync(history, { recursive: true });
				if (!readdirSync(history).length) {
					const was = existsSync(join(dir, "fetched-at.txt")) ? readFileSync(join(dir, "fetched-at.txt"), "utf8").slice(0, 10) : "before";
					writeFileSync(join(history, `llms-full-${was}.txt.gz`), gzipSync(before.get("llms-full.txt")));
				}
				if (after.has("llms-full.txt")) writeFileSync(join(history, `llms-full-${dayOf(at)}.txt.gz`), gzipSync(after.get("llms-full.txt")));
			}
			// Swap the fresh copy in (always: fetched-at.txt moves on even when nothing changed).
			for (const f of readdirSync(tmp)) {
				if (f === "update.sh") continue;
				rmSync(join(dir, f), { recursive: true, force: true });
				renameSync(join(tmp, f), join(dir, f));
			}
		}
		return { files, diff, stat: statOf(diff), any: files.length > 0 };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
};

const stamp = (t) => {
	const d = new Date(t);
	const p = (n) => String(n).padStart(2, "0");
	return `${dayOf(t)}-${p(d.getHours())}${p(d.getMinutes())}`;
};
const diffstat = (stat) => {
	const add = stat.reduce((n, s) => n + s.add, 0), del = stat.reduce((n, s) => n + s.del, 0);
	return `${stat.length} file${stat.length === 1 ? "" : "s"} changed, +${add} -${del}`;
};
export const softwareReport = (tool, r, at) => {
	const lines = r.diff.split("\n");
	const L = [`# ${tool} docs · ${dayOf(at)}`, "", `Refreshed by ${tilde("ref")}/software/${tool}/update.sh; the folder now holds the new copy. ${diffstat(r.stat)}.`, ""];
	for (const status of ["added", "removed", "changed"]) {
		const list = r.files.filter((f) => f.status === status);
		if (list.length) L.push(`${status[0].toUpperCase()}${status.slice(1)} (${list.length}):`, ...list.slice(0, 100).map((f) => `- ${f.path}${r.stat.find((s) => s.f === f.path) ? ` (+${r.stat.find((s) => s.f === f.path).add} -${r.stat.find((s) => s.f === f.path).del})` : ""}`), ...(list.length > 100 ? [`- … ${list.length - 100} more`] : []), "");
	}
	L.push(`Diff${lines.length > DIFF_LINES ? ` (first ${DIFF_LINES} of ${lines.length} lines; the full text is in the folder, before/ is gone: read the files)` : ""}:`, "", "```diff", ...lines.slice(0, DIFF_LINES), "```", "");
	return L.join("\n");
};

// ---- Rex's app and CLI (the rex source of "software" also reports these; they were updates.mjs's) ----

// The Rex Beta app build (installed vs the Sparkle appcast) and the rex CLI/server (`rex version`). Never installs anything.
// What was last seen rides in the listener's cursor as JSON {appBuild, cliCommit, cliBuilt, cliApi}, so only new things are reported.
const REX_APP = "/Applications/Rex Beta.app/Contents/Info";
const xmlTag = (xml, name) => xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1].trim();
const appcast = async (url) => {
	const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`appcast ${res.status}`);
	const xml = await res.text();
	return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
		.map(([, it]) => {
			const desc = (xmlTag(it, "description") ?? "").replace(/^<!\[CDATA\[|\]\]>$/g, "").trim();
			return { build: Number(xmlTag(it, "sparkle:version")), version: xmlTag(it, "sparkle:shortVersionString"), date: new Date(xmlTag(it, "pubDate")).toISOString(), cli: desc.match(/Rex (\S+) \(`([0-9a-f]+)`\)/)?.slice(1, 3) };
		})
		.filter((i) => i.build)
		.sort((a, b) => b.build - a.build);
};
// -> {app?: {installed, newest, items, behind}, cli?: {version, commit, built, api, changed, wasApi}, errors: []}; a part that fails is in errors.
export const rexCheck = async (state) => {
	const errors = [], out = { errors };
	const attempt = async (name, f) => {
		try {
			out[name] = await f();
		} catch (e) {
			errors.push(`${name}: ${String(e.message).split("\n")[0]}`);
		}
	};
	await attempt("app", async () => {
		const plist = async (key) => (await run("defaults", ["read", REX_APP, key], { timeout: 30_000 })).trim();
		const installed = Number(await plist("CFBundleVersion"));
		const items = await appcast(await plist("SUFeedURL"));
		const seen = Math.max(installed, state.appBuild ?? 0);
		return { installed, newest: items[0]?.build ?? installed, items: items.filter((i) => i.build > seen), behind: items.filter((i) => i.build > installed).length };
	});
	await attempt("cli", async () => {
		const o = await run("rex", ["version"], { timeout: 30_000, env: updateEnv() });
		const cli = { version: o.split("\n")[0].replace(/^rex\s+/, "").trim(), commit: o.match(/commit:\s*(\S+)/)?.[1], built: o.match(/built:\s*(\S+)/)?.[1], api: o.match(/api:\s*(.+)/)?.[1].trim() };
		const changed = Boolean(state.cliCommit && cli.commit !== state.cliCommit);
		return { ...cli, changed, wasApi: changed ? state.cliApi : undefined };
	});
	return out;
};
const readCursor = (c) => {
	try {
		const o = JSON.parse(c);
		return o && typeof o === "object" ? o : {};
	} catch {
		return {};
	}
};
// The cursor after a check: the newest build seen and the CLI as it is now.
const nextState = (state, { app, cli }) => ({
	...state,
	...(app && { appBuild: Math.max(app.newest, state.appBuild ?? 0) }),
	...(cli && { cliCommit: cli.commit, cliBuilt: cli.built, cliApi: cli.api }),
});
const rexEvents = ({ app, cli }, at) => {
	const date = new Date(at).toISOString(), evs = [];
	if (app?.items.length)
		evs.push({ id: `rex-app-${app.newest}`, kind: "app", from: "rex", subject: `app build ${app.newest} available`, snippet: "", date, app });
	if (cli?.changed) evs.push({ id: `rex-cli-${cli.commit}`, kind: "cli", from: "rex", subject: `CLI now ${cli.version}`, snippet: "", date, cli });
	return evs;
};
const rexNote = (l, ev) => {
	const head = `[event · listener ${l.name}] Rex ${ev.kind === "app" ? "app" : "CLI"} update · ${ev.date}\n`;
	const tail = `(Listener ${l.id}, set up by this thread. Never installs anything. Read and decide: nothing, a todo, or a tell.)`;
	if (ev.kind === "cli") {
		const c = ev.cli;
		return `${head}rex ${c.version} · commit ${c.commit?.slice(0, 12)} · built ${c.built} · api ${c.api}${c.wasApi && c.wasApi !== c.api ? ` (API changed: ${c.wasApi} → ${c.api})` : ""}\n${tail}`;
	}
	const a = ev.app;
	return (
		`${head}build ${a.newest} available (installed ${a.installed}, ${a.behind} build${a.behind === 1 ? "" : "s"} behind); not installed, Rex Beta updates itself through Sparkle when the user chooses.\n` +
		`${a.items.map((i) => `- ${i.build} (${i.version}) ${i.date.slice(0, 16).replace("T", " ")} UTC, CLI ${i.cli?.[0] ?? "?"}`).join("\n")}\n` +
		`Release notes are in Superlogical's Community MCP (Discord sign-in), not fetched here. ${tail}`
	);
};

export const softwareSource = ({ ref = join(placePath("ref"), "software"), media = `${logHome()}/media`, now = Date.now, rex = rexCheck } = {}) => {
	const events = new Map(); // id -> event, from poll/latest to event()
	const tool = (params) => params?.tool;
	const isRex = (params) => tool(params) === "rex";
	// The cursor of a rex listener is JSON (see above).
	const stateOf = readCursor;
	return {
		noun: "update",
		defaultEvery: "1d",
		failTell: 3,
		describe: (params) => `${tilde("ref")}/software/${params.tool}/update.sh (run in a temp copy, diffed, then swapped in)${params.tool === "rex" ? "; for rex also the app build against the Sparkle appcast and \`rex version\`" : ""}`,
		checkParams: (params) => {
			const extra = Object.keys(params).filter((k) => k !== "tool");
			if (extra.length) throw new Error(`software params take only tool (not ${extra.join(", ")})`);
			if (typeof params.tool !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(params.tool)) throw new Error(placed("params.tool must be a folder name under ~/Ref/software, like rex"));
			if (!existsSync(join(ref, params.tool, "update.sh"))) throw new Error(`${tilde("ref")}/software/${params.tool}/update.sh doesn't exist`);
			return { tool: params.tool };
		},
		// Nothing to fetch to start: the folder is what was last seen, so the first poll reports what changed since.
		start: async () => "0",
		poll: async (params, cursor) => {
			const at = now();
			const r = await updateSoftware(ref, tool(params), { at });
			const ids = [];
			// Rex's app build and CLI too (the docs above can throw first: then the next poll does both).
			let next = cursor;
			if (isRex(params)) {
				const state = stateOf(cursor);
				const x = await rex(state);
				for (const e of rexEvents(x, at)) (events.set(e.id, e), ids.push(e.id));
				next = JSON.stringify(nextState(state, x));
				if (x.errors.length) console.log(`log: software ${tool(params)}: ${x.errors.join("; ")}`);
			}
			if (!r.any) return { ids, cursor: next };
			mkdirSync(media, { recursive: true });
			// A container once wrote the media folder, and this name is predictable: made O_EXCL ("wx"),
			// which never follows a symlink planted at it (any entry there, even a dangling link, takes the next name).
			const report = softwareReport(tool(params), r, at);
			let file;
			for (let n = 1; ; n++) {
				file = `software-${tool(params)}-${stamp(at)}${n > 1 ? `-${n}` : ""}.md`;
				try {
					writeFileSync(join(media, file), report, { flag: "wx" });
					break;
				} catch (e) {
					if (e.code !== "EEXIST" || n > 50) throw e;
				}
			}
			const id = `${tool(params)}-${at}`;
			events.set(id, { id, from: tool(params), subject: diffstat(r.stat), snippet: r.files.map((f) => f.path).slice(0, 20).join(" "), date: new Date(at).toISOString(), files: r.files, diffstat: diffstat(r.stat), report: `/media/${file}` });
			return { ids: [id, ...ids], cursor: next };
		},
		event: async (id) => events.get(id),
		body: async () => "",
		note: (l, ev) =>
			ev.kind ? rexNote(l, ev) : `[event · listener ${l.name}] ${l.params.tool} docs updated · ${ev.date}\n${ev.diffstat}: ${ev.files.slice(0, 15).map((f) => `${f.status} ${f.path}`).join(", ")}${ev.files.length > 15 ? `, … ${ev.files.length - 15} more` : ""}\n` +
			`Report with the diff: ${ev.report} (listener ${l.id}, set up by this thread; its folder ${tilde("ref")}/software/${l.params.tool} already holds the new copy). ` +
			`Read it and decide: nothing, a todo, or a tell. Include the standing check: does a new upstream feature replace something of ours (cruft)?`,
		// A dry run for `test`: what update.sh would change now, nothing swapped or written.
		latest: async (params) => {
			const at = now();
			const r = await updateSoftware(ref, tool(params), { commit: false, at });
			const ids = [];
			if (isRex(params)) for (const e of rexEvents(await rex(stateOf(undefined)), at)) (events.set(e.id, e), ids.push(e.id));
			if (!r.any) return ids;
			const id = `${tool(params)}-test`;
			events.set(id, { id, from: tool(params), subject: diffstat(r.stat), snippet: r.files.map((f) => f.path).slice(0, 20).join(" "), date: new Date(at).toISOString(), files: r.files, diffstat: diffstat(r.stat), report: "(dry run, none written)" });
			return [id, ...ids];
		},
	};
};

// ---- daily ----

// The organ threads' morning round. params {at: "HH:MM" local, label?: the thread's name}.
// Each poll is a cheap read of log.sqlite; the listener's `every` (seed: 1m) is only how often the clock is looked at.
// The cursor is JSON {day, eid, at}: the local day of the last round, the newest entry id and the time seen then.
const DAILY_AT = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAILY_PREFIX = "[event · daily round]";
const hhmm = (t) => `${String(new Date(t).getHours()).padStart(2, "0")}:${String(new Date(t).getMinutes()).padStart(2, "0")}`;
export const dailySource = ({ db, now = Date.now }) => {
	const events = new Map();
	const maxEid = (thread) => db.prepare("SELECT coalesce(max(id), 0) AS m FROM entries WHERE conversation_id = ?").get(thread).m;
	// Entries after eid that the thread didn't write itself: what others put in its conversation (log.third notes and
	// tells, log.user the user's words, log.event notes), not the daily rounds themselves.
	const fresh = (thread, eid) =>
		db
			.prepare(
				`SELECT json_extract(record, '$.kind') AS kind, count(*) AS n FROM entries
				 WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.kind') IN ('log.third', 'log.user', 'log.event')
				   AND coalesce(substr(json_extract(record, '$.data.text'), 1, ${DAILY_PREFIX.length}), '') != ?
				 GROUP BY 1`,
			)
			.all(thread, eid, DAILY_PREFIX);
	// Todos the thread owns that changed since `since` (ms): the newest revision of every todo list, items with owner = thread.
	const touched = (thread, since) => {
		let n = 0;
		const rows = db
			.prepare(
				`SELECT r.content AS c FROM documents d JOIN document_revisions r ON r.document_id = d.id
				 WHERE d.kind IN ('"log.todos"', 'log.todos') AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`,
			)
			.all();
		for (const { c } of rows) {
			try {
				for (const t of JSON.parse(c).items ?? []) if (Number(t.owner) === thread && (t.touched ?? t.created ?? 0) > since) n++;
			} catch {}
		}
		return n;
	};
	// Open todos the thread owns, stalest first (id and days untouched), so an idle round still has a concrete gap to look at.
	const stale = (thread, t) => {
		const out = [];
		const rows = db
			.prepare(
				`SELECT r.content AS c FROM documents d JOIN document_revisions r ON r.document_id = d.id
				 WHERE d.kind IN ('"log.todos"', 'log.todos') AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`,
			)
			.all();
		for (const { c } of rows) {
			try {
				for (const x of JSON.parse(c).items ?? [])
					if (Number(x.owner) === thread && x.status !== "done" && !x.someday)
						out.push({ id: x.id, days: Math.floor((t - (x.touched ?? x.created ?? t)) / 86_400_000) });
			} catch {}
		}
		return out.sort((a, b) => b.days - a.days).slice(0, 3);
	};
	return {
		noun: "round",
		defaultEvery: "1m",
		failTell: 3,
		describe: (params) => `a daily wake at ${params.at} local: one note a day asking this thread to do its highest-leverage thing for itself, the user and the system`,
		checkParams: (params) => {
			const extra = Object.keys(params).filter((k) => k !== "at" && k !== "label");
			if (extra.length) throw new Error(`daily params take only at and label (not ${extra.join(", ")})`);
			if (typeof params.at !== "string" || !DAILY_AT.test(params.at)) throw new Error('params.at must be a local time like "07:00"');
			return { at: params.at, ...(typeof params.label === "string" && params.label ? { label: params.label } : {}) };
		},
		// Nothing before now counts as new for the first round.
		start: async (_params, l) => JSON.stringify({ day: null, eid: l ? maxEid(l.thread) : 0, at: now() }),
		poll: async (params, cursor, l) => {
			const t = now();
			const c = readCursor(cursor);
			if (typeof params?.at !== "string" || !DAILY_AT.test(params.at)) throw new Error(`params.at ${JSON.stringify(params?.at)} isn't HH:MM`);
			const [h, m] = params.at.split(":").map(Number);
			const due = new Date(t);
			due.setHours(h, m, 0, 0);
			if (c.day === dayOf(t) || t < due.getTime()) return { ids: [], cursor };
			const eid = maxEid(l.thread);
			const next = JSON.stringify({ day: dayOf(t), eid, at: t });
			const kinds = Object.fromEntries(fresh(l.thread, c.eid ?? 0).map((r) => [r.kind, r.n]));
			const todos = touched(l.thread, c.at ?? 0);
			const n = Object.values(kinds).reduce((a, b) => a + b, 0) + todos;
			const id = `daily-${l.id}-${dayOf(t)}`;
			const parts = [
				kinds["log.user"] && `${kinds["log.user"]} from the user`,
				kinds["log.third"] && `${kinds["log.third"]} note${kinds["log.third"] === 1 ? "" : "s"}/tell${kinds["log.third"] === 1 ? "" : "s"}`,
				kinds["log.event"] && `${kinds["log.event"]} event${kinds["log.event"] === 1 ? "" : "s"}`,
				todos && `${todos} owned todo${todos === 1 ? "" : "s"} touched`,
			].filter(Boolean);
			const open = stale(l.thread, t);
			const mail = mailbox(l.thread).length;
			if (mail) parts.push(`${mail} letter${mail === 1 ? "" : "s"} waiting in its mailbox`);
			// Code first (docs/threads.md): no wake when nothing is new, nothing waits and the thread owns no open todo.
			if (!n && !mail && !open.length) return { ids: [], cursor: next };
			events.set(id, { id, from: "daily", subject: parts.join(", "), snippet: "", date: new Date(t).toISOString(), n, since: c.at ?? t, counts: parts.join(", "), open });
			return { ids: [id], cursor: next };
		},
		event: async (id) => events.get(id),
		body: async () => "",
		note: (l, ev) => {
			const since = dayOf(ev.since) === dayOf(Date.parse(ev.date)) ? hhmm(ev.since) : `${dayOf(ev.since).slice(5)} ${hhmm(ev.since)}`;
			const open = ev.open?.length ? ` Your open todos, stalest first: ${ev.open.map((o) => `${o.id} (${o.days}d)`).join(", ")}.` : "";
			return (
				`${DAILY_PREFIX} ${l.params.label ?? l.name}: ${ev.n ? `${ev.n} new since ${since}: ${ev.counts}` : `nothing new since ${since}`}.${open} ` +
				'The user\'s standing goal (12-04): "every thread to be empowered to do the highest leverage thing that provides value to itself me and the overall system". ' +
				"Nothing new is not a reason to rest: measure where you stand against your goals (your standing asks, the todos you own, your memo), " +
				"pick the one highest-leverage thing for you, the user and the whole system, and do it now; talk directly with whoever holds what you need. " +
				"Settle routine work, flag only the user's calls; end with · only if you looked and truly found nothing worth doing. " +
				"You may set your own wake-ups (listener add, source daily) as your goals need."
			);
		},
		latest: async () => [],
	};
};

// ---- Parsing what a thread sends ----

export const parseEvery = (s = DEFAULT_EVERY) => {
	const m = /^(\d+)\s*(s|m|min|h|d)$/.exec(String(s).trim());
	if (!m) throw new Error(`every: "${s}" is not like 5m, 1h, 1d`);
	const ms = Number(m[1]) * (m[2] === "s" ? 1000 : m[2] === "d" ? 86_400_000 : m[2] === "h" ? 3_600_000 : 60_000);
	if (ms < MIN_EVERY) throw new Error("every: at least 1m");
	return ms;
};
export const parseCap = (s = DEFAULT_CAP) => {
	const m = /^(\d+)(?:\s*\/\s*(?:day|d))?$/.exec(String(s).trim());
	if (!m || Number(m[1]) < 1) throw new Error(`cap: "${s}" is not like 20/day`);
	if (Number(m[1]) > MAX_CAP) throw new Error(`cap: at most ${MAX_CAP}/day`);
	return Number(m[1]);
};
const showEvery = (ms) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`);
const midnight = (t) => {
	const d = new Date(t);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
};

// ---- The note ----

const capText = (l, eid, noun = "event") =>
	`[event · listener ${l.name}] paused: its cap of ${l.cap}/day is reached. ${noun} ${eid} matched and was not delivered; ` +
	`\`listener {op: "resume", id: ${l.id}}\` delivers it and goes on (or raise the cap by removing and adding it).`;

// ---- The scheduler ----

// sources: {name: source}; deliver(thread, text) queues a note to that thread. Returns { tick, stop }.
export const startListeners = ({ store, sources, deliver, now = Date.now, every = TICK_MS, log = (s) => console.log(s), timer = true }) => {
	const failing = new Map(); // listener id -> consecutive poll failures (sources with failTell)
	let busy = false;
	const pollOne = async (l) => {
		const src = sources[l.source];
		if (!src) return log(`log: listener ${l.id}: no source ${l.source}`);
		if (!l.cursor) {
			store.setCursor(l.id, await src.start(l.params, l));
			return log(`log: listener ${l.id}: started (no backfill)`);
		}
		const { ids, cursor, reset } = await src.poll(l.params, l.cursor, l);
		if (reset) log(`log: listener ${l.id}: cursor unknown to the source, restarted from now`);
		const fresh = ids.filter((id) => !store.seen(l.id, id));
		const evs = [];
		for (const id of fresh) evs.push(await src.event(id));
		let fired = 0, skipped = 0;
		for (const [i, id] of fresh.entries()) {
			const at = now();
			const lastOne = i === fresh.length - 1 ? cursor : undefined;
			const ev = evs[i];
			if (!ev) {
				store.record(l.id, id, 0, at, lastOne);
				skipped++;
				continue;
			}
			if (store.firedSince(l.id, midnight(at)) >= l.cap) {
				store.setPaused(l.id, 2);
				log(`log: listener ${l.id}: cap ${l.cap}/day reached at ${id}; paused`);
				await deliver(l.thread, capText(l, id, src.noun)).catch((e) => log(`log: listener ${l.id}: cap note failed (${e?.message ?? e})`));
				return;
			}
			const body = await src.body(id);
			store.record(l.id, id, 1, at, lastOne);
			try {
				await deliver(l.thread, src.note(l, ev, body));
				fired++;
			} catch (e) {
				store.mark(l.id, id, -1);
				log(`log: listener ${l.id}: note for ${id} not delivered (${e?.message ?? e})`);
			}
		}
		if (!fresh.length && cursor !== l.cursor) store.setCursor(l.id, cursor);
		if (fresh.length) log(`log: listener ${l.id}: ${fresh.length} new, ${fired} fired, ${skipped} skipped`);
	};
	const tick = async () => {
		if (busy) return;
		busy = true;
		try {
			const t = now();
			store.prune(t);
			for (const l of store.all(log)) {
				if (l.paused || (l.last_run != null && t - l.last_run < l.every)) continue;
				store.setLastRun(l.id, t);
				await pollOne(l).then(
					() => failing.delete(l.id),
					async (e) => {
						log(`log: listener ${l.id}: poll failed (${e?.message ?? e})`);
						const n = (failing.get(l.id) ?? 0) + 1;
						failing.set(l.id, n);
						// N in a row tells the thread once (until a poll succeeds again).
						const t = sources[l.source]?.failTell;
						if (t && n === t)
							await deliver(l.thread, `[event · listener ${l.name}] ${t} polls in a row failed (last: ${e?.message ?? "error"}). Nothing was changed; it keeps trying every ${showEvery(l.every)}. Told once.`).catch((x) => log(`log: listener ${l.id}: failure note failed (${x?.message ?? x})`));
					},
				);
			}
		} catch (e) {
			log(`log: listener tick failed (${e?.message ?? e})`);
		} finally {
			busy = false;
		}
	};
	const handle = timer ? setInterval(tick, every) : undefined;
	handle?.unref?.();
	return { tick, stop: () => handle && clearInterval(handle) };
};

// ---- The tool ----

export const LISTENER_TOOL = {
	name: "listener",
	callers: ["tools"],
	description:
		"Listeners: watch an outside stream, or wake yourself, and get a note in this thread for each event. A software listener only " +
		"on the user's words for it; daily wakes as your own goals need (Usage watches the cost). op list; op remove / pause / resume / test {id or name}: test shows what a source would report now and fires nothing. " +
		placed("op add {name, source: \"software\", params: {tool}, every default 1d, action: \"note\", cap: \"20/day\"}: runs ~/Ref/software/<tool>/update.sh in a temp copy, diffs, swaps it in (for tool rex also the Rex Beta app build against the Sparkle appcast and `rex version`, as separate notes); ") +
		"when files changed, an `[event · listener NAME]` note with the changed files, diffstat and the path of a dated report in /media (read it, then do nothing, add a todo or tell the user; " +
		"also check whether a new upstream feature replaces something of ours); no change, no note. " +
		"op add {name, source: \"daily\", params: {at: \"HH:MM\" local, label?}}: a wake once a day at that time against your goals. " +
		"Over its cap (default 20/day) a listener pauses and says so once. A thread sees only its own listeners, at most 10.",
	parameters: {
		type: "object",
		properties: {
			op: { type: "string", enum: ["add", "list", "remove", "pause", "resume", "test"] },
			id: { type: "number", description: "remove/pause/resume/test: the listener's id (or give name)" },
			name: { type: "string", description: "add: a short name (a-z, 0-9, -); others: the listener's name instead of id" },
			source: { type: "string", enum: ["software", "daily"] },
			params: { type: "object", description: placed("software: {tool: a folder under ~/Ref/software}; daily: {at: \"HH:MM\" local, label?}") },
			action: { type: "string", enum: ["note"] },
			every: { type: "string", description: "How often to look, like 5m, 1h or 1d (software default 1d; at least 1m)" },
			cap: { type: "string", description: "Most notes per day, like 20/day (default 20)" },
		},
		required: ["op"],
		additionalProperties: false,
	},
};

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const statusOf = (l) => (l.paused === 2 ? "paused (cap reached)" : l.paused ? "paused" : !l.cursor ? "starting" : "on");

// One op for thread `thread`; resolves the text the thread sees. A thread reaches only its own listeners: any other id
// or name is "no listener … in this thread", whether or not it exists elsewhere.
export const listenerOp = async ({ store, sources, now = Date.now }, thread, args = {}) => {
	const own = () => {
		const mine = store.mine(thread);
		const l = args.id !== undefined ? mine.find((x) => x.id === Number(args.id)) : args.name !== undefined ? mine.find((x) => x.name === args.name) : undefined;
		if (args.id === undefined && args.name === undefined) throw new Error(`listener ${args.op}: give id or name`);
		if (!l) throw new Error(`listener ${args.op}: no listener ${args.id ?? JSON.stringify(args.name)} in this thread`);
		return l;
	};
	switch (args.op) {
		case "add": {
			if (typeof args.name !== "string" || !NAME.test(args.name)) throw new Error("listener add: name must be a-z, 0-9 and -, up to 40 chars");
			const src = sources[args.source];
			if (!src) throw new Error(`listener add: source must be one of ${Object.keys(sources).join(", ")}`);
			const params = src.checkParams(args.params ?? {});
			if ((args.action ?? "note") !== "note") throw new Error('listener add: action must be "note" (code actions come later)');
			const every = parseEvery(args.every ?? src.defaultEvery);
			const cap = parseCap(args.cap);
			const mine = store.mine(thread);
			if (mine.length >= MAX_PER_THREAD) throw new Error(`listener add: this thread has ${mine.length} listeners, the most there can be; remove one first`);
			if (mine.some((x) => x.name === args.name)) throw new Error(`listener add: this thread already has a listener named ${args.name}`);
			const id = store.add({ thread, name: args.name, source: args.source, params, action: "note", every, cap }, now());
			if (args.source === "daily") return `Added listener ${id} "${args.name}": ${src.describe(params)}. At most ${cap} a day.`;
			return (
					`Added listener ${id} "${args.name}". It runs ${src.describe(params)} every ${showEvery(every)}; when files changed, ` +
					`a dated report (diff, short) is written to /media and an [event · listener ${args.name}] note with the changed files, diffstat and report path comes to this thread. No change, no note. ` +
					`Three failed runs in a row tell this thread once; a failed run swaps nothing. At most ${cap} a day; past that it pauses and says so.`
				);
		}
		case "list": {
			const mine = store.mine(thread);
			if (!mine.length) return "No listeners in this thread.";
			const today = midnight(now());
			return mine
				.map((l) => {
					const s = store.stats(l.id);
					return (
						`${l.id} ${l.name} · ${statusOf(l)} · ${l.source}${l.params.label ? ` ${l.params.label}` : l.params.tool ? ` ${l.params.tool}` : ""} · every ${showEvery(l.every)} · ` +
						`${store.firedSince(l.id, today)}/${l.cap} today, ${s.fired ?? 0} fired of ${s.seen} seen` +
						`${s.failed ? `, ${s.failed} not delivered` : ""}${s.last ? `, last ${new Date(s.last).toISOString()}` : ""} · cost $${(s.cost ?? 0).toFixed(2)}`
					);
				})
				.join("\n");
		}
		case "remove": {
			const l = own();
			store.remove(l.id);
			return `Removed listener ${l.id} "${l.name}".`;
		}
		case "pause": {
			const l = own();
			store.setPaused(l.id, 1);
			return `Paused listener ${l.id} "${l.name}".`;
		}
		case "resume": {
			const l = own();
			store.setPaused(l.id, 0);
			return `Resumed listener ${l.id} "${l.name}"${l.paused === 2 ? ` (its cap is ${l.cap}/day; today's count still stands)` : ""}.`;
		}
		case "test": {
			const l = own();
			const src = sources[l.source];
			const ids = await src.latest(l.params, TEST_N);
			const evs = [];
			for (const id of ids) {
				const ev = await src.event(id);
				if (ev) evs.push(ev);
			}
			const lines = evs.map((ev) => `${ev.id} · ${ev.date} · ${ev.from} · ${ev.subject}`);
			return `Dry run of listener ${l.id} "${l.name}" on the newest ${lines.length} events (nothing fired, nothing recorded):\n${lines.join("\n") || "(none)"}`;
		}
		default:
			throw new Error("listener: op must be add, list, remove, pause, resume or test");
	}
};
