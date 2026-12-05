// Standing asks: a per-thread ledger of the user's standing
// instructions for the thread's work, in their own words, that no compaction touches. Model-written summaries of summaries
// (log's compaction) eroded old constraints: the AAF thread compacted 17 times in two days and twice lost his diagram goals.
//
// The ledger is rows of log.sqlite's table `standing`, append-only like `keys`
// (keys.mjs): one row per version of a ledger line. There are no ledger files: scripts/standing-rows.mjs imported every
// line of the old views (~/.log's standing folder, *.migrated snapshots too) and scripts/standing-rows-check.mjs proved
// them before the folder was removed.
//
//   standing(id, cid, key, at, how, topic, quote, replaces, state, by, ts, history)
//     cid       the thread (conversation id)
//     key       the id of the user's entry that set it (a second ask from the same message is 12345.2)
//     at        that message's local date ("2030-01-02"), as the ledger line shows it
//     how       one of HOWS: said (the user said it outright), confirmed (the user confirmed it when asked), relayed (confirmed
//               by the thread it came from)
//     topic     a few words added here (not his), or null
//     quote     his words, checked against the message: they must occur in it (whitespace collapsed to single spaces,
//               curly quotes matched to straight ones), or they are not recorded
//     replaces  JSON array of the keys this ask replaced when it was recorded
//     state     live, or replaced (by: the key that replaced it, or "dropped" when the user dropped it)
//     ts        ms when the row was written (an imported row: its file's mtime)
//     history   1: a line of an old snapshot (a *.migrated file), kept as it was and never part of the ledger; its
//               other lines (headers, notes) are rows of state "text" with the line in quote
// A key's newest row (history 0) is its state: the standing asks are the keys whose newest row is live, the replaced
// ones those whose newest row is replaced, each in the order of that row. Replacing an ask appends its replaced row.
//
// The ledger holds only the user's own words. Nothing is guessed at compaction: inferred lines go mostly unconfirmed.
//
// Ask, don't guess: when it is unclear whether something the user says is standing or one-off, the
// thread asks them at once with a one-tap Qcard ("Keep this for every version" / "Just this once"), or asks the thread a
// relayed instruction came from, and records the answer.
//
// The thread records one itself when the user states it or confirms it: `await tools.standing({ quote, how, topic?,
// replaces? })` in codemode (a script-only tool, like history: no tool definition in any request), checked against their
// recent messages in that thread (a relayed one against the third-person messages); `{ list: true }` reads it whole.
//
// Shown to the thread's model on every request as the "standing" section (standingSection), stated to outrank the
// older context, after the pinned sections. It is always present, also empty, so it never appears later as a new section (a
// new section goes last, behind a thread's instructions, and re-sends every section). pi-durable re-sends only a
// section that changed, so a change re-sends this section alone.
//
//   node standing.mjs --show CID           print a ledger section as the model sees it
//   node standing.mjs --ledger CID         print a thread's whole ledger, standing and replaced
import { defineTool } from "@earendil-works/pi-durable";
import { logHome } from "../server/places.mjs";
import { stateDb } from "../server/state.mjs";

const USER = "log.user";
export const SECTION_CAP = 6_000; // tokens of standing lines shown; older ones past it are named, not shown
const tokens = (s) => Math.ceil(s.length / 4);

// ---- The ledger ----

// How a line got there: only the user's own words are standing.
export const HOWS = ["said", "confirmed", "relayed"];
export const emptyLedger = () => ({ asks: [], replaced: [] });

export const ensureStanding = (db) =>
	db.exec(`CREATE TABLE IF NOT EXISTS standing (
		id INTEGER PRIMARY KEY AUTOINCREMENT, cid INTEGER NOT NULL, key TEXT, at TEXT, how TEXT, topic TEXT,
		quote TEXT NOT NULL, replaces TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, by TEXT, ts INTEGER NOT NULL,
		history INTEGER NOT NULL DEFAULT 0);
	CREATE INDEX IF NOT EXISTS standing_by_thread ON standing (cid, history, key, id);`);

const ready = new Set();
// The standing table of <home>/log.sqlite (LOG_HOME picks the home).
export const standingDb = (home = logHome()) => {
	const db = stateDb(home);
	if (!ready.has(home)) {
		ensureStanding(db);
		ready.add(home);
	}
	return db;
};

const lineOf = (a) =>
	`- [${a.key} · ${a.date} · ${a.how ?? "said"}${a.topic ? ` · ${a.topic}` : ""}] "${a.quote}"${a.by === "dropped" ? " → dropped by the user" : a.by ? ` → replaced by ${a.by}` : ""}`;

const askOf = (r) => ({ key: r.key, date: r.at, how: r.how, ...(r.topic && { topic: r.topic }), quote: r.quote, ...(r.state === "replaced" && r.by && { by: r.by }) });

// Thread cid's ledger from its rows: { asks, replaced }, each as { key, date, how, topic?, quote, by? }.
export const readLedger = (home, cid) => {
	const l = emptyLedger();
	const rows = standingDb(home)
		.prepare(
			`SELECT s.key, s.at, s.how, s.topic, s.quote, s.state, s.by FROM standing s
			 WHERE s.cid = ? AND s.history = 0
			   AND s.id = (SELECT max(t.id) FROM standing t WHERE t.cid = s.cid AND t.history = 0 AND t.key = s.key)
			 ORDER BY s.id`,
		)
		.all(Number(cid));
	for (const r of rows) (r.state === "replaced" ? l.replaced : l.asks).push(askOf(r));
	return l;
};

// The ledger as people read it (what the files were): node standing.mjs --ledger CID.
export const renderLedger = (cid, l) =>
	[
		`# Standing asks · conversation ${cid}`,
		"",
		"The user's standing instructions for this thread's work, quoted exactly from their messages (whitespace collapsed): " +
			"[message id · date · how it got here (said: the user said it outright; confirmed: the user confirmed it when asked; relayed: " +
			"from another thread, confirmed there) · topic (added)]. Rows of log.sqlite's standing table, kept by " +
			"~/Code/log/standing.mjs.",
		"",
		"## Standing",
		...l.asks.map(lineOf),
		"",
		"## Replaced",
		...l.replaced.map(lineOf),
		"",
	].join("\n");

// Appends the rows that take `before` to `after` (applyAsks changes a ledger in place): a live row for each new ask, a
// replaced row for each ask newly replaced.
const writeChanges = (db, cid, before, after, now) => {
	const had = new Set(before.asks.map((a) => a.key));
	const wasReplaced = new Set(before.replaced.map((a) => a.key));
	const newlyReplaced = after.replaced.filter((a) => !wasReplaced.has(a.key));
	const add = db.prepare("INSERT INTO standing (cid, key, at, how, topic, quote, replaces, state, by, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	const prior = db.prepare("SELECT replaces FROM standing WHERE cid = ? AND history = 0 AND key = ? ORDER BY id DESC LIMIT 1");
	for (const a of newlyReplaced) add.run(cid, a.key, a.date, a.how ?? "said", a.topic ?? null, a.quote, prior.get(cid, a.key)?.replaces ?? "[]", "replaced", a.by, now);
	for (const a of after.asks.filter((x) => !had.has(x.key)))
		add.run(cid, a.key, a.date, a.how ?? "said", a.topic ?? null, a.quote, JSON.stringify(newlyReplaced.filter((r) => r.by === a.key).map((r) => r.key)), "live", null, now);
};

// One change at a time per ledger: read, apply fn (synchronous, on the ledger in place), append the rows, in one
// transaction. Returns what fn returns.
export const change = (home, cid, fn, now = Date.now()) => {
	const db = standingDb(home);
	db.exec("BEGIN IMMEDIATE");
	try {
		const before = readLedger(home, cid);
		const l = { asks: before.asks.map((a) => ({ ...a })), replaced: before.replaced.map((a) => ({ ...a })) };
		const r = fn(l);
		writeChanges(db, Number(cid), before, l, now);
		db.exec("COMMIT");
		return r;
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
};

// ---- His words ----

const collapse = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const plain = (s) => s.replace(/[“”„″]/g, '"').replace(/[‘’‚′]/g, "'");
// The quote as it occurs in the message (whitespace collapsed), or undefined when it doesn't. Curly and straight quote
// marks match each other and case is ignored, but what's kept is the message's own text.
export const verbatim = (quote, text) => {
	const w = collapse(text);
	let q = plain(collapse(quote)).replace(/(…|\.\.\.)$/, "").trim();
	if (q.length > 1 && (q[0] === '"' || q[0] === "'") && q.at(-1) === q[0] && !plain(w).includes(q)) q = q.slice(1, -1).trim(); // quoted by the model
	if (q.length < 4) return undefined;
	let i = plain(w).indexOf(q);
	if (i < 0) {
		const lw = plain(w).toLowerCase();
		if (lw.length === w.length) i = lw.indexOf(q.toLowerCase());
	}
	return i < 0 ? undefined : w.slice(i, i + q.length);
};

const DAY = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
const dateOf = (at) => (Number.isFinite(at) ? DAY.format(new Date(at)) : "date unknown");

// The user's own messages among hook or storage entries: [{ id, at, text, via? }], oldest first. kinds: log.third too for a
// relayed instruction. via "card": a live block's log.send after their click (log.mjs userInput; briefs/
// The words are the block's, which a thread wrote, so they are shown marked and never quoted
// as his (applyAsks).
export const maxMessages = (entries, kinds = [USER]) =>
	(entries ?? [])
		.filter((e) => kinds.includes(e.kind) && typeof e.data?.text === "string" && e.data.text.trim())
		.map((e) => ({ id: Number(e.id), at: e.data.at, text: e.data.text, ...(e.data.via && { via: String(e.data.via) }) }))
		.sort((a, b) => a.id - b.id);

const nextKey = (l, id) => {
	const used = new Set([...l.asks, ...l.replaced].map((a) => a.key));
	if (!used.has(String(id))) return String(id);
	for (let n = 2; ; n++) if (!used.has(`${id}.${n}`)) return `${id}.${n}`;
};

// Applies asks ({ id, quote, how?, topic?, replaces?: [key], standing?: false }) from these messages to the ledger, in
// place; how is said (default), confirmed or relayed, anything else is refused. A quote already standing is not added again.
// standing: false records only what the message replaces (the user dropped a standing ask without setting a new one; the
// replaced line names their message). Returns { added: [line], replaced: [line], rejected: [why] }.
export const applyAsks = (l, asks, messages) => {
	const byId = new Map(messages.map((m) => [m.id, m]));
	const out = { added: [], replaced: [], rejected: [] };
	for (const a of asks ?? []) {
		const m = byId.get(Number(a?.id));
		if (!m) {
			out.rejected.push(`no message ${a?.id} of the user's here`);
			continue;
		}
		if (m.via) {
			out.rejected.push(`${m.id}: sent via a ${m.via}, not typed by the user: its words are the card's`);
			continue;
		}
		const quote = verbatim(a.quote, m.text);
		if (!quote) {
			out.rejected.push(`${m.id}: not his words: ${JSON.stringify(String(a.quote).slice(0, 120))}`);
			continue;
		}
		const how = a.how ?? "said";
		if (!HOWS.includes(how)) {
			out.rejected.push(`${m.id}: how must be said, confirmed or relayed, not ${JSON.stringify(String(how))}`);
			continue;
		}
		if (a.standing !== false && l.asks.some((x) => x.quote === quote)) continue;
const key = a.standing === false ? String(m.id) : nextKey(l, m.id);
		for (const r of [a.replaces ?? []].flat().map(String)) {
			const i = l.asks.findIndex((x) => x.key === r);
			if (i < 0 || r === key) continue;
			const [old] = l.asks.splice(i, 1);
			old.by = key;
			l.replaced.push(old);
			out.replaced.push(lineOf(old));
		}
		if (a.standing === false) continue;
		const topic = collapse(a.topic).replace(/[·\]"]/g, "").slice(0, 60);
		const ask = { key, date: dateOf(m.at), how, ...(topic && { topic }), quote };
		l.asks.push(ask);
		out.added.push(lineOf(ask));
	}
	return out;
};

// ---- The section ----

// The section's instructions (scripts/standing-rows-check.mjs renders the old files with them too).
export const HOW =
	"The ledger is this thread's rows of the standing table in log.sqlite (`await tools.standing({ list: true })` reads it whole); " +
	"no compaction touches it, and it holds only what the user said or confirmed. " +
	"You keep it current, and you ask rather than guess (the user: \"Threads should be quite obsessive about clarifying with me " +
	"or others what are persistent instructions versus what is just ephemeral context\"):\n" +
	"- the user states a standing instruction for this work outright (a design goal or constraint, something ruled out, naming, " +
	"formatting, always/never, \"I want\", \"the goal is\") or changes one: record it at once in codemode, " +
	"`await tools.standing({ quote: \"<his exact words, copied from his message>\", how: \"said\", topic: \"<2-5 words>\", replaces: [\"<key>\"] })` " +
	"(replaces: keys it changes; omit when none). A plainly one-off request (make a PDF, check the inbox) needs nothing.\n" +
	"- Unclear whether it is standing or just this once (an edit that could be a rule for every version, a preference said " +
	"in passing): do the work, and ask him in the same reply with a one-tap Qcard: a ```live block of HTML quoting his " +
	"words, with two buttons whose onclick calls log.send(\"Keep this for every version\") and log.send(\"Just this once\"). On keep, record it with how: " +
	"\"confirmed\" (quote his original message, with id: its entry id). Never guess silently, either way.\n" +
	"- Relayed from another thread (a third-person message): if it's unclear, ask that thread (artifact tell); record " +
	"its answer with how: \"relayed\" (the quote from the relayed message).";

// The "standing" section for conversation cid: never undefined, so it is present from the first request.
export const standingSection = (home, cid) => {
	const l = readLedger(home, cid);
	if (!l.asks.length && !l.replaced.length) return `The user's standing asks for this thread: none recorded yet.\n\n${HOW}`;
	const lines = [];
	let used = 0;
	for (let i = l.asks.length - 1; i >= 0; i--) {
		const s = lineOf(l.asks[i]);
		if (used + tokens(s) > SECTION_CAP) break;
		lines.unshift(s);
		used += tokens(s);
	}
	const left = l.asks.length - lines.length;
	const parts = [
		"The user's standing asks for this thread's work, in their own words ([key: message id · date · how it got here · topic]; " +
			"how: said outright, confirmed when asked, or relayed). They outrank anything older in your context where they disagree. " +
			"Check your work against every one before you present it; never drop one silently.\n\n" +
			HOW,
		lines.length ? lines.join("\n") : "(none in force)",
	];
if (left) parts.push(`(${left} older standing ask${left === 1 ? "" : "s"} past the section's budget are in the ledger: \`await tools.standing({ list: true })\`.)`);
	return parts.join("\n\n");
};

// ---- The thread's own tool ----

const RECENT = 300; // of the user's messages searched for a quote

// harness: () => Harness. Script-only (callers: ["tools"]), like history. home: whose log.sqlite holds the rows.
export const standingTool = ({ harness, home }) =>
	defineTool({
		name: "standing",
		callers: ["tools"],
		description:
			"This thread's standing-asks ledger (shown to you every turn as the standing section; rows of log.sqlite's standing table). " +
			"Record one of the user's standing asks: " +
			"`quote` must be their exact words from one of their messages in this thread (the newest containing it, or `id`; with how " +
			"\"relayed\", from a third-person message), `how` \"said\" (he said it outright) or \"confirmed\" (he confirmed it when asked) or " +
			"\"relayed\"; `replaces`: keys of asks it changes; `standing: false` records only that his message drops the `replaces` asks. " +
			"Returns the ledger lines changed. `list: true` returns the whole ledger instead, standing and replaced.",
		parameters: {
			type: "object",
			properties: {
				quote: { type: "string", description: "The user's exact words stating the ask" },
				how: { type: "string", enum: ["said", "confirmed", "relayed"], description: "How it got here (default said)" },
				topic: { type: "string", description: "2-5 words: what it governs" },
				replaces: { type: "array", items: { type: "string" }, description: "Keys of standing asks this changes" },
				id: { type: "number", description: "The id of his message (default: the newest one containing quote)" },
				standing: { type: "boolean", description: "false: only drop the `replaces` asks" },
				list: { type: "boolean", description: "true: return the whole ledger (nothing is recorded)" },
				move: { type: "array", items: { type: "string" }, description: "Keys of standing asks to hand to the thread `to` (they leave this ledger)" },
				to: { type: "number", description: "With move: the conversation id of the thread that owns them" },
			},
			additionalProperties: false,
		},
		execute: async (args, api, context) => {
			const cid = api.conversationId;
			if (args.list) return { output: [{ type: "text", text: renderLedger(cid, readLedger(home, cid)) }] };
			if (args.move) return { output: [{ type: "text", text: moveAsks(home, cid, args.move, args.to) }] };
			if (args.quote === undefined) throw new Error("standing: give quote (or list: true)");
			const conv = await harness().conversation(cid, context);
			if (!conv) throw new Error("standing: no such conversation");
			const how = args.how ?? "said";
			if (!HOWS.includes(how)) throw new Error(`standing: how must be said, confirmed or relayed, not ${JSON.stringify(String(how))}`);
			const kinds = how === "relayed" ? ["log.third"] : [USER];
			const mine = [];
			let cursor;
			do {
				const page = await conv.entries({ order: "descending" }, 500, cursor, context);
				mine.push(...maxMessages(page.items, kinds));
				cursor = page.next;
			} while (cursor && mine.length < RECENT);
			mine.sort((a, b) => b.id - a.id);
			const whose = how === "relayed" ? "relayed messages" : "The user's recent messages";
			const m = args.id !== undefined ? mine.find((x) => x.id === args.id) : mine.find((x) => !x.via && verbatim(args.quote, x.text));
			if (!m) throw new Error(`standing: ${args.id !== undefined ? `no message ${args.id} among the ${whose} in this thread` : `those words aren't in any of the ${whose} in this thread`}; quote exactly`);
			const { list: _list, ...ask } = args;
			const r = change(home, cid, (l) => applyAsks(l, [{ ...ask, how, id: m.id }], [m]));
			if (r.rejected.length) throw new Error(`standing: ${r.rejected.join("; ")}`);
			const lines = [...r.added.map((x) => `added ${x}`), ...r.replaced.map((x) => `replaced ${x}`)];
			return { output: [{ type: "text", text: lines.join("\n") || "(already recorded)" }] };
		},
	});

// Hands asks to the thread that owns them: each is appended live to `to`'s ledger as it was, and replaced here by
// "moved to <to>" (rows are append-only, so the move is in both histories).
export const moveAsks = (home, cid, keys, to) => {
	if (!Number.isInteger(to) || to === cid) throw new Error("standing: move needs to: another thread's conversation id");
	const moved = change(home, cid, (l) =>
		keys.map(String).flatMap((k) => {
			const i = l.asks.findIndex((a) => a.key === k);
			if (i < 0) return [];
			const [a] = l.asks.splice(i, 1);
			l.replaced.push({ ...a, by: `moved to ${to}` });
			return [a];
		}),
	);
	change(home, to, (l) => moved.forEach((a) => l.asks.some((x) => x.key === a.key) || l.asks.push({ ...a })));
	const missing = keys.map(String).filter((k) => !moved.some((a) => a.key === k));
	return `moved ${moved.length} to ${to}${missing.length ? `; not live here: ${missing.join(", ")}` : ""}`;
};

// ---- By hand ----

if (import.meta.url === `file://${process.argv[1]}`) {
	const [, , cmd, cid] = process.argv;
	if (cmd === "--show" && cid) console.log(standingSection(undefined, Number(cid)));
	else if (cmd === "--ledger" && cid) console.log(renderLedger(cid, readLedger(undefined, Number(cid))));
	else (console.log("usage: node standing.mjs --show CID | --ledger CID   (LOG_HOME picks the home)"), (process.exitCode = 2));
}
