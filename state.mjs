// One system of record (briefs/BRIEF-one-record.md): the state log keeps outside its conversations, in log.sqlite's
// table `log_state`, not in side files under ~/.log. Like `keys` (keys.mjs) and `listeners` (listeners.mjs) it is a
// plain table beside pi-durable's own, not a pi-durable document: these stores belong to the server, not to one
// conversation, several are read and written synchronously before the Session opens (heal.mjs) or from other processes
// (workers/gws-guard, usage/*.mjs), and none needs a commit with entries.
//
//   log_state(store, key, value, at)   value is JSON; at is ms when written
//
// Three shapes:
//   a document  one row, key "": getDoc(store) / setDoc(store, value) replace it whole (heal, night, shares, …)
//   records     one row per key: get(store, key) / set(store, key, value) (standing: one per thread)
//   a log       one row per line, key a 12-digit sequence: append(store, value) / lines(store) (use, usage, feedback, …)
//
// The files these stores lived in are imported once by scripts/one-record.mjs and renamed <name>.migrated.
import { DatabaseSync } from "node:sqlite";
import { logHome } from "./places.mjs";

const dbs = new Map();
export const stateDb = (home = logHome()) => {
	let db = dbs.get(home);
	if (!db) {
		db = new DatabaseSync(`${home}/log.sqlite`, { timeout: 5000 });
		db.exec(`CREATE TABLE IF NOT EXISTS log_state (
			store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (store, key))`);
		dbs.set(home, db);
	}
	return db;
};

// A record by key ("" is a store's one document).
export const get = (store, key, fallback, home) => {
	const r = stateDb(home).prepare("SELECT value FROM log_state WHERE store = ? AND key = ?").get(store, key);
	return r ? JSON.parse(r.value) : fallback;
};
export const set = (store, key, value, home, at = Date.now()) =>
	void stateDb(home).prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(store, key, JSON.stringify(value), at);
const tx = (db, fn) => {
	db.exec("BEGIN IMMEDIATE");
	try {
		fn();
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
};
export const getDoc = (store, fallback, home) => get(store, "", fallback, home);
export const setDoc = (store, value, home, at) => set(store, "", value, home, at);
const APPEND = `INSERT INTO log_state (store, key, value, at)
	SELECT ?1, printf('%012d', coalesce(CAST(max(key) AS INTEGER), 0) + 1), ?2, ?3 FROM log_state WHERE store = ?1`;
export const append = (store, value, home, at = Date.now()) =>
	void stateDb(home).prepare(APPEND).run(store, JSON.stringify(value), at);
// Several lines in one transaction.
export const appendAll = (store, values, home, at = Date.now()) => {
	const db = stateDb(home);
	const st = db.prepare(APPEND);
	tx(db, () => {
		for (const v of values) st.run(store, JSON.stringify(v), at);
	});
};
// Many records, [store, key, value] each, in one transaction.
export const setMany = (rows, home, at = Date.now()) => {
	const db = stateDb(home);
	const st = db.prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)");
	tx(db, () => {
		for (const [store, key, value] of rows) st.run(store, key, JSON.stringify(value), at);
	});
};
// Every record of a store, [key, value] each, by key.
export const entries = (store, home) =>
	stateDb(home)
		.prepare("SELECT key, value FROM log_state WHERE store = ? ORDER BY key")
		.all(store)
		.map((r) => [r.key, JSON.parse(r.value)]);
export const del = (store, key, home) => void stateDb(home).prepare("DELETE FROM log_state WHERE store = ? AND key = ?").run(store, key);
// A store's records as one object, key -> value: the engine's stores (address or block -> entry; workers/engine.lua).
export const byKey = (store, home) => Object.fromEntries(entries(store, home));
// Records older than `ms` (by when written) leave the store.
export const dropOlder = (store, ms, home) => void stateDb(home).prepare("DELETE FROM log_state WHERE store = ? AND at < ?").run(store, ms);
export const clear = (store, home) => void stateDb(home).prepare("DELETE FROM log_state WHERE store = ?").run(store);

// A log's newest sequence number (its line count), 0 when empty.
export const lastKey = (store, home) =>
	Number(stateDb(home).prepare("SELECT max(key) AS k FROM log_state WHERE store = ?").get(store)?.k ?? 0);
// A log's lines, oldest first; `after`: only those written after that ms.
export const lines = (store, home, { after = -1 } = {}) =>
	stateDb(home)
		.prepare("SELECT value FROM log_state WHERE store = ? AND at > ? ORDER BY key")
		.all(store, after)
		.map((r) => JSON.parse(r.value));

// `node state.mjs get <store>` prints a document (a log: its lines); `node state.mjs set <store> '<json>'` replaces one,
// for the stores people set by hand (night, pdf). LOG_HOME picks the home.
if (import.meta.url === `file://${process.argv[1]}`) {
	const [cmd, store, json] = process.argv.slice(2);
	if (cmd === "set" && store && json) setDoc(store, JSON.parse(json));
	else if (cmd === "get" && store) {
		const doc = getDoc(store, undefined);
		console.log(JSON.stringify(doc !== undefined ? doc : lines(store), null, 1));
	} else console.log("usage: node state.mjs get <store> | set <store> '<json>'"), (process.exitCode = 2);
}
