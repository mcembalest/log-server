// GET /api/explorer?since=ms: Log's inner movements, read-only from log.sqlite, for the explorer view (UI 25243).
// nodes: the user, every thread (artifact or room) and the stores, each {id, name, kind: mind|thing, home, top}; top is the
// room under the main chat that a thread rolls up to. moves: [{at, from, to, kind, e, cel?}], one per message that
// started a turn (the user, a tell, an event) and per tool call that reached a store (a commit, a job, a memory write,
// an artifact write). woke: turn starts per thread in the window.
import { DatabaseSync } from "node:sqlite";

const DAY = 86_400_000;
const STORES = { cels: "cels", memory: "memory rows", artifacts: "~/Artifacts", code: "~/Code", clock: "daily rounds", listener: "listeners", server: "server notices" };
const TOOLS = [
	[/git commit/, "code", "commit"],
	[/rexcel set /, "cels", "job"],
	[/tools\.memory\(\{\s*write|"write":\s*\{/, "memory", "remembers"],
];

const sender = (by) => {
	const m = /^(?:artifact|room) (\d+)/.exec(by ?? "");
	if (m) return Number(m[1]);
	if ((by ?? "").startsWith("log (main chat)")) return 1;
	return /jobs/i.test(by ?? "") ? "cels" : "server";
};

const eventSource = (text) => {
	if (text.startsWith("[job")) return ["cels", "job note"];
	if (/daily round|^\[event · (night|wake|timer)/.test(text)) return ["clock", "wake"];
	if (/listener/.test(text.slice(0, 40))) return ["listener", "event"];
	return ["server", "event"];
};

// Up = purpose, from the pinned decisions topic, not a table here: the Shape line gives the organs' order (Log first,
// the whole), the Owner threads line maps each name to its thread; what the Owner line names beyond Shape comes after.
export const orderOf = (decisions = "") => {
	const owners = new Map([...(/Owner threads:([^\n]*)/.exec(decisions)?.[1] ?? "").matchAll(/([A-Z][\w ]*?) (\d{3,})/g)].map((m) => [m[1].trim(), Number(m[2])]));
	const shape = /Shape:([^\n]*)/.exec(decisions)?.[1] ?? "";
	const named = [...owners.keys()].map((n) => [n, shape.search(new RegExp(`\\b${n}\\b`))]);
	const ranked = ["Log", ...named.filter(([n, i]) => n !== "Log" && i >= 0).sort((a, b) => a[1] - b[1]).map(([n]) => n), ...named.filter(([n, i]) => n !== "Log" && i < 0).map(([n]) => n)];
	const order = new Map([["max", 0], [1, 1]]);
	ranked.forEach((n, i) => owners.has(n) && !order.has(owners.get(n)) && order.set(owners.get(n), i + 2)); // first name for an id wins
	return order;
};

export const explorer = ({ dbPath, rooms, items, since, decisions }) => {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		since = Number.isFinite(since) ? since : Date.now() - DAY;
		const first = db.prepare(`SELECT min(id) AS id FROM entries WHERE json_extract(record, '$.data.at') >= ?`).get(since)?.id ?? Number.MAX_SAFE_INTEGER;
		const moves = [];
		const woke = {};
		const arrivals = db
			.prepare(
				`SELECT id, conversation_id AS cid, json_extract(record, '$.kind') AS kind, json_extract(record, '$.data.at') AS at,
				 json_extract(record, '$.data.by') AS by,
				 substr(coalesce(json_extract(record, '$.data.text'), json_extract(record, '$.model[0].content'), ''), 1, 300) AS text
				 FROM entries WHERE id >= ? AND json_extract(record, '$.kind') IN ('log.user', 'log.third', 'log.event')`,
			)
			.all(first);
		for (const r of arrivals) {
			if (!(r.at >= since)) continue;
			woke[r.cid] = (woke[r.cid] ?? 0) + 1;
			const text = String(r.text).replace(/^\[[^\]]*third person[^\]]*\]\s*/, "");
			let from, kind;
			if (r.kind === "log.user") [from, kind] = ["max", "asks"];
			else if (r.kind === "log.third") [from, kind] = [sender(r.by), "tell"];
			else [from, kind] = eventSource(text);
			if (from === "cels" && kind === "tell") kind = "job note";
			const cel = /cel\(([.\d]+)\)/.exec(text)?.[1];
			moves.push({ at: r.at, from, to: r.cid, kind, e: r.id, ...(from === "cels" && cel && { cel }) });
		}
		const calls = db
			.prepare(
				`SELECT e.id, e.conversation_id AS cid, json_extract(e.record, '$.model[0].timestamp') AS at, j.value AS call
				 FROM entries e, json_each(json_extract(e.record, '$.model[0].content')) j
				 WHERE e.id >= ? AND json_extract(e.record, '$.model[0].role') = 'assistant' AND json_extract(j.value, '$.type') = 'toolCall'`,
			)
			.all(first);
		for (const r of calls) {
			if (!(r.at >= since)) continue;
			const call = JSON.parse(r.call);
			const args = JSON.stringify(call.arguments ?? {});
			for (const [re, to, kind] of TOOLS) if (re.test(args)) moves.push({ at: r.at, from: r.cid, to, kind, e: r.id, ...(kind === "job" && { cel: /rexcel set (?:--\S+ )*'?([.\d]+)/.exec(args)?.[1] }) });
			if (call.name === "artifact" && ["create", "update"].includes(call.arguments?.action)) moves.push({ at: r.at, from: r.cid, to: "artifacts", kind: "writes", e: r.id });
		}
		moves.sort((a, b) => a.at - b.at);

		const things = new Map([...rooms.map((r) => [r.id, { ...r, room: true }]), ...items.map((a) => [a.id, a])]);
		const top = (id) => {
			for (let t = things.get(id), n = 0; t && n < 20; t = things.get(t.home), n++) if (t.home === 1 || t.home == null) return t.id;
			return id;
		};
		// A thread no longer in the index (a deleted artifact) drops out, with its moves and wakes.
		const gone = (id) => typeof id === "number" && id !== 1 && !things.has(id);
		for (const k of Object.keys(woke)) if (gone(Number(k))) delete woke[k];
		const kept = moves.filter((m) => !gone(m.from) && !gone(m.to));
		const ids = new Set(["max", 1, ...Object.keys(STORES), ...Object.keys(woke).map(Number)]);
		for (const m of kept) ids.add(m.from), ids.add(m.to);
		const order = orderOf(decisions);
		for (const id of order.keys()) ids.add(id);
		const nodes = [...ids].map((id) => ({ ...nodeOf(id), ...(order.has(id) && { order: order.get(id) }) }));
		return { since, now: Date.now(), nodes, moves: kept, woke };
		function nodeOf(id) {
			if (id === "max") return { id, name: "User", kind: "mind" };
			if (STORES[id]) return { id, name: STORES[id], kind: "thing" };
			if (id === 1) return { id, name: "the main chat", kind: "mind" };
			const t = things.get(id);
			return { id, name: t?.title ?? `#${id}`, kind: "mind", home: t?.home ?? null, top: top(id), ...(t?.room && { room: true }) };
		}
	} finally {
		db.close();
	}
};

// GET /api/explorer/node?id=: one thread's depth for the view's sheet: its live standing asks, its open todos (todos,
// read by the caller), its last 3 assistant texts, its model cost over the last 7 days, and the thread to open.
export const explorerNode = ({ dbPath, id, todos = [] }) => {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const asks = db
			.prepare(`SELECT topic, quote FROM standing WHERE cid = ? AND state = 'live' GROUP BY key ORDER BY max(id) DESC`)
			.all(id)
			.map((r) => ({ topic: r.topic, quote: r.quote }));
		const texts = db
			.prepare(
				`SELECT j.value AS text FROM entries e, json_each(json_extract(e.record, '$.model[0].content')) j
				 WHERE e.conversation_id = ? AND json_extract(e.record, '$.model[0].role') = 'assistant' AND json_extract(j.value, '$.type') = 'text'
				 ORDER BY e.id DESC LIMIT 12`,
			)
			.all(id)
			.map((r) => JSON.parse(r.text).text?.replace(/\s+/g, " ").trim())
			.filter((t) => t && t !== "·")
			.slice(0, 3)
			.map((t) => (t.length > 110 ? t.slice(0, 109) + "…" : t));
		const since = Date.now() - 7 * DAY;
		const cost = db
			.prepare(
				`SELECT coalesce(sum(json_extract(record, '$.model[0].usage.cost.total')), 0) AS c FROM entries
				 WHERE conversation_id = ? AND json_extract(record, '$.model[0].role') = 'assistant' AND json_extract(record, '$.model[0].timestamp') >= ?`,
			)
			.get(id, since).c;
		return { id, asks, todos: todos.map((t) => ({ id: t.id, text: t.text })), last: texts, cost: Math.round(cost * 100) / 100, thread: id };
	} finally {
		db.close();
	}
};
