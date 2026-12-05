// Memory as rows (briefs/BRIEF-memory-rows.md): log's long-term memory is the table `memory` in log.sqlite, append-only
// like `keys` (keys.mjs). There are no Memory files: the import (scripts/memory-rows.mjs) carried every version of every
// file from the old git repo in, and scripts/memory-rows-check.mjs proved it byte for byte before the repo was removed.
//
//   memory(id, topic, text, cites, at, by, commit, deleted)
//     topic    the old path without .md ("me/preferences"), so a pin (pins.mjs, "me/preferences.md") maps 1:1
//     text     the version's text (a BLOB only for an imported version whose bytes aren't UTF-8)
//     cites    JSON array of log.sqlite entry ids the version rests on ([] for imported history)
//     at       ms; an imported version's git author date
//     by       a thread id, "max" (his edits in the Memory window) or "import"
//     commit   the git sha an imported version came from; null otherwise
//     deleted  1: the topic was deleted at this version
// The live text of a topic is its newest version, unless that one is deleted. Every version is kept.
//
// Threads read and write it with `await tools.memory({...})` (script-only, like keys and standing): { list },
// { read: topic }, { search: text }, { write: { topic, text, cites } }, { delete: topic, cites? }, { history: topic }.
// A write needs cites (entry ids) unless by is "max".
import { DatabaseSync } from "node:sqlite";
import { defineTool } from "@earendil-works/pi-durable";
import { logHome } from "./places.mjs";

export const MAX_TEXT = 256 << 10;

export const ensureMemory = (db) =>
	db.exec(`CREATE TABLE IF NOT EXISTS memory (
		id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, text NOT NULL, cites TEXT NOT NULL DEFAULT '[]',
		at INTEGER NOT NULL, by TEXT NOT NULL, "commit" TEXT, deleted INTEGER NOT NULL DEFAULT 0);
	CREATE INDEX IF NOT EXISTS memory_by_topic ON memory (topic, id);`);

const dbs = new Map();
// The memory table of <home>/log.sqlite (LOG_HOME picks the home), opened once per home.
export const memoryDb = (home = logHome()) => {
	let db = dbs.get(home);
	if (!db) {
		db = new DatabaseSync(`${home}/log.sqlite`, { timeout: 5000 });
		ensureMemory(db);
		dbs.set(home, db);
	}
	return db;
};
export const openMemory = (dbPath) => {
	const db = new DatabaseSync(dbPath, { timeout: 5000 });
	ensureMemory(db);
	return db;
};

// A topic name: "me/x", "memory:me/x", "me/x.md" → "me/x"; null when it isn't one (empty, absolute, "..", a dot part).
export const topicOf = (raw) => {
	const t = String(raw ?? "")
		.trim()
		.replace(/^memory:/, "")
		.replace(/\.md$/, "");
	if (!t || t.length > 200 || !/^[\w.-]+(\/[\w.-]+)*$/.test(t)) return null;
	if (t.split("/").some((s) => s.startsWith("."))) return null;
	return t;
};

// A version's text as bytes, and as a string (a BLOB decoded as UTF-8, for display only).
export const bytesOf = (text) => (typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text));
export const stringOf = (text) => (typeof text === "string" ? text : Buffer.from(text).toString("utf8"));
// What to store for bytes: the string when they are UTF-8 that round-trips exactly, else the bytes (a BLOB).
export const storable = (buf) => {
	const s = buf.toString("utf8");
	return Buffer.from(s, "utf8").equals(buf) ? s : new Uint8Array(buf);
};

const row = (r) => r && { ...r, cites: JSON.parse(r.cites || "[]"), deleted: !!r.deleted };

// The newest version of topic (deleted or not), or undefined.
export const newest = (db, topic) => row(db.prepare(`SELECT id, topic, text, cites, at, by, "commit", deleted FROM memory WHERE topic = ? ORDER BY id DESC LIMIT 1`).get(topic));
// The live version of topic, or null.
export const readTopic = (db, topic) => {
	const r = newest(db, topic);
	return r && !r.deleted ? r : null;
};
// Every live topic, by name: { id, topic, text, cites, at, by, commit }.
export const liveTopics = (db) =>
	db
		.prepare(
			`SELECT m.id, m.topic, m.text, m.cites, m.at, m.by, m."commit", m.deleted FROM memory m
			 WHERE m.id = (SELECT max(n.id) FROM memory n WHERE n.topic = m.topic) AND m.deleted = 0 ORDER BY m.topic`,
		)
		.all()
		.map(row);
// Every version of topic, oldest first.
export const topicHistory = (db, topic) =>
	db.prepare(`SELECT id, topic, text, cites, at, by, "commit", deleted FROM memory WHERE topic = ? ORDER BY id`).all(topic).map(row);
// The newest rows, newest first (the Memory window's recent changes).
export const recent = (db, n = 5) =>
	db.prepare(`SELECT id, topic, at, by, deleted FROM memory ORDER BY id DESC LIMIT ?`).all(n).map((r) => ({ ...r, deleted: !!r.deleted }));
export const hasRows = (db) => !!db.prepare("SELECT 1 AS x FROM memory LIMIT 1").get();

// cites as entry ids: numbers or "e123"/"123" strings; each must be an entry of log.sqlite. Throws otherwise.
const citesOf = (db, cites) => {
	if (cites === undefined || cites === null) return [];
	if (!Array.isArray(cites)) throw new Error("memory: cites is a list of entry ids");
	const ids = cites.map((c) => {
		const n = typeof c === "number" ? c : Number(/^e?(\d+)$/.exec(String(c).trim())?.[1]);
		if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`memory: ${JSON.stringify(c)} is not an entry id`);
		return n;
	});
	const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get();
	if (has) for (const id of ids) if (!db.prepare("SELECT 1 AS x FROM entries WHERE id = ?").get(id)) throw new Error(`memory: no entry ${id} in log.sqlite`);
	return [...new Set(ids)];
};

// Append a version. by: a thread id, "max" or "import". A write with no cites is refused unless by is "max" or
// "import" (a delete may go without: its history stays). base (optional): the version id the writer read (null for a new topic); a different live version is a
// conflict ({ conflict, version }). Returns { version, topic } or { conflict: true, version }.
export const writeTopic = (db, { topic: raw, text, cites, by, base, at = Date.now(), commit = null, deleted = false }) => {
	const topic = topicOf(raw);
	if (!topic) throw new Error(`memory: ${JSON.stringify(raw)} is not a topic (like me/preferences)`);
	if (!by) throw new Error("memory: by is required");
	const ids = citesOf(db, cites);
	if (!ids.length && !deleted && by !== "max" && by !== "import") throw new Error("memory: a write needs cites, the entry ids it rests on (the user's message, usually)");
	if (!deleted) {
		if (typeof text !== "string" && !(text instanceof Uint8Array)) throw new Error("memory: text is a string");
		if (typeof text === "string" && text.length > MAX_TEXT) throw new Error(`memory: ${topic} is ${text.length} characters; the limit is ${MAX_TEXT}`);
	}
	const live = readTopic(db, topic);
	if (base !== undefined && (live?.id ?? null) !== (base ?? null)) return { conflict: true, version: live?.id ?? null };
	if (deleted && !live && by !== "import") throw new Error(`memory: no live topic ${topic} to delete`);
	const r = db
		.prepare(`INSERT INTO memory (topic, text, cites, at, by, "commit", deleted) VALUES (?, ?, ?, ?, ?, ?, ?)`)
		.run(topic, deleted ? "" : text, JSON.stringify(ids), at, String(by), commit, deleted ? 1 : 0);
	return { version: Number(r.lastInsertRowid), topic };
};
export const deleteTopic = (db, { topic, cites, by, at }) => writeTopic(db, { topic, cites, by, at, deleted: true });

// Live topics whose name or text holds q (case-insensitive): [{ topic, lines: matching lines (at most 5) }].
export const searchTopics = (db, q) => {
	const needle = String(q ?? "").toLowerCase();
	if (!needle) return [];
	const out = [];
	for (const t of liveTopics(db)) {
		const text = stringOf(t.text);
		const lines = text.split("\n").filter((l) => l.toLowerCase().includes(needle));
		if (lines.length || t.topic.toLowerCase().includes(needle)) out.push({ topic: t.topic, lines: lines.slice(0, 5).map((l) => l.slice(0, 300)) });
	}
	return out;
};

const tokens = (s) => Math.ceil(s.length / 4);
const when = (at) => new Date(at).toISOString().slice(0, 16).replace("T", " ");

// tools.memory: script-only (callers: ["tools"]), in every thread; by is the calling thread's id.
export const memoryTool = ({ db }) =>
	defineTool({
		name: "memory",
		callers: ["tools"],
		description:
			"Long-term memory: the `memory` table in log.sqlite, one row per version of a topic (like me/preferences), every version kept. " +
			"One action per call: { list } the live topics; { read: topic } its text; { search: text } live topics holding it; " +
			"{ write: { topic, text, cites } } a new version (text whole; cites: the entry ids it rests on, required); " +
			"{ delete: topic, cites? }; { history: topic } every version, newest first.",
		parameters: {
			type: "object",
			properties: {
				list: { type: "boolean" },
				read: { type: "string" },
				search: { type: "string" },
				write: {
					type: "object",
					properties: { topic: { type: "string" }, text: { type: "string" }, cites: { type: "array", items: { type: "integer" }, description: "log.sqlite entry ids" } },
					required: ["topic", "text", "cites"],
					additionalProperties: false,
				},
				delete: { type: "string" },
				cites: { type: "array", items: { type: "integer" } },
				history: { type: "string" },
			},
			additionalProperties: false,
		},
		execute: async (args, api) => ({ output: [{ type: "text", text: runMemory(db, args, String(api.conversationId)) }] }),
	});

// The tool's work, as text (exported for tests). by: the thread id.
export const runMemory = (db, args = {}, by) => {
	const need = (raw) => {
		const t = topicOf(raw);
		if (!t) throw new Error(`memory: ${JSON.stringify(raw)} is not a topic (like me/preferences)`);
		return t;
	};
	if (args.write) {
		const { topic, text, cites } = args.write;
		const r = writeTopic(db, { topic, text, cites, by });
		return `wrote ${r.topic} (version ${r.version})`;
	}
	if (args.delete !== undefined) {
		const r = deleteTopic(db, { topic: need(args.delete), cites: args.cites, by });
		return `deleted ${r.topic} (version ${r.version}; its history is kept)`;
	}
	if (args.read !== undefined) {
		const t = readTopic(db, need(args.read));
		if (!t) return `no live topic ${need(args.read)} (try { list } or { search })`;
		return `${t.topic} (version ${t.id}, ${when(t.at)} by ${t.by}${t.cites.length ? `, cites ${t.cites.map((c) => `e${c}`).join(" ")}` : ""}):\n${stringOf(t.text)}`;
	}
	if (args.history !== undefined) {
		const topic = need(args.history);
		const vs = topicHistory(db, topic).reverse();
		if (!vs.length) return `no topic ${topic}`;
		let budget = 20_000;
		return vs
			.map((v) => {
				const head = `--- version ${v.id}, ${when(v.at)} by ${v.by}${v.commit ? ` (git ${v.commit.slice(0, 8)})` : ""}${v.cites.length ? `, cites ${v.cites.map((c) => `e${c}`).join(" ")}` : ""}${v.deleted ? ": deleted" : ""}`;
				if (v.deleted) return head;
				const text = stringOf(v.text);
				if (budget < text.length) return `${head} (${text.length} characters, not shown)`;
				budget -= text.length;
				return `${head}\n${text}`;
			})
			.join("\n");
	}
	if (args.search !== undefined) {
		const hits = searchTopics(db, args.search);
		return hits.length ? hits.map((h) => `${h.topic}${h.lines.length ? `\n  ${h.lines.join("\n  ")}` : ""}`).join("\n") : `nothing holds ${JSON.stringify(args.search)}`;
	}
	if (args.list) {
		const ts = liveTopics(db);
		return ts.length ? ts.map((t) => `${t.topic}  ~${tokens(stringOf(t.text))} tokens, ${when(t.at)} by ${t.by}`).join("\n") : "(no topics)";
	}
	throw new Error("memory: one of list, read, search, write, delete, history");
};
