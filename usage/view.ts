// Run a named view from usage/views.sql over log.sqlite, read-only (numbers as views, records one query away).
// node usage/view.mjs <name> [--rows] [--day YYYY-MM-DD, default today] [--thread N] [--todo ID] [--from ms] [--to ms] [--json]
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { price } from "./claudecode.ts";
import { readJobs, inherit } from "./cost-items.ts";
import { dayStartMs, localDay } from "../server/organs.ts";

const src = readFileSync(new URL("./views.sql", import.meta.url), "utf8");
export const views = {};
for (const block of src.split(/\n(?=-- @name )/).slice(1)) {
	const [head, ...rest] = block.split("\n");
	const name = head.match(/@name (\S+)/)[1], rows = head.match(/@rows (\S+)/)?.[1];
	views[name] = { rows, sql: rest.filter((l) => !l.startsWith("--")).join("\n").trim().replace(/;\s*$/, "") };
}
const expand = (sql) => sql.replace(/@([\w-]+)/g, (_, n) => expand(views[n].sql));

// params: thread, todo (ids), from/to (ms; override the day). Views read them as :thread, :todo, :from, :to.
// jobCost: {jobId: usd} from cost-items.mjs (GET /api/cost/items .jobs), the pills' price: a record's cost less the calls
// another job's run owns when one Claude Code session served several jobs. Without it a job costs its record's usage.cost.
export const run = (name, { day, rows = false, home = process.env.LOG_HOME ?? `${homedir()}/.log`, jobsHome = `${homedir()}/.rexcel`, params = {}, jobCost = {}, ledger = {} } = {}) => {
	const v = views[rows ? views[name].rows ?? name : name];
	if (!v) throw new Error(`no view ${name}; have ${Object.keys(views).join(", ")}`);
	day ??= localDay(); // today, in the instance's zone
	// log.sqlite attached read-only (writes to it fail); the job records (~/.rexcel/jobs/*.json, outside log.sqlite) loaded
	// into a scratch in-memory table `jobs`, so one query can add up threads and jobs and list both.
	const db = new DatabaseSync(":memory:");
	try {
		db.exec(`ATTACH 'file:${home}/log.sqlite?mode=ro' AS l; CREATE TABLE jobs (id TEXT, at INTEGER, ended INTEGER, thread INTEGER, todo TEXT, brief TEXT, model TEXT, outcome TEXT, cost REAL)`);
		const ins = db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?)"), dir = `${jobsHome}/jobs`;
		// A continue job (no brief, no todo, same cel and Claude Code session as the job before it) takes that job's todo,
		// as cost-items.mjs's inherit gives the pills.
		for (const j of inherit(readJobs(dir))) {
			ins.run(j.id, +j.set || null, +j.end || null, +j.from || null, j.todo ?? null, j.name ?? j.brief ?? null, j.model ?? null, String(j.outcome ?? "?").split(/[ :]/)[0], jobCost[j.id] ?? j.usage?.cost ?? 0);
		}
		// Claude Code calls (log_state "cc-call": workers, the user's own sessions, checkers), priced by claudecode.mjs's table into
		// a scratch `cc` table: the per-call record of worker spend, by when each call happened. A worker call's job is its
		// worktree's or container's name (…/log-YYYYMMDD-HHMMSS-ADDR → YYYYMMDD-HHMMSS-ADDR).
		// from/to: ms, or a local day (YYYY-MM-DD; to is exclusive, so a week is from=Mon&to=next Mon).
		const at = (x) => (/^\d{4}-\d\d-\d\d$/.test(x ?? "") ? dayStartMs(x) : Number(x) || undefined);
		const from = at(params.from) ?? dayStartMs(day), to = at(params.to) ?? (params.from ? Date.now() : from + 86_400_000);
		db.exec("CREATE TABLE cc (id TEXT, at INTEGER, model TEXT, cwd TEXT, session TEXT, job TEXT, cost REAL, wait INTEGER)");
		const cc = db.prepare("INSERT INTO cc VALUES (?,?,?,?,?,?,?,?)");
		for (const { key, value } of db.prepare("SELECT key, value FROM l.log_state WHERE store = 'cc-call' AND json_extract(value, '$.at') >= ? AND json_extract(value, '$.at') < ?").all(/^(days|lifetime)/.test(name) || /@(days|lifetime)/.test(views[name]?.sql ?? "") ? 0 : from - 30 * 86_400_000, to + 86_400_000)) {
			const c = JSON.parse(value);
			cc.run(key, c.at, c.model ?? null, c.cwd ?? null, c.session ?? null, c.cwd?.match(/(\d{8}-\d{6}-[.\d]+)/)?.[1] ?? null, price(c.model, c.tokens ?? {}) ?? 0, c.wait ?? null);
		}
		// ledger: costhistory's lifetime per thread (GET /api/cost/daily .threads, every call telemetry and pi-durable's ledger
		// know of) and its warm-up pings per thread (.warm.threads), into scratch `ledger` (thread, usd, warm): what lifetime
		// adds on top of the entries.
		db.exec("CREATE TABLE ledger (thread INTEGER, usd REAL, warm REAL)");
		const li = db.prepare("INSERT INTO ledger VALUES (?,?,?)");
		for (const [t, usd] of Object.entries(ledger.threads ?? {})) li.run(Number(t) || null, usd, ledger.warm?.threads?.[t] ?? 0);
		// The same per local day (.days[].threads): `ledger_day` (start, thread, usd), costhistory's count of each thread's day.
		db.exec("CREATE TABLE ledger_day (start INTEGER, thread INTEGER, usd REAL)");
		const ld = db.prepare("INSERT INTO ledger_day VALUES (?,?,?)");
		for (const d of ledger.days ?? []) for (const [t, usd] of Object.entries(d.threads ?? {})) ld.run(d.start, Number(t) || null, usd);
		// The work laptop's Claude Code history (copied to ~/.log/ap-claude/projects, indexed by claudecode.ts into its own
		// ~/.log/ap-claude/log.sqlite, kept apart from Log's totals) attached read-only as `ap` when a view reads it.
		// Scratch `apcc` (id, at, model, session, cwd, cost), priced like `cc`.
		if (/\bapcc\b/.test(expand(v.sql))) {
			db.exec(`ATTACH 'file:${home}/ap-claude/log.sqlite?mode=ro' AS ap; CREATE TABLE apcc (id TEXT, at INTEGER, model TEXT, session TEXT, cwd TEXT, cost REAL)`);
			const ins = db.prepare("INSERT INTO apcc VALUES (?,?,?,?,?,?)");
			for (const { key, value } of db.prepare("SELECT key, value FROM ap.log_state WHERE store = 'cc-call'").all()) {
				const c = JSON.parse(value);
				ins.run(key, c.at, c.model ?? null, c.session ?? null, c.cwd ?? null, price(c.model, c.tokens ?? {}) ?? 0);
			}
		}
		// Tool calls, timed: telemetry.sqlite attached read-only as `t` (pi's and agy's tool spans, model requests), and Claude
		// Code's tool calls (log_state "cc-tool", claudecode.mjs: the tool_use's time and its result's) paired into scratch
		// `cctool` (id, at, ended, name, what, job, cwd, sub, error), only when the view's SQL reads them.
		if (/t\.telemetry_spans|\bcctool\b/.test(expand(v.sql))) {
			db.exec(`ATTACH 'file:${home}/telemetry.sqlite?mode=ro' AS t`);
			db.exec("CREATE TABLE cctool (id TEXT, at INTEGER, ended INTEGER, name TEXT, what TEXT, job TEXT, cwd TEXT, sub INTEGER, error INTEGER)");
			const ct = db.prepare("INSERT INTO cctool VALUES (?,?,?,?,?,?,?,?,?)");
			const q = db.prepare("SELECT u.key k, u.value uv, r.value rv FROM l.log_state u LEFT JOIN l.log_state r ON r.store = 'cc-tool' AND r.key = 'r:' || substr(u.key, 3) WHERE u.store = 'cc-tool' AND u.key LIKE 'u:%' AND json_extract(u.value, '$.at') >= ? AND json_extract(u.value, '$.at') < ?");
			for (const { k, uv, rv } of q.all(from, to)) {
				const u = JSON.parse(uv), r = rv ? JSON.parse(rv) : null;
				ct.run(k.slice(2), u.at, r?.at ?? null, u.name ?? null, u.what ?? null, u.cwd?.match(/(\d{8}-\d{6}-[.\d]+)/)?.[1] ?? null, u.cwd ?? null, u.sub ? 1 : 0, r?.error ? 1 : 0);
			}
		}
		const st = db.prepare(expand(v.sql));
		st.setAllowUnknownNamedParameters(true); // views over the list as it stands (todos) take no day
		return st.all({ from, to, thread: Number(params.thread) || null, todo: params.todo ?? null });
	} finally { db.close(); }
};

if (import.meta.url === `file://${process.argv[1]}`) {
	// The pills' job prices, from the running server (it keeps them current each minute); a view runs without them if it's down.
	// costhistory's count (the charts' numbers: entries plus what only telemetry and pi-durable's ledger hold), from the server.
	const ledger = await fetch("http://localhost:4747/api/cost/daily", { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({}));
	const jobCost = await fetch("http://localhost:4747/api/cost/items", { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).then((d) => d.jobs ?? {}).catch(() => ({}));
	const a = process.argv.slice(2), opt = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : undefined;
	if (a.includes("--api")) { // what GET /api/q/<name> serves: the number, its SQL, and with --rows the records behind it
		// Written with stdout.write and no process.exit(), which would cut a piped stdout at 64 KB.
		const day = opt("--day"), v = views[a[0]], params = Object.fromEntries(["thread", "todo", "from", "to"].filter((k) => opt(`--${k}`)).map((k) => [k, opt(`--${k}`)]));
		const rows = (r) => ({ rows: r.slice(0, 500), ...(r.length > 500 && { more: r.length - 500 }) });
		process.stdout.write(JSON.stringify(!v ? { error: `no view ${a[0]}`, views: Object.keys(views) }
			: { name: a[0], day, value: run(a[0], { day, params, jobCost, ledger }), sql: v.sql, rowsView: v.rows ?? a[0], rowsSql: views[v.rows ?? a[0]].sql, ...(a.includes("--rows") && rows(run(a[0], { day, rows: true, params, jobCost, ledger }))) }) + "\n");
	} else {
		const params = Object.fromEntries(["thread", "todo", "from", "to"].filter((k) => opt(`--${k}`)).map((k) => [k, opt(`--${k}`)]));
		const out = run(a[0], { day: opt("--day"), rows: a.includes("--rows"), params, jobCost, ledger });
		if (a.includes("--json")) console.log(JSON.stringify(out));
		else console.table(out.slice(0, 40)), out.length > 40 && console.log(`… ${out.length} rows`);
	}
}
