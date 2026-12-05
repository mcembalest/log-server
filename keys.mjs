// Keys (briefs/BRIEF-keys-trial.md, then BRIEF-lossless-switch.md: every thread): promise, wait and constraint keys
// written as they happen. A compaction (compaction.mjs) keeps a verbatim tail and a fixed text, not a model's account of
// the rest; the keys are what the thread carries across it besides its todos, standing asks and verbatim history.
//
// The table `keys` in log.sqlite is append-only: every version of a key is a row, a newer version under the same name
// supersedes the older, and retiring writes a version with retired = 1. keysAt(db, cid, entryId) replays it as of an entry.
//
// The thread writes with `await tools.keys({ set: [{ name, kind, value, scope? }], retire: [name] })` (script-only, like
// standing) and reads the live keys back. The "keys" section shows the keys as of the newest pi.compaction entry (as of
// the start if none), so it changes only at a compaction and the prompt cache holds between them; a key written since
// sits in the transcript as the tool's result.
import { DatabaseSync } from "node:sqlite";
import { defineTool } from "@earendil-works/pi-durable";

export const KINDS = ["promise", "wait", "constraint"];
export const MAX_VALUE = 800;
export const SECTION_CAP = 4_000; // tokens of keys shown; older ones past it are counted, not shown
const tokens = (s) => Math.ceil(s.length / 4);

export const openKeys = (dbPath) => {
	const db = new DatabaseSync(dbPath, { timeout: 5000 });
	ensureKeys(db);
	return db;
};

export const ensureKeys = (db) =>
	db.exec(`CREATE TABLE IF NOT EXISTS keys (
		id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
		value TEXT NOT NULL, scope TEXT, at INTEGER NOT NULL, entry_id INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0);
	CREATE INDEX IF NOT EXISTS keys_by_thread ON keys (conversation_id, name, id);`);

// The live keys (newest version of each name, not retired) as of entry `entryId` (inclusive), oldest write first.
export const keysAt = (db, cid, entryId = Number.MAX_SAFE_INTEGER) =>
	db
		.prepare(
			`SELECT k.name, k.kind, k.value, k.scope, k.at, k.entry_id, k.id AS version FROM keys k
			 WHERE k.conversation_id = ? AND k.entry_id <= ? AND k.retired = 0
			   AND k.id = (SELECT max(j.id) FROM keys j WHERE j.conversation_id = k.conversation_id AND j.name = k.name AND j.entry_id <= ?)
			 ORDER BY k.id`,
		)
		.all(cid, entryId, entryId)
		.map(({ scope, ...r }) => ({ ...r, ...(scope && { scope }) }));

const newestEntry = (db, cid) => db.prepare("SELECT coalesce(max(id), 0) AS n FROM entries WHERE conversation_id = ?").get(cid).n;

// Write sets and retires for cid, all or none. Throws on a bad kind, a value over MAX_VALUE, or a name a live key of
// another kind uses. Returns the thread's live keys.
export const writeKeys = (db, cid, { set = [], retire = [] } = {}, now = Date.now()) => {
	const before = new Map(keysAt(db, cid).map((k) => [k.name, k]));
	const live = new Map(before);
	const retiring = [...new Set(retire)];
	for (const name of retiring) {
		if (!before.has(name)) throw new Error(`keys: no live key named ${JSON.stringify(name)} to retire`);
		live.delete(name);
	}
	for (const s of set) {
		if (!s || typeof s.name !== "string" || !s.name.trim()) throw new Error("keys: each key needs a name");
		if (!KINDS.includes(s.kind)) throw new Error(`keys: kind must be ${KINDS.join(", ")}, not ${JSON.stringify(String(s.kind))}`);
		if (typeof s.value !== "string" || !s.value) throw new Error(`keys: ${s.name} needs a value`);
		if (s.value.length > MAX_VALUE) throw new Error(`keys: ${s.name}'s value is ${s.value.length} characters; the limit is ${MAX_VALUE}. Say it shorter`);
		const old = live.get(s.name);
		if (old && old.kind !== s.kind) throw new Error(`keys: ${s.name} is a live ${old.kind} key; retire it before using the name for a ${s.kind}`);
		live.set(s.name, { ...s });
	}
	const entry = newestEntry(db, cid);
	const add = db.prepare("INSERT INTO keys (conversation_id, name, kind, value, scope, at, entry_id, retired) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
	db.exec("BEGIN");
	try {
		for (const name of retiring) {
			const k = before.get(name);
			add.run(cid, name, k.kind, k.value, k.scope ?? null, now, entry, 1);
		}
		for (const s of set) add.run(cid, s.name, s.kind, s.value, s.scope ?? null, now, entry, 0);
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
	return keysAt(db, cid);
};

const lineOf = (k) => `- [${k.kind}${k.scope ? ` · ${k.scope}` : ""}] ${k.name}: ${k.value}`;

const INSTRUCTION =
	"When you promise something, start waiting on something, or learn a rule, path or id the work will need again, record it at once with tools.keys. " +
	"Record a constraint key the moment you find a non-obvious binary or file path, CLI flag or argument order, container or worktree quirk, or list of file:line refs to sweep; keep one wait key per active job or front, not one mega-key. " +
	"Retire a key only after its commit lands or the work is verified done (or proven wrong).\n" +
	"These keys, your todos and your standing asks are what stays in view when your context is compacted; the rest stays verbatim in log.sqlite (tools.history).";

// The "keys" section for cid, in every thread: the live keys as of the newest pi.compaction entry (or of the start),
// newest first up to the cap.
export const keysSection = (db, cid) => {
	const c = db.prepare(`SELECT max(id) AS id FROM entries WHERE conversation_id = ? AND head IS NOT NULL AND json_extract(record,'$.kind') = 'pi.compaction'`).get(cid)?.id;
	const keys = c ? keysAt(db, cid, c - 1) : [];
	const lines = [];
	let used = 0;
	for (let i = keys.length - 1; i >= 0; i--) {
		const s = lineOf(keys[i]);
		if (used + tokens(s) > SECTION_CAP) break;
		lines.unshift(s);
		used += tokens(s);
	}
	const hidden = keys.length - lines.length;
	const parts = [INSTRUCTION, lines.length ? lines.join("\n") : "(no keys yet)"];
	if (hidden) parts.push(`(${hidden} older key${hidden === 1 ? " is" : "s are"} hidden past this section's budget; retire the keys that are done or wrong so they all show.)`);
	return parts.join("\n\n");
};

// Script-only (callers: ["tools"]), like standing, in every thread.
export const keysTool = ({ db }) =>
	defineTool({
		name: "keys",
		callers: ["tools"],
		description:
			"This thread's keys, kept across compactions (shown to you as the keys section). `set`: [{ name, kind, value, scope? }], " +
			"kind promise (to whom, what will be delivered), wait (what it waits on, when to check next) or constraint (a lesson, rule, path or id the work keeps using; " +
			"scope names the todo, tool or thread); a value is at most " + MAX_VALUE + " characters; a newer set under a name supersedes it. " +
				"Record a constraint at once for any non-obvious path, CLI flag/argument order, container/worktree quirk or file:line list; use one wait key per active job. " +
				"`retire`: [name], only after the commit lands or the work is verified done (or proven wrong); retire runs before set, so retire + set of one name replaces it. Returns the live keys.",
		parameters: {
			type: "object",
			properties: {
				set: {
					type: "array",
					items: {
						type: "object",
						properties: {
							name: { type: "string" },
							kind: { type: "string", enum: KINDS },
							value: { type: "string", description: `At most ${MAX_VALUE} characters` },
							scope: { type: "string" },
						},
						required: ["name", "kind", "value"],
						additionalProperties: false,
					},
				},
				retire: { type: "array", items: { type: "string" } },
			},
			additionalProperties: false,
		},
		execute: async (args, api) => {
			const cid = api.conversationId;
			const live = writeKeys(db, Number(cid), args);
			return { output: [{ type: "text", text: live.length ? live.map(lineOf).join("\n") : "(no live keys)" }] };
		},
	});
