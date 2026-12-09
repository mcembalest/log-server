// GET /api/explorer/atlas?days=N: everything the user has in Log, by thread, and how the threads bear on one another, read
// from what Log already keeps (no copy): the rooms and artifacts index, the todo list, the standing and keys tables,
// memory (a topic belongs to the threads whose entries its live version cites), the runs table (jobs and their cost),
// the model calls (each thread's cost) and the mail (third-person messages: who told whom). For the Atlas view
// (web/src/components/explorer/Atlas.tsx), the entry to the whole system.
import { DatabaseSync } from "node:sqlite";

const DAY = 86_400_000;

type Item = { id: number; title?: string; type?: string; home?: number | null; path?: string; updatedAt?: number };
type Todo = { id: string; text: string; status?: string; owner?: number | string; gate?: string };

export const atlas = ({ dbPath, rooms, items, todos, days = 7, root = 1 }: { dbPath: string; rooms: Item[]; items: Item[]; todos: Todo[]; days?: number; root?: number }) => {
	const since = Date.now() - days * DAY;
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const all = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as Record<string, unknown>[];
		const asks = new Map(all(`SELECT cid AS id, count(DISTINCT key) AS n FROM standing WHERE state = 'live' GROUP BY cid`).map((r) => [Number(r.id), Number(r.n)]));
		const keys = new Map(all(`SELECT conversation_id AS id, count(DISTINCT name) AS n FROM keys WHERE retired = 0 GROUP BY conversation_id`).map((r) => [Number(r.id), Number(r.n)]));
		const jobs = new Map(
			all(`SELECT thread AS id, count(*) AS n, round(coalesce(sum(cost), 0), 2) AS usd FROM runs WHERE kind = 'job' AND started >= ? AND thread IS NOT NULL GROUP BY thread`, since).map((r) => [
				Number(r.id),
				{ n: Number(r.n), usd: Number(r.usd) },
			]),
		);
		const cost = new Map(
			all(
				`SELECT conversation_id AS id, round(sum(json_extract(record, '$.model[0].usage.cost.total')), 2) AS usd FROM entries
				 WHERE json_extract(record, '$.model[0].role') = 'assistant' AND json_extract(record, '$.model[0].timestamp') >= ? GROUP BY conversation_id`,
				since,
			).map((r) => [Number(r.id), Number(r.usd)]),
		);
		// Time: each thread's model calls per bin across the window (hours for a day, days otherwise), its activity line.
		const bins = days <= 1 ? 24 : days <= 7 ? days * 4 : days; // hours, quarter days, days
		const width = (Date.now() - since) / bins;
		const spark = new Map<number, number[]>();
		for (const r of all(
			`SELECT conversation_id AS id, CAST((json_extract(record, '$.model[0].timestamp') - ?) / ? AS INTEGER) AS b, count(*) AS n FROM entries
			 WHERE json_extract(record, '$.model[0].role') = 'assistant' AND json_extract(record, '$.model[0].timestamp') >= ? GROUP BY id, b`,
			since, width, since,
		)) {
			const row = spark.get(Number(r.id)) ?? Array(bins).fill(0);
			const b = Math.min(bins - 1, Math.max(0, Number(r.b)));
			row[b] += Number(r.n);
			spark.set(Number(r.id), row);
		}
		// Knowledge: each live memory topic, and the threads whose entries it cites.
		const topics = all(
			`SELECT m.topic, (SELECT group_concat(DISTINCT e.conversation_id) FROM json_each(m.cites) c JOIN entries e ON e.id = c.value) AS cids
			 FROM memory m WHERE m.id IN (SELECT max(id) FROM memory GROUP BY topic) AND m.deleted = 0`,
		).map((r) => ({ topic: String(r.topic), threads: String(r.cids ?? "").split(",").filter(Boolean).map(Number) }));
		// Mail: who told whom in the window (log.third entries carry their sender in data.by).
		const mail = new Map<string, number>();
		const firstId = Number((db.prepare(`SELECT min(id) AS id FROM entries WHERE json_extract(record, '$.data.at') >= ?`).get(since) as { id?: number })?.id ?? Number.MAX_SAFE_INTEGER);
		for (const r of all(
			`SELECT conversation_id AS cid, json_extract(record, '$.data.by') AS by FROM entries WHERE id >= ? AND json_extract(record, '$.kind') = 'log.third'`,
			firstId,
		)) {
			const by = String(r.by ?? "");
			const from = /^(?:artifact|room) (\d+)/.exec(by)?.[1] ?? (by.startsWith("log (main chat)") ? String(root) : undefined);
			if (!from || Number(from) === Number(r.cid)) continue;
			const k = `${from}>${r.cid}`;
			mail.set(k, (mail.get(k) ?? 0) + 1);
		}
		const asked = new Map(
			all(`SELECT conversation_id AS id, count(*) AS n FROM entries WHERE id >= ? AND json_extract(record, '$.kind') = 'log.user' GROUP BY conversation_id`, firstId).map((r) => [Number(r.id), Number(r.n)]),
		);

		const open = todos.filter((t) => t.status !== "done");
		const ownerOf = (t: Todo) => (typeof t.owner === "number" ? t.owner : Number(t.owner) || root);
		const isRoom = new Set(rooms.map((r) => r.id));
		const threads = [{ id: root, title: "the main chat", home: null as number | null, room: true }, ...rooms.filter((r) => r.id !== root).map((r) => ({ id: r.id, title: r.title ?? `#${r.id}`, home: r.home ?? root, room: true })), ...items.map((a) => ({ id: a.id, title: a.title ?? `#${a.id}`, home: a.home ?? root, room: false, type: a.type, path: a.path, updatedAt: a.updatedAt }))].map((t) => {
			const mine = open.filter((x) => ownerOf(x) === t.id);
			return {
				...t,
				room: isRoom.has(t.id) || t.id === root,
				todos: mine.map((x) => ({ id: x.id, text: x.text, ...(x.gate && { gate: true }) })),
				asks: asks.get(t.id) ?? 0,
				keys: keys.get(t.id) ?? 0,
				jobs: jobs.get(t.id) ?? { n: 0, usd: 0 },
				usd: cost.get(t.id) ?? 0,
				spark: spark.get(t.id) ?? [],
				said: asked.get(t.id) ?? 0,
				knows: topics.filter((k) => k.threads.includes(t.id)).map((k) => k.topic),
			};
		});
		const known = new Set(threads.map((t) => t.id));
		for (const t of threads) if (t.home !== null && !known.has(t.home)) t.home = root;
		const edges = [...mail].map(([k, n]) => {
			const [from, to] = k.split(">").map(Number);
			return { from, to, n };
		}).filter((e) => known.has(e.from) && known.has(e.to));
		return { since, days, threads, edges, topics: topics.length };
	} finally {
		db.close();
	}
};
