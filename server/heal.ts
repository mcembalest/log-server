// Log must never sit half-dead. Four parts, used by log.ts:
//
// - One writer. pi-durable's SqliteStorage reads durable_metadata.next_id once at open and mints IDs from memory after
//   that, so a second process writing the same log.sqlite hands out IDs the first one also hands out: the first commit
//   that reuses one is refused ("ID N already belongs to entry"), which fails that process's Session for good; and a
//   document both write gets one's base and the other's delta (`PathError: unresolvable path: ["tools",0]`), as when a
//   test copy of log boots with the live LOG_HOME.
//   takeWriterLock() holds an exclusive SQLite lock on log.sqlite.writer for the life of the process: the kernel
//   drops it when the process ends however it ends (kill -9 included), and a second process refuses to start.
// - Self-heal. A failed Session never recovers (pi-durable: "close and reopen it"), so log does not keep serving it:
//   it records why and exits, and launchd (KeepAlive) or `rexcel serve` starts it again on a fresh Session.
// - A crash-loop brake. Each run is a row in log_state "heal" (state.ts); after 3 fast unplanned exits in a row the next start
//   first checks every live document replays (docsCheck), sets aside the bad tail of a pi.live one (copied to
//   $LOG_HOME/repair first) and records what it found.
// - What to tell the user (notice()) and GET /api/health (health()).
//
// One bad delta in a thread's pi.live document (a debug copy on old code can write one) must not kill log for hours,
// failing every Session at its first warm tick, restart after restart:
// - Quarantine (quarantineDocs()). A document that won't replay no longer fails the Session. A pi.live one is served
//   without the deltas that don't apply (it is run state, rebuilt as tasks go on); any other fails that one read only,
//   as pi-durable's StorageRequestError does. Logged, kept in $LOG_HOME/quarantine.json, told once.
// - The brake also stops a loop whose cause is the same every time, however long each run lived (a run can
//   outlive FAST_MS); and a braked run that hits the same cause again holds (holding()) instead of exiting, so log
//   restarts every HOLD_MS, not every minute, and says so once.
// - notice() marks the runs it told about. It kept `noticed` at its own run's start, and the exit it should have told
//   about started before that: in a loop it would never say anything.
// - The second-writer watch (watchWriters()): a process on code from before the writer lock can still open the file;
//   the live log sees durable_metadata.next_id pass its own and restarts on a fresh Session, saying so.
//
// CLI: bun heal.ts check [HOME] [--repair]   replays every live document; --repair takes the writer lock first, so
//      it refuses while log runs.        bun heal.ts runs [HOME]   the run ledger.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apply } from "@earendil-works/chord/delta";
import { StorageRequestError } from "@earendil-works/pi-durable";
import { conf } from "./config.ts";
import { getDoc, setDoc } from "./state.ts";

// FAST_MS (system.healFastSec): a run shorter than this that ended unplanned is a fast exit.
const fastMs = (home?: string): number => conf("system.healFastSec", home) * 1000;
// LOOP_MS (system.healLoopMin): a run that ended unplanned before this may be a loop's: notice waits past its length.
const loopMs = (home: string): number => conf("system.healLoopMin", home) * 60_000;
const BRAKE_AT = 3; // fast exits (or same-cause exits) in a row before a start checks the documents
const SAME_MS = 30 * 60_000; // same-cause exits count toward the brake when each run lived less than this
// HOLD_MS (system.healHoldMin): a braked run that fails the same way again waits this long to exit.
const holdMs = (home: string): number => conf("system.healHoldMin", home) * 60_000;
// Exits log meant: launchd's stop, Ctrl-C, the view's Restart. Anything else (a heal, a crash, an exit code nobody
// recorded) is unplanned.
const PLANNED = new Set(["SIGTERM", "SIGINT", "restart"]);

// ---- One writer ----

type WriterOwner = { pid?: number; port?: number; at?: number; by?: string; [k: string]: unknown };
type HealRepaired = { id: number; kind: string; seq?: number; dropped: number; error?: string };
type HealBrake = { repaired?: HealRepaired[]; [k: string]: unknown };
type HealHolding = { at: number; cause: string; untilMs: number };
type HealRun = {
	pid: number;
	start: number;
	end?: number;
	reason?: string;
	error?: string;
	told?: boolean;
	loopCause?: string;
	brake?: HealBrake;
	holding?: HealHolding;
	[k: string]: unknown;
};
type HealState = { runs: HealRun[]; noticed?: number; toldFlags?: boolean; heldCause?: string };
type QuarantineDoc = { id: number; kind: string; skipped: number[]; error: string; served: boolean; at: number; told?: number };
type QuarantineState = { docs: Record<string, QuarantineDoc> };
type RevisionRow = { seq: number; kind?: string; version: number; content: string };
type ReplayResult =
	| { boundary: number; skipped: number[]; value?: undefined; error?: undefined }
	| { boundary?: undefined; value: unknown; skipped: number[]; error?: string };
type ErrorLike = { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; quarantined?: number };
type QuarantinedStorageError = StorageRequestError & { quarantined?: number };

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String((e as ErrorLike | null)?.message ?? e));
const errName = (e: unknown): string => (e instanceof Error ? e.name : String((e as ErrorLike | null)?.name ?? "Error"));

let held: DatabaseSync | undefined; // the lock's connection; kept referenced for the life of the process
export function takeWriterLock(dbPath: string, info: Record<string, unknown> = {}): { ok: true } | { ok: false; owner?: WriterOwner; error: string } {
	const lockPath = `${dbPath}.writer`, ownerPath = `${dbPath}.writer.json`;
	const db = new DatabaseSync(lockPath, { timeout: 0 });
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (e: unknown) {
		db.close();
		let owner: WriterOwner | undefined;
		try {
			owner = JSON.parse(readFileSync(ownerPath, "utf8")) as WriterOwner;
		} catch {}
		return { ok: false, owner, error: errMessage(e) };
	}
	held = db;
	try {
		writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, at: Date.now(), ...info }) + "\n");
	} catch {}
	return { ok: true };
}

// ---- The run ledger ----

// log_state "heal" (state.ts).
const readState = (home: string): HealState => {
	try {
		return { runs: [], ...(getDoc("heal", {}, home) as Partial<HealState>) };
	} catch {
		return { runs: [] };
	}
};
const writeState = (home: string, s: HealState): void => {
	try {
		s.runs = s.runs.slice(-conf("system.healKeepRuns", home));
		setDoc("heal", s, home);
	} catch (e: unknown) {
		console.log("heal: can't write the run ledger", errMessage(e));
	}
};
const unplanned = (r: HealRun): boolean => r.end === undefined || !PLANNED.has(r.reason ?? "");
const fast = (r: HealRun, ms: number): boolean => r.end !== undefined && r.end - r.start < ms;
const dayOf = (t: number): string => new Date(t).toDateString();

// Fast unplanned exits in a row, newest first, among finished runs.
export const fastExits = (runs: HealRun[], ms = fastMs()): number => {
	let n = 0;
	for (const r of [...runs].reverse()) {
		if (!(unplanned(r) && fast(r, ms))) break;
		n++;
	}
	return n;
};
// What a failure is, without what changes from one run to the next (IDs, sequence numbers, pids, line numbers): the
// first line of the error. "session failed: PathError: unresolvable path: [\"tools\",0]" is one cause every time.
export const causeOf = (error: unknown): string | undefined => (error ? String(error).split("\n")[0].replace(/\d+/g, "#").slice(0, 200) : undefined);
// Unplanned exits in a row, newest first, that failed the same way, each run shorter than SAME_MS: { n, cause }.
export const sameCause = (runs: HealRun[]): { n: number; cause?: string } => {
	let n = 0;
	let cause: string | undefined;
	for (const r of [...runs].reverse()) {
		const c = causeOf(r.error);
		if (r.end === undefined || !unplanned(r) || !c || r.end - r.start >= SAME_MS || (cause !== undefined && c !== cause)) break;
		cause = c;
		n++;
	}
	return { n, cause };
};

// A new run: the runs before it (a run with no end crashed without the exit hook, e.g. kill -9: unplanned, not fast).
// settleMs: how long this run should hold before notice() speaks; past the last unplanned run's length, so a loop of
// runs that each live a minute isn't a push a minute.
export function startRun(home: string, now = Date.now(), settle = 15_000) {
	const s = readState(home);
	const fastN = fastExits(s.runs, fastMs(home));
	const same = sameCause(s.runs);
	const brake = fastN >= BRAKE_AT || same.n >= BRAKE_AT;
	const run: HealRun = { pid: process.pid, start: now };
	if (brake && same.n >= BRAKE_AT) run.loopCause = same.cause;
	const last = s.runs.at(-1);
	const lived = last?.end !== undefined && unplanned(last) ? last.end - last.start : 0;
	s.runs.push(run);
	writeState(home, s);
	return {
		fastExits: fastN,
		sameCause: same,
		brake,
		prior: s.runs.at(-2),
		// Past the last run's length only when that run was short enough to be a loop's (under LOOP_MS); after a long
		// healthy run, one exit is told after `settle` as (it waited up to 10 min there).
		settleMs: brake || lived >= loopMs(home) ? settle : Math.max(settle, lived + settle),
	};
}

// Whether this run, braked for a loop with this cause, should hold instead of exiting on it: it would only come back
// to the same failure. Records it on the run; first: true the first time this cause is held (tell the user then only).
export function holding(home: string, error: unknown): { first: boolean; holdMs: number; cause: string } | undefined {
	const s = readState(home);
	const me = s.runs.findLast((r) => r.pid === process.pid && r.end === undefined);
	const cause = causeOf(error);
	if (!me?.loopCause || !cause || me.loopCause !== cause) return undefined;
	const first = s.heldCause !== cause;
	const ms = holdMs(home);
	me.holding = { at: Date.now(), cause, untilMs: ms };
	s.heldCause = cause;
	writeState(home, s);
	return { first, holdMs: ms, cause };
}

// Record this run's end once (the first reason wins: a heal's, then the exit hook's). Synchronous, for process "exit".
let ended = false;
export function endRun(home: string, reason: string, error?: unknown): void {
	if (ended) return;
	ended = true;
	const s = readState(home);
	const run = s.runs.findLast((r) => r.pid === process.pid && r.end === undefined);
	if (!run) return;
	run.end = Date.now();
	run.reason = reason;
	if (error) run.error = String(error).slice(0, 500);
	writeState(home, s);
}

// Note on this run (the brake's findings, when it became ready).
export function markRun(home: string, fields: Record<string, unknown>): void {
	const s = readState(home);
	const run = s.runs.findLast((r) => r.pid === process.pid && r.end === undefined);
	if (!run) return;
	Object.assign(run, fields);
	writeState(home, s);
}

// What to tell the user now that this run is up: the unplanned exits since the last notice, as one line, or undefined.
// Marks them told. "back in Ns": from the last of those exits to this run's ready.
// Each exit is told once (r.told), whenever the run after it held. Evening it kept `noticed` = its own
// start and told only runs that started after that, which excluded the exit it was there to tell about.
export function notice(home: string, readyAt: number): string | undefined {
	const s = readState(home);
	const me = s.runs.findLast((r) => r.pid === process.pid);
	if (!s.toldFlags) {
		// The ledger from before told flags: what started before the old `noticed` counts as told.
		for (const r of s.runs) if (r.start < (s.noticed ?? 0)) r.told = true;
		s.toldFlags = true;
	}
	const missed = s.runs.filter((r) => r !== me && r.end !== undefined && !r.told && unplanned(r));
	for (const r of s.runs) if (r !== me && r.end !== undefined) r.told = true;
	if (me && !me.holding) delete s.heldCause; // this run held up: a later loop of the same cause is news again
	writeState(home, s);
	if (!missed.length) return undefined;
	const last = missed.at(-1)!;
	const back = Math.max(0, Math.round((readyAt - (last.end ?? last.start)) / 1000));
	const storage = missed.some((r) => r.reason === "heal");
	const why = storage ? "a storage error" : "a crash";
	const err = last.error ? ` (${last.error.split("\n")[0].slice(0, 160)})` : "";
	const fixed = me?.brake?.repaired?.length ? `; the startup check set aside ${me.brake.repaired.map((r) => `doc ${r.id}'s last ${r.dropped} change${r.dropped === 1 ? "" : "s"}`).join(", ")}` : "";
	return missed.length === 1
		? `Log restarted after ${why}, back in ${back}s${err}${fixed}.`
		: `Log restarted ${missed.length} times after ${storage ? "storage errors" : "crashes"} (a crash loop), back in ${back}s${err}${fixed}.`;
}

// GET /api/health's body. failure: the Session's failure now, if any.
export function health(home: string, { startedAt, failure, pid = process.pid }: { startedAt: number; failure?: { error?: unknown } | null; pid?: number }) {
	const s = readState(home);
	const today = dayOf(Date.now());
	const starts = s.runs.filter((r) => dayOf(r.start) === today).length;
	const lastBad = s.runs.findLast((r) => r.end !== undefined && unplanned(r));
	const me = s.runs.findLast((r) => r.pid === pid);
	const cause = failure?.error;
	return {
		ok: !failure,
		session: failure ? "failed" : "ok",
		lastError: failure
			? { at: Date.now(), reason: "session failed", message: String((cause as ErrorLike | undefined)?.message ?? cause).slice(0, 500) }
			: lastBad
				? { at: lastBad.end, reason: lastBad.reason ?? "crashed", message: lastBad.error ?? null }
				: null,
		uptime: Math.round((Date.now() - startedAt) / 1000),
		startedAt,
		restartsToday: Math.max(0, starts - 1),
		pid,
		...(me?.brake && { brake: me.brake }),
		...(me?.holding && { holding: me.holding }),
	};
}

// ---- Quarantine ----

// Replays a document: base, then each delta. A delta that doesn't apply (or a later one that needs it) is skipped and
// its seq returned; apply() changes the value in place, so after a failure it starts over without that delta.
// boundary: a revision that isn't a delta of the base's version (no replay past it).
export function replay(base: RevisionRow, rows: RevisionRow[]): ReplayResult {
	const skipped = new Set<number>();
	let firstError: string | undefined;
	for (;;) {
		let value: unknown = JSON.parse(base.content);
		let failed: number | undefined;
		let error: string | undefined;
		for (const r of rows) {
			if (r.kind !== "delta" || r.version !== base.version) return { boundary: r.seq, skipped: [...skipped] };
			if (skipped.has(r.seq)) continue;
			try {
				value = apply(value, JSON.parse(r.content));
			} catch (e: unknown) {
				failed = r.seq;
				error = `${errName(e)}: ${errMessage(e)}`;
				break;
			}
		}
		if (failed === undefined) return { value, skipped: [...skipped], error: firstError };
		skipped.add(failed);
		firstError ??= error;
	}
}

const qPath = (home: string): string => join(home, "quarantine.json");
const readQ = (home: string): QuarantineState => {
	try {
		return JSON.parse(readFileSync(qPath(home), "utf8")) as QuarantineState;
	} catch {
		return { docs: {} };
	}
};
const writeQ = (home: string, q: QuarantineState): void => {
	try {
		writeFileSync(`${qPath(home)}.tmp`, JSON.stringify(q, null, 1) + "\n");
		renameSync(`${qPath(home)}.tmp`, qPath(home));
	} catch (e: unknown) {
		console.log("heal: can't write quarantine.json", errMessage(e));
	}
};
// SQLite's own failures (busy, I/O, a closed database) are the storage's, and still fail the Session.
const storageFault = (e: unknown): boolean => {
	const err = e as ErrorLike | null | undefined;
	return (typeof err?.code === "string" && err.code.startsWith("ERR_SQLITE")) || /\bSQLITE_|database is (locked|closed)/i.test(String(err?.message ?? ""));
};

// Wraps pi-durable's SqliteStorage.materializeDocument (the one place a document is replayed) so that a document
// that won't replay is quarantined instead of failing the Session (pi-durable fails it on any Storage error):
// - pi.live, read at "current": served without the deltas that don't apply. Later deltas are made against that value,
//   so it replays the same way every time, until the next base makes the skipped ones moot.
// - anything else: that read fails with a StorageRequestError, which pi-durable fails only the call for.
// Each new quarantine is logged and kept in $LOG_HOME/quarantine.json; quarantineNews() hands it out once to tell the user.
type StorageExecutor = {
	get(sql: string, ...params: unknown[]): Promise<Record<string, unknown> | undefined>;
	all(sql: string, ...params: unknown[]): Promise<Record<string, unknown>[]>;
};
type StorageLike = {
	schema: { tables: { documents: string; documentRevisions: string } };
	materializeDocument: (executor: StorageExecutor, id: number, at: unknown) => Promise<unknown>;
	nextId: number;
};

export function quarantineDocs(storage: StorageLike, home: string): void {
	const t = storage.schema.tables;
	const orig = storage.materializeDocument.bind(storage);
	const note = (id: number, kind: string, skipped: number[], error: string, served: boolean): void => {
		const q = readQ(home);
		const key = `${id}:${skipped.join(",")}`;
		if (q.docs[key]) return;
		q.docs[key] = { id, kind, skipped, error, served, at: Date.now() };
		writeQ(home, q);
		console.log(`log: quarantine: document ${id} (${kind}) won't replay (${error}); ${served ? `served without delta${skipped.length === 1 ? "" : "s"} ${skipped.join(", ")}` : "its reads fail; the session stays up"}`);
	};
	storage.materializeDocument = async (executor: StorageExecutor, id: number, at: unknown) => {
		try {
			return await orig(executor, id, at);
		} catch (e: unknown) {
			if (storageFault(e) || e instanceof StorageRequestError) throw e;
			const error = `${errName(e)}: ${errMessage(e)}`.slice(0, 300);
			let kind: string | undefined;
			try {
				const row = (await executor.get(`SELECT record, kind FROM ${t.documents} WHERE id = ?`, id)) as { record: string; kind: string } | undefined;
				if (row) {
					kind = JSON.parse(row.kind) as string;
					if (kind === "pi.live" && at === "current") {
						const base = (await executor.get(`SELECT seq, kind, version, content FROM ${t.documentRevisions} WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1`, id)) as RevisionRow | undefined;
						const rows = base ? ((await executor.all(`SELECT seq, kind, version, content FROM ${t.documentRevisions} WHERE document_id = ? AND seq > ? ORDER BY seq`, id, base.seq)) as unknown as RevisionRow[]) : [];
						const r = base && replay(base, rows);
						if (r && r.boundary === undefined && r.skipped.length) {
							note(id, kind, r.skipped, r.error ?? error, true);
							return { record: JSON.parse(row.record), version: base.version, value: r.value, deltasSinceBase: rows.length };
						}
					}
				}
			} catch (e2: unknown) {
				if (storageFault(e2)) throw e2;
			}
			note(id, kind ?? "?", [], error, false);
			const q = new StorageRequestError(`document ${id} is quarantined: it won't load (${error})`) as QuarantinedStorageError;
			q.quarantined = id;
			throw q;
		}
	};
}
// Whether e is (or wraps) a quarantined document's rejection: the read that hit it fails, nothing else does.
export function quarantinedId(e: unknown): number | undefined {
	for (let x: unknown = e, i = 0; x && i < 5; x = (x as ErrorLike).cause, i++) {
		const err = x as ErrorLike;
		if (err.quarantined !== undefined) return err.quarantined;
		const m = /document (\d+) is quarantined/.exec(String(err.message ?? ""));
		if (m) return Number(m[1]);
	}
	return undefined;
}
// Quarantines not told yet, marked told: [{ id, kind, skipped, error, served }].
export function quarantineNews(home: string): QuarantineDoc[] {
	const q = readQ(home);
	const news = Object.values(q.docs).filter((d) => !d.told);
	if (!news.length) return [];
	for (const d of news) d.told = Date.now();
	writeQ(home, q);
	return news;
}

// ---- A second writer ----

// pi-durable reads durable_metadata.next_id at open and mints IDs from memory (storage.nextId); every commit writes
// max(stored, its own) back. So next_id stored above ours, twice 2 s apart (one of our commits sets the row a moment
// before it sets nextId), means another process minted IDs on this file. onIntruder(stored, ours) once.
export function watchWriters(storage: Pick<StorageLike, "nextId">, dbPath: string, onIntruder: (stored: number, ours: number) => void, everyMs = 15_000): () => void {
	const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
	const stored = (): number => Number((db.prepare("SELECT next_id FROM durable_metadata WHERE singleton = 1").get() as { next_id?: number } | undefined)?.next_id ?? 0);
	let done = false;
	const look = (): void => {
		if (done) return;
		try {
			if (stored() <= storage.nextId) return;
			setTimeout(() => {
				try {
					const n = stored();
					if (!done && n > storage.nextId) {
						done = true;
						onIntruder(n, storage.nextId);
					}
				} catch {}
			}, 2000).unref();
		} catch {}
	};
	setInterval(look, everyMs).unref();
	return look;
}

// ---- The live documents check ----

// Replays every live document (its newest base and the deltas after it) as pi-durable's storage does. repair: a pi.live
// document (a conversation's run state, rebuilt as its tasks go on) that fails loses the failing delta and every later
// one, its revisions copied to repairDir first; any other failure is only reported.
export function docsCheck(dbPath: string, { repair = false, repairDir }: { repair?: boolean; repairDir?: string } = {}) {
	const t0 = Date.now();
	const db = new DatabaseSync(dbPath, { readOnly: !repair, timeout: 10_000 });
	const bad: Array<{ id: number; kind: string; seq?: number; error?: string; skipped?: number[] }> = [];
	const repaired: HealRepaired[] = [];
	let checked = 0;
	try {
		const docs = db.prepare(`SELECT id, kind FROM documents WHERE retired_at IS NULL`).all() as Array<{ id: number; kind: string }>;
		const baseOf = db.prepare(`SELECT seq, version, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1`);
		const tailOf = db.prepare(`SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? AND seq > ? ORDER BY seq`);
		for (const d of docs) {
			checked++;
			const kind = JSON.parse(d.kind) as string;
			const base = baseOf.get(d.id) as RevisionRow | undefined;
			if (!base) {
				bad.push({ id: d.id, kind, error: "no base" });
				continue;
			}
			const r = replay(base, tailOf.all(d.id, base.seq) as unknown as RevisionRow[]);
			if (r.boundary === undefined && !r.skipped.length) continue;
			const at = r.boundary ?? r.skipped[0];
			const error = r.boundary !== undefined ? "crosses a stored version boundary without a base" : r.error;
			bad.push({ id: d.id, kind, seq: at, error, ...(r.skipped.length && { skipped: r.skipped }) });
			if (!repair || kind !== "pi.live") continue;
			const all = db.prepare(`SELECT * FROM document_revisions WHERE document_id = ? ORDER BY seq`).all(d.id);
			if (repairDir) {
				mkdirSync(repairDir, { recursive: true });
				writeFileSync(join(repairDir, `${d.id}-revisions-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify(all));
			}
			// A boundary: the tail from it on (no replay past it). Otherwise only the deltas that don't apply, as
			// quarantineDocs() serves it: the ones after were made against the value without them.
			const del = db.prepare(`DELETE FROM document_revisions WHERE document_id = ? AND seq ${r.boundary !== undefined ? ">=" : "="} ?`);
			const dropped = (r.boundary !== undefined ? [r.boundary] : r.skipped).reduce((n, seq) => n + Number(del.run(d.id, seq).changes), 0);
			repaired.push({ id: d.id, kind, seq: at, dropped, error });
		}
	} finally {
		db.close();
	}
	return { checked, bad, repaired, ms: Date.now() - t0 };
}

// ---- CLI ----

if (import.meta.url === `file://${process.argv[1]}`) {
	const { logHome } = await import("./places.ts");
	const [, , cmd, ...rest] = process.argv;
	const home = rest.find((a) => !a.startsWith("--")) ?? logHome();
	const dbPath = join(home, "log.sqlite");
	if (cmd === "check") {
		const repair = rest.includes("--repair");
		if (repair) {
			const lock = takeWriterLock(dbPath, { by: "heal.ts check --repair" });
			if (!lock.ok) {
				console.log(`heal: log.sqlite has a writer (pid ${lock.owner?.pid ?? "?"}${lock.owner?.port ? `, port ${lock.owner.port}` : ""}); stop it first`);
				process.exit(3);
			}
		}
		const r = docsCheck(dbPath, { repair, repairDir: join(home, "repair") });
		console.log(JSON.stringify(r, null, 1));
		process.exit(r.bad.length && !repair ? 1 : 0);
	} else if (cmd === "runs") {
		console.log(JSON.stringify(readState(home), null, 1));
	} else {
		console.log("usage: bun heal.ts check [HOME] [--repair] | runs [HOME]");
		process.exit(2);
	}
}
