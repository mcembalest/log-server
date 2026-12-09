// Runs: one row per piece of work in log.sqlite (docs/threads.md, "one record type, a run"). A worker job is a run
// today; a thread's turn joins it with the rebuild. The job record file stays the writer's truth until every reader
// moves here: jobs-store writes each record through to its row (record: the whole record as JSON).
//
//   runs(id, kind, thread, todo, place, status, started, ended, cost, result, checks, record, at, parent)
//   place: "container" | "mac"; checks: JSON list of the commits it landed or named; parent: the run it continued or
//   replaced. Every attempt stays a row, failed and replaced too: the archive a self-improving loop samples from
//   (Darwin Gödel Machine, arXiv 2505.22954, main 12-07). Nothing prunes it.
import { existsSync } from "node:fs";
import { stateDb } from "./state.ts";
import { logHome } from "./places.ts";

const ready = new Set();
const db = (home) => {
	const d = stateDb(home);
	if (!ready.has(home)) {
		d.exec(`CREATE TABLE IF NOT EXISTS runs (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, thread TEXT, todo TEXT, place TEXT, status TEXT,
			started INTEGER, ended INTEGER, cost REAL, result TEXT, checks TEXT, record TEXT NOT NULL, at INTEGER NOT NULL)`);
		if (!d.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'parent'").get()) d.exec("ALTER TABLE runs ADD COLUMN parent TEXT");
		ready.add(home);
	}
	return d;
};

// parent: what the record continues, else what an earlier row's replacedBy names, kept once known.
const UPSERT = `INSERT INTO runs (id, kind, thread, todo, place, status, started, ended, cost, result, checks, record, at, parent)
	VALUES (?1, 'job', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
	ON CONFLICT(id) DO UPDATE SET thread = ?2, todo = ?3, place = ?4, status = ?5, started = ?6, ended = ?7, cost = ?8,
		result = ?9, checks = ?10, record = ?11, at = ?12, parent = coalesce(?13, parent)`;
const CHILD = "UPDATE runs SET parent = coalesce(parent, ?1) WHERE id = ?2";
const row = (j) => [
	String(j.id),
	j.from == null ? null : String(j.from),
	j.todo ?? null,
	j.contained ? "container" : "mac",
	j.outcome ?? null,
	j.set ?? j.start ?? null,
	j.closed ?? null,
	typeof j.usage?.cost === "number" ? j.usage.cost : null,
	j.result ?? null,
	JSON.stringify([...new Set([j.landed?.commit, ...(j.commits ?? [])].filter(Boolean))]),
	JSON.stringify(j),
	Date.now(),
	j.continues ?? null,
];
const link = (d, j) => j.replacedBy?.job && d.prepare(CHILD).run(String(j.id), String(j.replacedBy.job));

// A job record's run row. Quiet where log.sqlite isn't (inside a container).
export const putJobRun = (job, home = logHome()) => {
	if (!existsSync(`${home}/log.sqlite`)) return false;
	const d = db(home);
	d.prepare(UPSERT).run(...row(job));
	link(d, job);
	return true;
};
export const putJobRuns = (jobs, home = logHome()) => {
	const d = db(home);
	const st = d.prepare(UPSERT);
	d.exec("BEGIN IMMEDIATE");
	try {
		for (const j of jobs) st.run(...row(j));
		for (const j of jobs) link(d, j);
		d.exec("COMMIT");
	} catch (e) {
		d.exec("ROLLBACK");
		throw e;
	}
	return jobs.length;
};
