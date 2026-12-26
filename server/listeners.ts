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
// - Action `note`: a latent `[event · listener NAME]` note to the owning thread (log.ts's deliver), with the message id, date, sender, subject and the verbatim plain-text body. Its dedupe row (and, on a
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
// The tool (log.ts wraps listenerOp in defineTool as LISTENER_TOOL, a script-only tool like standing):
// add / list / remove / pause / resume / test, on the calling thread's own listeners only, at most 10 per thread.
import { mailbox } from "../harness/mail.ts";
import { type ExecFileOptions, execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { conf } from "./config.ts";
import { logHome, placed, placePath, tilde } from "./places.ts";

export type ListenerParams = Record<string, unknown>;
export interface ListenerRow {
	id: number;
	thread: number;
	name: string;
	source: string;
	params: string;
	filter: string;
	action: string;
	every: number;
	cap: number;
	cursor: string | null;
	paused: number;
	created: number;
	last_run: number | null;
}
export interface Listener extends Omit<ListenerRow, "params"> {
	params: ListenerParams;
}
export interface ListenerStats {
	seen: number;
	fired: number | null;
	failed: number | null;
	last: number | null;
	cost: number | null;
}
export interface ListenerEvent {
	id: string;
	from: string;
	subject: string;
	snippet: string;
	date: string;
	[k: string]: unknown;
}
export type ListenerRef = Pick<Listener, "id" | "thread" | "name" | "params">;
export interface ListenerSource {
	noun?: string;
	defaultEvery?: string;
	failTell?: number;
	describe: (params: ListenerParams) => string;
	checkParams: (params: ListenerParams) => ListenerParams;
	start: (params: ListenerParams, l?: ListenerRef) => Promise<string>;
	poll: (params: ListenerParams, cursor: string, l: ListenerRef) => Promise<{ ids: string[]; cursor: string; reset?: boolean }>;
	event: (id: string) => Promise<ListenerEvent | undefined>;
	body: (id: string) => Promise<string>;
	note: (l: ListenerRef, ev: ListenerEvent, body?: string) => string;
	latest: (params: ListenerParams, n: number) => Promise<string[]>;
}
export type ListenerStore = ReturnType<typeof openListenerStore>;

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e));
const errCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

export const TICK_MS = 60_000;
// How many listeners one thread may keep (limits.listenersPerThread).
export const maxPerThread = (home = logHome()): number => conf("limits.listenersPerThread", home);
export const TEST_N = 5;
// How long run (dedupe) rows are kept (limits.listenerKeepDays).
const keepRunsMs = (home: string): number => conf("limits.listenerKeepDays", home) * 86_400_000;
const MIN_EVERY = 60_000;
const DEFAULT_EVERY = "5m";
// A listener's daily cap when it names none (limits.listenerDailyCap).
const defaultCap = (home = logHome()): number => conf("limits.listenerDailyCap", home);
const MAX_CAP = 500;

const isBusy = (e: unknown) => /database is locked|SQLITE_BUSY/i.test(String((e as { message?: unknown })?.message ?? e));
// Retry SQLITE_BUSY asynchronously so in-process pi-durable transactions can resume and commit on the event loop.
export const retryBusy = async <T>(fn: () => T, limitMs = 5000): Promise<T> => {
	const end = Date.now() + limitMs;
	let wait = 2;
	for (;;) {
		try {
			return fn();
		} catch (e) {
			if (!isBusy(e) || Date.now() >= end) throw e;
			await new Promise((r) => setTimeout(r, wait));
			wait = Math.min(wait * 2, 100);
		}
	}
};

// ---- The store ----

export const openListenerStore = (dbPath: string, { busyTimeout = 5000, home = logHome() } = {}) => {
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
	if (busyTimeout !== 5000) db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
	const row = (r: ListenerRow | undefined): Listener | undefined => r && { ...r, params: JSON.parse(r.params) as ListenerParams };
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
	const tx = <T>(fn: () => T): T => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const r = fn();
			db.exec("COMMIT");
			return r;
		} catch (e: unknown) {
			db.exec("ROLLBACK");
			throw e;
		}
	};
	return {
		db,
		all: (log: (s: string) => void = (s) => console.log(s)): Listener[] =>
			(q.all.all() as unknown as ListenerRow[]).flatMap((r) => {
				try {
					const parsed = row(r);
					return parsed ? [parsed] : [];
				} catch (e: unknown) {
					log(`log: listener ${r.id}: params aren't valid JSON, skipped (${errMessage(e)})`);
					return [];
				}
			}),
		mine: (thread: number): Listener[] => (q.mine.all(thread) as unknown as ListenerRow[]).map((r) => row(r)!),
		get: (id: number): Listener | undefined => row(q.get.get(id) as ListenerRow | undefined),
		count: (thread: number): number => Number((q.count.get(thread) as { n: number } | undefined)?.n ?? 0),
		add: (l: Pick<Listener, "thread" | "name" | "source" | "params" | "action" | "every" | "cap">, at: number): number => Number(q.add.run(l.thread, l.name, l.source, JSON.stringify(l.params), l.action, l.every, l.cap, at).lastInsertRowid),
		remove: (id: number) => tx(() => (q.delRuns.run(id), q.del.run(id))),
		setPaused: (id: number, p: number) => q.pause.run(p, id),
		setCursor: (id: number, c: string) => q.cursor.run(String(c), id),
		setLastRun: (id: number, t: number) => q.lastRun.run(t, id),
		seen: (id: number, eid: string): boolean => !!q.seen.get(id, String(eid)),
		// The event's dedupe row, and the cursor with it when given, in one transaction.
		record: (id: number, eid: string, matched: number, at: number, cursor?: string) =>
			tx(() => {
				q.run.run(id, String(eid), at, matched, 0);
				if (cursor !== undefined) q.cursor.run(String(cursor), id);
			}),
		mark: (id: number, eid: string, matched: number) => q.mark.run(matched, id, String(eid)),
		firedSince: (id: number, t: number): number => Number((q.fired.get(id, t) as { n: number } | undefined)?.n ?? 0),
		stats: (id: number): ListenerStats => (q.stats.get(id) as ListenerStats | undefined) ?? { seen: 0, fired: 0, failed: 0, last: null, cost: 0 },
		prune: (now: number) => q.prune.run(now - keepRunsMs(home)),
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
const updateEnv = (): NodeJS.ProcessEnv => {
	const home = homedir();
	const extra = [`${home}/.local/bin`, `${home}/.cargo/bin`, "/opt/homebrew/bin", "/usr/local/bin"];
	const have = (process.env.PATH ?? "").split(":").filter(Boolean);
	return { ...process.env, PATH: [...have, ...extra.filter((d) => !have.includes(d)), "/usr/bin", "/bin"].filter((d, i, a) => a.indexOf(d) === i).join(":") };
};
const NOISE = new Set(["fetched-at.txt", "update.sh", "scripts"]);
const readTree = (root: string, top: string[]): Map<string, Buffer> => {
	const m = new Map<string, Buffer>();
	for (const t of top) {
		const p = join(root, t);
		if (!existsSync(p)) continue;
		if (!statSync(p).isDirectory()) m.set(t, readFileSync(p));
		else
			for (const f of readdirSync(p, { recursive: true, encoding: "utf8" })) {
				if (statSync(join(p, f)).isFile()) m.set(join(t, f), readFileSync(join(p, f)));
			}
	}
	return m;
};
const dayOf = (t: number): string => {
	const d = new Date(t);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const run = (cmd: string, args: string[], opts: ExecFileOptions = {}): Promise<string> =>
	new Promise((resolve, reject) => execFile(cmd, args, { encoding: "utf8", timeout: UPDATE_MS, maxBuffer: 256 << 20, ...opts }, (err, stdout) => (err ? reject(Object.assign(err, { stdout: String(stdout ?? "") })) : resolve(String(stdout ?? "")))));
// diff -ruN of the top-level entries; stdout with exit 1 is "they differ".
const treeDiff = async (a: string, b: string, top: string[]): Promise<string> => {
	let out = "";
	for (const t of top) {
		try {
			await run("diff", ["-ruN", join(a, t), join(b, t)]);
		} catch (e: unknown) {
			if (errCode(e) !== 1) throw e;
			out += String((e as { stdout?: unknown }).stdout ?? "");
		}
	}
	return out.replaceAll(`${a}/`, "before/").replaceAll(`${b}/`, "now/");
};
interface DiffStatItem {
	f: string;
	add: number;
	del: number;
}
interface SoftwareFileChange {
	path: string;
	status: "added" | "removed" | "changed";
}
export interface SoftwareUpdateResult {
	files: SoftwareFileChange[];
	diff: string;
	stat: DiffStatItem[];
	any: boolean;
}
// Per file {f, add, del} from a unified diff, by its hunk counts (so a removed line starting "-- " isn't a header).
const statOf = (diff: string): DiffStatItem[] => {
	const per: DiffStatItem[] = [];
	let old = 0, now = 0;
	for (const l of diff.split("\n")) {
		if (old > 0 || now > 0) {
			const cur = per.at(-1);
			if (l[0] === "+" && cur) (cur.add++, now--);
			else if (l[0] === "-" && cur) (cur.del++, old--);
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
export const updateSoftware = async (ref: string, tool: string, { commit = true, at = Date.now() }: { commit?: boolean; at?: number } = {}): Promise<SoftwareUpdateResult> => {
	const dir = join(ref, tool);
	const tmp = mkdtempSync(join(tmpdir(), `software-${tool}-`));
	try {
		let stderr = "";
		cpSync(join(dir, "update.sh"), join(tmp, "update.sh"));
		if (existsSync(join(dir, "scripts"))) cpSync(join(dir, "scripts"), join(tmp, "scripts"), { recursive: true });
		try {
			stderr = await new Promise<string>((resolve, reject) =>
				execFile("sh", [join(tmp, "update.sh")], { encoding: "utf8", timeout: UPDATE_MS, maxBuffer: 256 << 20, env: updateEnv() }, (err, _out, errText) => (err ? reject(err) : resolve(errText ?? ""))));
		} catch (e: unknown) {
			const err = e as { killed?: boolean; code?: unknown };
			throw new Error(`update.sh failed (${err.killed ? "timeout" : `exit ${err.code ?? "?"}`})`);
		}
		// A fetch that failed inside the script (it warns and still exits 0) must not be swapped in.
		if (/\bWARN/.test(stderr)) throw new Error("update.sh failed (warned)");
		const top = readdirSync(tmp).filter((f) => !NOISE.has(f));
		const before = readTree(dir, top), after = readTree(tmp, top);
		// Guard: a file that had content and is now empty is a failed fetch. Missing files can be an upstream removal, so
		// they only count when half or more of what was there is gone (a script that produced next to nothing).
		const emptied = [...before.keys()].filter((f) => (before.get(f)?.length ?? 0) > 0 && after.has(f) && (after.get(f)?.length ?? 0) === 0);
		const gone = [...before.keys()].filter((f) => !after.has(f));
		if (emptied.length || (before.size && gone.length * 2 >= before.size)) throw new Error(`update.sh failed (emptied ${emptied.length + (emptied.length ? 0 : gone.length)} file${emptied.length + (emptied.length ? 0 : gone.length) === 1 ? "" : "s"})`);
		const files: SoftwareFileChange[] = [
			...[...after.keys()].filter((f) => !before.has(f)).map((path) => ({ path, status: "added" as const })),
			...[...before.keys()].filter((f) => !after.has(f)).map((path) => ({ path, status: "removed" as const })),
			...[...after.keys()].filter((f) => before.has(f) && !before.get(f)!.equals(after.get(f)!)).map((path) => ({ path, status: "changed" as const })),
		].sort((x, y) => x.path.localeCompare(y.path));
		const diff = files.length ? await treeDiff(dir, tmp, top) : "";
		if (commit) {
			if (files.length && before.has("llms-full.txt")) {
				// Keep the before (once, if history is empty) and the new llms-full.txt, gzipped and dated.
				const history = join(dir, "history");
				mkdirSync(history, { recursive: true });
				if (!readdirSync(history).length) {
					const was = existsSync(join(dir, "fetched-at.txt")) ? readFileSync(join(dir, "fetched-at.txt"), "utf8").slice(0, 10) : "before";
					writeFileSync(join(history, `llms-full-${was}.txt.gz`), gzipSync(before.get("llms-full.txt")!));
				}
				if (after.has("llms-full.txt")) writeFileSync(join(history, `llms-full-${dayOf(at)}.txt.gz`), gzipSync(after.get("llms-full.txt")!));
			}
			// Swap the fresh copy in (always: fetched-at.txt moves on even when nothing changed).
			for (const f of readdirSync(tmp)) {
				if (f === "update.sh" || f === "scripts") continue;
				rmSync(join(dir, f), { recursive: true, force: true });
				renameSync(join(tmp, f), join(dir, f));
			}
		}
		return { files, diff, stat: statOf(diff), any: files.length > 0 };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
};

const stamp = (t: number): string => {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${dayOf(t)}-${p(d.getHours())}${p(d.getMinutes())}`;
};
const diffstat = (stat: DiffStatItem[]): string => {
	const add = stat.reduce((n, s) => n + s.add, 0), del = stat.reduce((n, s) => n + s.del, 0);
	return `${stat.length} file${stat.length === 1 ? "" : "s"} changed, +${add} -${del}`;
};
export const softwareReport = (tool: string, r: SoftwareUpdateResult, at: number, home = logHome()): string => {
	const lines = r.diff.split("\n");
	const DIFF_LINES = conf("limits.listenerDiffLines", home);
	const L = [`# ${tool} docs · ${dayOf(at)}`, "", `Refreshed by ${tilde("ref")}/software/${tool}/update.sh; the folder now holds the new copy. ${diffstat(r.stat)}.`, ""];
	for (const status of ["added", "removed", "changed"] as const) {
		const list = r.files.filter((f) => f.status === status);
		if (list.length)
			L.push(
				`${status[0].toUpperCase()}${status.slice(1)} (${list.length}):`,
				...list.slice(0, 100).map((f) => {
					const st = r.stat.find((s) => s.f === f.path);
					return `- ${f.path}${st ? ` (+${st.add} -${st.del})` : ""}`;
				}),
				...(list.length > 100 ? [`- … ${list.length - 100} more`] : []),
				"",
			);
	}
	L.push(`Diff${lines.length > DIFF_LINES ? ` (first ${DIFF_LINES} of ${lines.length} lines; the full text is in the folder, before/ is gone: read the files)` : ""}:`, "", "```diff", ...lines.slice(0, DIFF_LINES), "```", "");
	return L.join("\n");
};

// ---- Rex's app and CLI (the rex source of "software" also reports these; they were updates.mjs's) ----

// The Rex Beta app build (installed vs the Sparkle appcast) and the rex CLI/server (`rex version`). Never installs anything.
// What was last seen rides in the listener's cursor as JSON {appBuild, cliCommit, cliBuilt, cliApi}, so only new things are reported.
interface RexAppItem {
	build: number;
	version?: string;
	date: string;
	cli?: string[];
}
interface RexAppInfo {
	installed: number;
	newest: number;
	items: RexAppItem[];
	behind: number;
}
interface RexCliInfo {
	version: string;
	commit?: string;
	built?: string;
	api?: string;
	changed: boolean;
	wasApi?: string;
}
export interface RexState {
	appBuild?: number;
	cliCommit?: string;
	cliBuilt?: string;
	cliApi?: string;
	[k: string]: unknown;
}
export interface RexCheckResult {
	app?: RexAppInfo;
	cli?: RexCliInfo;
	errors: string[];
}

const REX_APPS = ["/Applications/Rex.app/Contents/Info", "/Applications/Rex Beta.app/Contents/Info"];
const rexAppPlist = (): string => REX_APPS.find((p) => existsSync(`${p}.plist`)) ?? REX_APPS[0];
const xmlTag = (xml: string, name: string): string | undefined => xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1].trim();
const appcast = async (url: string): Promise<RexAppItem[]> => {
	const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`appcast ${res.status}`);
	const xml = await res.text();
	return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
		.map(([, it]) => {
			const desc = (xmlTag(it, "description") ?? "").replace(/^<!\[CDATA\[|\]\]>$/g, "").trim();
			return { build: Number(xmlTag(it, "sparkle:version")), version: xmlTag(it, "sparkle:shortVersionString"), date: new Date(xmlTag(it, "pubDate") ?? 0).toISOString(), cli: desc.match(/Rex (\S+) \(`([0-9a-f]+)`\)/)?.slice(1, 3) };
		})
		.filter((i) => i.build)
		.sort((a, b) => b.build - a.build);
};
// -> {app?: {installed, newest, items, behind}, cli?: {version, commit, built, api, changed, wasApi}, errors: []}; a part that fails is in errors.
export const rexCheck = async (state: RexState): Promise<RexCheckResult> => {
	const errors: string[] = [];
	const out: RexCheckResult = { errors };
	try {
		const app = rexAppPlist();
		const plist = async (key: string) => (await run("defaults", ["read", app, key], { timeout: 30_000 })).trim();
		const installed = Number(await plist("CFBundleVersion"));
		const items = await appcast(await plist("SUFeedURL"));
		const seen = Math.max(installed, state.appBuild ?? 0);
		out.app = { installed, newest: items[0]?.build ?? installed, items: items.filter((i) => i.build > seen), behind: items.filter((i) => i.build > installed).length };
	} catch (e: unknown) {
		errors.push(`app: ${errMessage(e).split("\n")[0]}`);
	}
	try {
		const o = await run("rex", ["version"], { timeout: 30_000, env: updateEnv() });
		const cli = { version: o.split("\n")[0].replace(/^rex\s+/, "").trim(), commit: o.match(/commit:\s*(\S+)/)?.[1], built: o.match(/built:\s*(\S+)/)?.[1], api: o.match(/api:\s*(.+)/)?.[1].trim() };
		const changed = Boolean(state.cliCommit && cli.commit !== state.cliCommit);
		out.cli = { ...cli, changed, wasApi: changed ? state.cliApi : undefined };
	} catch (e: unknown) {
		errors.push(`cli: ${errMessage(e).split("\n")[0]}`);
	}
	return out;
};
const readCursor = (c: string | undefined): Record<string, unknown> => {
	try {
		const o = JSON.parse(c ?? "");
		return o && typeof o === "object" ? (o as Record<string, unknown>) : {};
	} catch {
		return {};
	}
};
// The cursor after a check: the newest build seen and the CLI as it is now.
const nextState = (state: RexState, { app, cli }: RexCheckResult): RexState => ({
	...state,
	...(app && { appBuild: Math.max(app.newest, state.appBuild ?? 0) }),
	...(cli && { cliCommit: cli.commit, cliBuilt: cli.built, cliApi: cli.api }),
});
type SoftwareEvent = ListenerEvent & {
	kind?: "app" | "cli";
	app?: RexAppInfo;
	cli?: RexCliInfo;
	files?: SoftwareFileChange[];
	diffstat?: string;
	report?: string;
};
const rexEvents = ({ app, cli }: RexCheckResult, at: number): SoftwareEvent[] => {
	const date = new Date(at).toISOString();
	const evs: SoftwareEvent[] = [];
	if (app?.items.length) evs.push({ id: `rex-app-${app.newest}`, kind: "app", from: "rex", subject: `app build ${app.newest} available`, snippet: "", date, app });
	if (cli?.changed) evs.push({ id: `rex-cli-${cli.commit}`, kind: "cli", from: "rex", subject: `CLI now ${cli.version}`, snippet: "", date, cli });
	return evs;
};
const rexNote = (l: ListenerRef, ev: SoftwareEvent): string => {
	const head = `[event · listener ${l.name}] Rex ${ev.kind === "app" ? "app" : "CLI"} update · ${ev.date}\n`;
	const tail = `(Listener ${l.id}, set up by this thread. Never installs anything. Read and decide: nothing, a todo, or a tell.)`;
	if (ev.kind === "cli" && ev.cli) {
		const c = ev.cli;
		return `${head}rex ${c.version} · commit ${c.commit?.slice(0, 12)} · built ${c.built} · api ${c.api}${c.wasApi && c.wasApi !== c.api ? ` (API changed: ${c.wasApi} → ${c.api})` : ""}\n${tail}`;
	}
	const a = ev.app!;
	return (
		`${head}build ${a.newest} available (installed ${a.installed}, ${a.behind} build${a.behind === 1 ? "" : "s"} behind); not installed, Rex Beta updates itself through Sparkle when the user chooses.\n` +
		`${a.items.map((i) => `- ${i.build} (${i.version}) ${i.date.slice(0, 16).replace("T", " ")} UTC, CLI ${i.cli?.[0] ?? "?"}`).join("\n")}\n` +
		`Release notes are in Superlogical's Community MCP (Discord sign-in), not fetched here. ${tail}`
	);
};

export const softwareSource = ({ ref = join(placePath("ref"), "software"), media = `${logHome()}/media`, now = Date.now, rex = rexCheck }: { ref?: string; media?: string; now?: () => number; rex?: (state: RexState) => Promise<RexCheckResult> } = {}): ListenerSource => {
	const events = new Map<string, SoftwareEvent>(); // id -> event, from poll/latest to event()
	const tool = (params: ListenerParams): string => String(params?.tool ?? "");
	const isRex = (params: ListenerParams): boolean => tool(params) === "rex";
	// The cursor of a rex listener is JSON (see above).
	const stateOf = (c: string | undefined): RexState => readCursor(c) as RexState;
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
			const ids: string[] = [];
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
			let file: string;
			for (let n = 1; ; n++) {
				file = `software-${tool(params)}-${stamp(at)}${n > 1 ? `-${n}` : ""}.md`;
				try {
					writeFileSync(join(media, file), report, { flag: "wx" });
					break;
				} catch (e: unknown) {
					if (errCode(e) !== "EEXIST" || n > 50) throw e;
				}
			}
			const id = `${tool(params)}-${at}`;
			events.set(id, { id, from: tool(params), subject: diffstat(r.stat), snippet: r.files.map((f) => f.path).slice(0, 20).join(" "), date: new Date(at).toISOString(), files: r.files, diffstat: diffstat(r.stat), report: `/media/${file}` });
			return { ids: [id, ...ids], cursor: next };
		},
		event: async (id) => events.get(id),
		body: async () => "",
		note: (l, ev) => {
			const se = ev as SoftwareEvent;
			if (se.kind) return rexNote(l, se);
			const files = se.files ?? [];
			return (
				`[event · listener ${l.name}] ${l.params.tool} docs updated · ${se.date}\n${se.diffstat}: ${files.slice(0, 15).map((f) => `${f.status} ${f.path}`).join(", ")}${files.length > 15 ? `, … ${files.length - 15} more` : ""}\n` +
				`Report with the diff: ${se.report} (listener ${l.id}, set up by this thread; its folder ${tilde("ref")}/software/${l.params.tool} already holds the new copy). ` +
				`Read it and decide: nothing, a todo, or a tell. Include the standing check: does a new upstream feature replace something of ours (cruft)?`
			);
		},
		// A dry run for `test`: what update.sh would change now, nothing swapped or written.
		latest: async (params) => {
			const at = now();
			const r = await updateSoftware(ref, tool(params), { commit: false, at });
			const ids: string[] = [];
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
const REMINDER_PREFIX = "[event · reminder ";
const isDailyRound = (l?: ListenerRef): boolean => !l || l.name === "daily-round";
const hhmm = (t: number): string => `${String(new Date(t).getHours()).padStart(2, "0")}:${String(new Date(t).getMinutes()).padStart(2, "0")}`;
type DailyEvent = ListenerEvent & {
	n: number;
	since: number;
	counts: string;
	open: Array<{ id: string; days: number }>;
};
interface DailyCursor {
	day?: string | null;
	eid?: number;
	at?: number;
}
export const dailySource = ({
	db,
	now = Date.now,
	mailboxOf = mailbox,
	congestionFor,
}: {
	db: DatabaseSync;
	now?: () => number;
	mailboxOf?: (thread: number) => unknown[];
	congestionFor?: (thread: number) => string | null;
}): ListenerSource => {
	const events = new Map<string, DailyEvent>();
	const maxEid = (thread: number): number => Number((db.prepare("SELECT coalesce(max(id), 0) AS m FROM entries WHERE conversation_id = ?").get(thread) as { m: number } | undefined)?.m ?? 0);
	// Entries after eid that the thread didn't write itself: what others put in its conversation (log.third notes and
	// tells, log.user the user's words, log.event notes), not the daily rounds or custom daily reminders themselves.
	const fresh = (thread: number, eid: number): Array<{ kind: string; n: number }> =>
		db
			.prepare(
				`SELECT json_extract(record, '$.kind') AS kind, count(*) AS n FROM entries
				 WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.kind') IN ('log.third', 'log.user', 'log.event')
				   AND coalesce(substr(json_extract(record, '$.data.text'), 1, ${DAILY_PREFIX.length}), '') != ?
				   AND coalesce(substr(json_extract(record, '$.data.text'), 1, ${REMINDER_PREFIX.length}), '') != ?
				 GROUP BY 1`,
			)
			.all(thread, eid, DAILY_PREFIX, REMINDER_PREFIX) as unknown as Array<{ kind: string; n: number }>;
	// Todos the thread owns that changed since `since` (ms): the newest revision of every todo list, items with owner = thread.
	const touched = (thread: number, since: number): number => {
		let n = 0;
		const rows = db
			.prepare(
				`SELECT r.content AS c FROM documents d JOIN document_revisions r ON r.document_id = d.id
				 WHERE d.kind IN ('"log.todos"', 'log.todos') AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`,
			)
			.all() as unknown as Array<{ c: string }>;
		for (const { c } of rows) {
			try {
				const parsed = JSON.parse(c) as { items?: Array<{ owner?: unknown; touched?: number; created?: number }> };
				for (const t of parsed.items ?? []) if (Number(t.owner) === thread && (t.touched ?? t.created ?? 0) > since) n++;
			} catch {}
		}
		return n;
	};
	// Open todos the thread owns, stalest first (id and days untouched), so an idle round still has a concrete gap to look at.
	const stale = (thread: number, t: number): Array<{ id: string; days: number }> => {
		const out: Array<{ id: string; days: number }> = [];
		const rows = db
			.prepare(
				`SELECT r.content AS c FROM documents d JOIN document_revisions r ON r.document_id = d.id
				 WHERE d.kind IN ('"log.todos"', 'log.todos') AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`,
			)
			.all() as unknown as Array<{ c: string }>;
		for (const { c } of rows) {
			try {
				const parsed = JSON.parse(c) as { items?: Array<{ id: string; owner?: unknown; status?: string; someday?: boolean; touched?: number; created?: number }> };
				for (const x of parsed.items ?? [])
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
		describe: (params) => `a daily wake at ${params.at} local (always fires; remove when done)`,
		checkParams: (params) => {
			const extra = Object.keys(params).filter((k) => k !== "at" && k !== "label");
			if (extra.length) throw new Error(`daily params take only at and label (not ${extra.join(", ")})`);
			if (typeof params.at !== "string" || !DAILY_AT.test(params.at)) throw new Error('params.at must be a local time like "07:00"');
			return { at: params.at, ...(typeof params.label === "string" && params.label ? { label: params.label } : {}) };
		},
		// Nothing before now counts as new; if today's `at` has already passed, start firing tomorrow instead of 60s from now.
		start: async (params, l) => {
			const t = now();
			let day: string | null = null;
			if (typeof params?.at === "string" && DAILY_AT.test(params.at)) {
				const [h, m] = params.at.split(":").map(Number);
				const due = new Date(t);
				due.setHours(h, m, 0, 0);
				if (t >= due.getTime()) day = dayOf(t);
			}
			return JSON.stringify({ day, eid: l ? await retryBusy(() => maxEid(l.thread)) : 0, at: t });
		},
		poll: async (params, cursor, l) => {
			const t = now();
			const c = readCursor(cursor) as DailyCursor;
			if (typeof params?.at !== "string" || !DAILY_AT.test(params.at)) throw new Error(`params.at ${JSON.stringify(params?.at)} isn't HH:MM`);
			const [h, m] = params.at.split(":").map(Number);
			const due = new Date(t);
			due.setHours(h, m, 0, 0);
			if (c.day === dayOf(t) || t < due.getTime()) return { ids: [], cursor };
			const { eid, kinds, todos, open } = await retryBusy(() => ({
				eid: maxEid(l.thread),
				kinds: Object.fromEntries(fresh(l.thread, c.eid ?? 0).map((r) => [r.kind, r.n])) as Record<string, number>,
				todos: touched(l.thread, c.at ?? 0),
				open: stale(l.thread, t),
			}));
			const next = JSON.stringify({ day: dayOf(t), eid, at: t });
			const n = Object.values(kinds).reduce((a, b) => a + b, 0) + todos;
			const id = `daily-${l.id}-${dayOf(t)}`;
			const parts = [
				kinds["log.user"] && `${kinds["log.user"]} from the user`,
				kinds["log.third"] && `${kinds["log.third"]} note${kinds["log.third"] === 1 ? "" : "s"}/tell${kinds["log.third"] === 1 ? "" : "s"}`,
				kinds["log.event"] && `${kinds["log.event"]} event${kinds["log.event"] === 1 ? "" : "s"}`,
				todos && `${todos} owned todo${todos === 1 ? "" : "s"} touched`,
			].filter(Boolean) as string[];
			const mail = mailboxOf(l.thread).length;
			if (mail) parts.push(`${mail} letter${mail === 1 ? "" : "s"} waiting in its mailbox`);
			// Code first (docs/threads.md): skip seeded daily-round when nothing is new, nothing waits and no open todo is owned.
			// Explicit thread-added reminders (name !== "daily-round") always wake at params.at.
			if (isDailyRound(l) && !n && !mail && !open.length) return { ids: [], cursor: next };
			events.set(id, { id, from: "daily", subject: parts.join(", "), snippet: "", date: new Date(t).toISOString(), n, since: c.at ?? t, counts: parts.join(", "), open });
			return { ids: [id], cursor: next };
		},
		event: async (id) => events.get(id),
		body: async () => "",
		note: (l, ev) => {
			const de = ev as DailyEvent;
			let queueNote = "";
			try {
				const sig = congestionFor?.(l.thread);
				if (sig) queueNote = `\n${sig}`;
			} catch {}
			if (!isDailyRound(l)) {
				const ctx = de.counts ? ` (${de.counts})` : "";
				return `${REMINDER_PREFIX}${l.name}] ${l.params.label ?? `scheduled wake at ${l.params.at}`}${ctx}. (Listener #${l.id}, daily at ${l.params.at}; remove with \`listener {op: "remove", id: ${l.id}}\` when done.)${queueNote}`;
			}
			const since = dayOf(de.since) === dayOf(Date.parse(de.date)) ? hhmm(de.since) : `${dayOf(de.since).slice(5)} ${hhmm(de.since)}`;
			const open = de.open?.length ? ` Your open todos, stalest first: ${de.open.map((o) => `${o.id} (${o.days}d)`).join(", ")}.` : "";
			return (
				`${DAILY_PREFIX} ${l.params.label ?? l.name}: ${de.n ? `${de.n} new since ${since}: ${de.counts}` : `nothing new since ${since}`}.${open} ` +
				'The user\'s standing goal (12-04): "every thread to be empowered to do the highest leverage thing that provides value to itself me and the overall system". ' +
				"Nothing new is not a reason to rest: measure where you stand against your goals (your standing asks, the todos you own, your memo), " +
				"pick the one highest-leverage thing for you, the user and the whole system, and do it now; talk directly with whoever holds what you need. " +
				"Settle routine work, flag only the user's calls; end with · only if you looked and truly found nothing worth doing. " +
				`You may set your own wake-ups (listener add, source daily) as your goals need.${queueNote}`
			);
		},
		latest: async () => [],
	};
};

// ---- Parsing what a thread sends ----

export const parseEvery = (s: string | number = DEFAULT_EVERY): number => {
	const m = /^(\d+)\s*(s|m|min|h|d)$/.exec(String(s).trim());
	if (!m) throw new Error(`every: "${s}" is not like 5m, 1h, 1d`);
	const ms = Number(m[1]) * (m[2] === "s" ? 1000 : m[2] === "d" ? 86_400_000 : m[2] === "h" ? 3_600_000 : 60_000);
	if (ms < MIN_EVERY) throw new Error("every: at least 1m");
	return ms;
};
export const parseCap = (s: string | number = defaultCap()): number => {
	const m = /^(\d+)(?:\s*\/\s*(?:day|d))?$/.exec(String(s).trim());
	if (!m || Number(m[1]) < 1) throw new Error(`cap: "${s}" is not like 20/day`);
	if (Number(m[1]) > MAX_CAP) throw new Error(`cap: at most ${MAX_CAP}/day`);
	return Number(m[1]);
};
const showEvery = (ms: number): string => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`);
const midnight = (t: number): number => {
	const d = new Date(t);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
};

// ---- The note ----

const capText = (l: Listener, eid: string, noun = "event"): string =>
	`[event · listener ${l.name}] paused: its cap of ${l.cap}/day is reached. ${noun} ${eid} matched and was not delivered; ` +
	`\`listener {op: "resume", id: ${l.id}}\` delivers it and goes on (or raise the cap by removing and adding it).`;

// ---- The scheduler ----

// sources: {name: source}; deliver(thread, text) queues a note to that thread. Returns { tick, stop }.
export const startListeners = ({
	store,
	sources,
	deliver,
	shouldSkip,
	now = Date.now,
	every = TICK_MS,
	log = (s: string) => console.log(s),
	timer = true,
}: {
	store: ListenerStore;
	sources: Record<string, ListenerSource>;
	deliver: (thread: number, text: string) => Promise<unknown>;
	shouldSkip?: (l: Listener) => boolean;
	now?: () => number;
	every?: number;
	log?: (s: string) => void;
	timer?: boolean;
}) => {
	const failing = new Map<number, number>(); // listener id -> consecutive poll failures (sources with failTell)
	let busy = false;
	const pollOne = async (l: Listener): Promise<void> => {
		const src = sources[l.source];
		if (!src) return log(`log: listener ${l.id}: no source ${l.source}`);
		if (!l.cursor) {
			const cur = await src.start(l.params, l);
			await retryBusy(() => store.setCursor(l.id, cur));
			return log(`log: listener ${l.id}: started (no backfill)`);
		}
		const { ids, cursor, reset } = await src.poll(l.params, l.cursor, l);
		if (reset) log(`log: listener ${l.id}: cursor unknown to the source, restarted from now`);
		const fresh: string[] = [];
		for (const id of ids) if (!(await retryBusy(() => store.seen(l.id, id)))) fresh.push(id);
		const evs: Array<ListenerEvent | undefined> = [];
		for (const id of fresh) evs.push(await src.event(id));
		let fired = 0, skipped = 0;
		for (const [i, id] of fresh.entries()) {
			const at = now();
			const lastOne = i === fresh.length - 1 ? cursor : undefined;
			const ev = evs[i];
			if (!ev) {
				await retryBusy(() => store.record(l.id, id, 0, at, lastOne));
				skipped++;
				continue;
			}
			if ((await retryBusy(() => store.firedSince(l.id, midnight(at)))) >= l.cap) {
				await retryBusy(() => store.setPaused(l.id, 2));
				log(`log: listener ${l.id}: cap ${l.cap}/day reached at ${id}; paused`);
				await deliver(l.thread, capText(l, id, src.noun)).catch((e: unknown) => log(`log: listener ${l.id}: cap note failed (${errMessage(e)})`));
				return;
			}
			const body = await src.body(id);
			await retryBusy(() => store.record(l.id, id, 1, at, lastOne));
			try {
				await deliver(l.thread, src.note(l, ev, body));
				fired++;
			} catch (e: unknown) {
				await retryBusy(() => store.mark(l.id, id, -1));
				log(`log: listener ${l.id}: note for ${id} not delivered (${errMessage(e)})`);
			}
		}
		if (!fresh.length && cursor !== l.cursor) await retryBusy(() => store.setCursor(l.id, cursor));
		if (fresh.length) log(`log: listener ${l.id}: ${fresh.length} new, ${fired} fired, ${skipped} skipped`);
	};
	const tick = async (): Promise<void> => {
		if (busy) return;
		busy = true;
		try {
			const t = now();
			await retryBusy(() => store.prune(t));
			for (const l of await retryBusy(() => store.all(log))) {
				if (l.paused || shouldSkip?.(l) || (l.last_run != null && t - l.last_run < l.every)) continue;
				await retryBusy(() => store.setLastRun(l.id, t)).then(() => pollOne(l)).then(
					() => failing.delete(l.id),
					async (e: unknown) => {
						log(`log: listener ${l.id}: poll failed (${errMessage(e)})`);
						const n = (failing.get(l.id) ?? 0) + 1;
						failing.set(l.id, n);
						// N in a row tells the thread once (until a poll succeeds again).
						const t = sources[l.source]?.failTell;
						if (t && n === t)
							await deliver(l.thread, `[event · listener ${l.name}] ${t} polls in a row failed (last: ${errMessage(e) || "error"}). Nothing was changed; it keeps trying every ${showEvery(l.every)}. Told once.`).catch((x: unknown) => log(`log: listener ${l.id}: failure note failed (${errMessage(x)})`));
					},
				);
			}
		} catch (e: unknown) {
			log(`log: listener tick failed (${errMessage(e)})`);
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
		"op add {name, source: \"daily\", params: {at: \"HH:MM\" local, label?}}: a daily wake/reminder at that local time (always fires, unlike daily-round; remove when done). " +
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
const statusOf = (l: Listener): string => (l.paused === 2 ? "paused (cap reached)" : l.paused ? "paused" : !l.cursor ? "starting" : "on");

export interface ListenerOpArgs {
	op?: string;
	id?: number | string;
	name?: string;
	source?: string;
	params?: ListenerParams;
	action?: string;
	every?: string | number;
	cap?: string | number;
}

// One op for thread `thread`; resolves the text the thread sees. A thread reaches only its own listeners: any other id
// or name is "no listener … in this thread", whether or not it exists elsewhere.
export const listenerOp = async ({ store, sources, now = Date.now, home = logHome() }: { store: ListenerStore; sources: Record<string, ListenerSource>; now?: () => number; home?: string }, thread: number, args: ListenerOpArgs = {}): Promise<string> => {
	const own = async (): Promise<Listener> => {
		const mine = await retryBusy(() => store.mine(thread));
		const l = args.id !== undefined ? mine.find((x) => x.id === Number(args.id)) : args.name !== undefined ? mine.find((x) => x.name === args.name) : undefined;
		if (args.id === undefined && args.name === undefined) throw new Error(`listener ${args.op}: give id or name`);
		if (!l) throw new Error(`listener ${args.op}: no listener ${args.id ?? JSON.stringify(args.name)} in this thread`);
		return l;
	};
	switch (args.op) {
		case "add": {
			if (typeof args.name !== "string" || !NAME.test(args.name)) throw new Error("listener add: name must be a-z, 0-9 and -, up to 40 chars");
			const src = args.source ? sources[args.source] : undefined;
			if (!src || !args.source) throw new Error(`listener add: source must be one of ${Object.keys(sources).join(", ")}`);
			const params = src.checkParams(args.params ?? {});
			if ((args.action ?? "note") !== "note") throw new Error('listener add: action must be "note" (code actions come later)');
			const every = parseEvery(args.every ?? src.defaultEvery);
			const cap = parseCap(args.cap ?? defaultCap(home));
			const mine = await retryBusy(() => store.mine(thread));
			if (mine.length >= maxPerThread(home)) throw new Error(`listener add: this thread has ${mine.length} listeners, the most there can be; remove one first`);
			if (mine.some((x) => x.name === args.name)) throw new Error(`listener add: this thread already has a listener named ${args.name}`);
			const id = await retryBusy(() => store.add({ thread, name: args.name!, source: args.source!, params, action: "note", every, cap }, now()));
			if (args.source === "daily") return `Added listener ${id} "${args.name}": ${src.describe(params)}. At most ${cap} a day.`;
			return (
				`Added listener ${id} "${args.name}". It runs ${src.describe(params)} every ${showEvery(every)}; when files changed, ` +
				`a dated report (diff, short) is written to /media and an [event · listener ${args.name}] note with the changed files, diffstat and report path comes to this thread. No change, no note. ` +
				`Three failed runs in a row tell this thread once; a failed run swaps nothing. At most ${cap} a day; past that it pauses and says so.`
			);
		}
		case "list": {
			const mine = await retryBusy(() => store.mine(thread));
			if (!mine.length) return "No listeners in this thread.";
			const today = midnight(now());
			return await retryBusy(() =>
				mine
					.map((l) => {
						const s = store.stats(l.id);
						return (
							`${l.id} ${l.name} · ${statusOf(l)} · ${l.source}${l.params.label ? ` ${l.params.label}` : l.params.tool ? ` ${l.params.tool}` : ""} · every ${showEvery(l.every)} · ` +
							`${store.firedSince(l.id, today)}/${l.cap} today, ${s.fired ?? 0} fired of ${s.seen} seen` +
							`${s.failed ? `, ${s.failed} not delivered` : ""}${s.last ? `, last ${new Date(s.last).toISOString()}` : ""} · cost $${(s.cost ?? 0).toFixed(2)}`
						);
					})
					.join("\n"),
			);
		}
		case "remove": {
			const l = await own();
			await retryBusy(() => store.remove(l.id));
			return `Removed listener ${l.id} "${l.name}".`;
		}
		case "pause": {
			const l = await own();
			await retryBusy(() => store.setPaused(l.id, 1));
			return `Paused listener ${l.id} "${l.name}".`;
		}
		case "resume": {
			const l = await own();
			await retryBusy(() => store.setPaused(l.id, 0));
			return `Resumed listener ${l.id} "${l.name}"${l.paused === 2 ? ` (its cap is ${l.cap}/day; today's count still stands)` : ""}.`;
		}
		case "test": {
			const l = await own();
			const src = sources[l.source];
			const ids = await src.latest(l.params, TEST_N);
			const evs: ListenerEvent[] = [];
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
