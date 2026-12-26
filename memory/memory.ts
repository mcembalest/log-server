// What can steer log, as one whole with one boundary: the parts in mind (inside the context
// window, steering every reply) and the parts known (steering only when log reads them). Each part says how it
// crosses: "always" (the prompt, pinned topics), "compaction" (the compaction text carries it), "on demand" (log reads it).
// Long-term memory is rows of log.sqlite's `memory` table (memtable.ts), not files.
//
// - GET  /api/memory          { inMind, onDisk, commits, pinBudget }, cached 10 s (dropped on every write). `commits`
//                             keeps its name: the newest memory rows, as { at, subject, files: ["memory:<topic>"] }.
// - GET  /api/memory/summary  the latest compaction text in full, for the modal's compaction row (the path keeps its old name).
// - GET  /api/memory/topic?topic=me/x[&raw=1]  a live topic: { topic, text, version, at, by, cites } (raw: the text alone).
// - POST /api/memory/topic    { topic, text, base }: the user's edit in the Memory window, a new row with by "max"; base is
//                             the version they read (null for a new topic): 409 if the topic moved on since.
// - POST /api/memory/pin      { path, pinned }: adds or removes a row of log.sqlite's `pins` table (pins.ts); path is
//                             a topic ("me/x", "memory:me/x" or "me/x.md"), stored as "<topic>.md".
// Pins: rows of `pins` (a topic plus ".md", position). pinnedSection() is log.ts's "pinned" prompt section: read when
// the section is rendered (before every model request), so a pin is in mind next turn.
import { readdir, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { addPin, pinPaths, pinPathsFor, removePin } from "./pins.ts";
import { logHome, placed } from "../server/places.ts";
import { conf } from "../server/config.ts";
import { hasRows, liveTopics, memoryDb, readTopic, recent, stringOf, topicOf, writeTopic } from "./memtable.ts";

const home = homedir();
export const PIN_CAP = 12_000;
const tokens = (s: string): number => Math.ceil(s.length / 4);
const mem = () => memoryDb();

type WorkItem = { path: string; label: string; dir?: boolean; also?: string[]; glob?: RegExp };
const WORK: WorkItem[] = (
	[
		{ path: "~/Code/log/analysis", label: "Analyses", dir: true },
		// Briefs live in ~/Workers/briefs; the ones jobs committed (~/Code/log/briefs, the repo's record)
		// and any at the repo top level still count.
		{ path: "~/Workers/briefs", also: ["~/Code/log"], label: "Briefs", glob: /^BRIEF-.*\.md$/ },
		{ path: "~/Code/log/NIGHT.md", label: "Overnight work" },
		{ path: "~/Code/log/workers/DESIGN.md", label: "Rexcel design" },
		{ path: "~/Ref/README.md", label: "Library map" },
	] as WorkItem[]
).map((w) => ({ ...w, path: placed(w.path), also: w.also?.map(placed) }));

// A topic's group is its first path segment (me/, goals/, projects/, interests/); top-level topics are "rest".
const groupOf = (t: string): string =>
	t.startsWith("me/")
		? "me"
		: t.startsWith("goals/")
			? "goals"
			: t.startsWith("projects/")
				? "projects"
				: t.startsWith("interests/")
					? "interests"
					: /^(decisions|quotes)$/.test(t)
						? "decisions"
						: "rest";

// ---- Pins ----

// The pinned paths ("<topic>.md"), in order, each once. When `scopes` is given, includes matching room-scoped pins.
export const readPins = async (scopes?: readonly string[]): Promise<string[]> =>
	(scopes ? pinPathsFor(scopes) : pinPaths()).filter((p) => topicOf(p) !== null);

export type PinnedFile = { path: string; topic: string; text: string; tokens: number };
export type SkippedPin = { path: string; topic: string; tokens?: number; reason: string };
export type PinnedResult = { files: PinnedFile[]; skipped: SkippedPin[]; used: number; cap: number };

// The pinned topics in pin order until the next would cross the cap; that one and the rest are skipped. Each keeps its
// pin's path ("me/x.md"): the section names it so, as it always has. null before the import has written any row.
export const pinned = async (scopes?: readonly string[]): Promise<PinnedResult | null> => {
	const db = mem();
	if (!hasRows(db)) return null;
	const files: PinnedFile[] = [];
	const skipped: SkippedPin[] = [];
	let used = 0;
	let over = false;
	for (const path of await readPins(scopes)) {
		const topic = topicOf(path);
		if (!topic) continue;
		const row = readTopic(db, topic);
		if (!row) {
			skipped.push({ path, topic, reason: "missing" });
			continue;
		}
		const text = stringOf(row.text);
		const t = tokens(text);
		if (over || used + t > PIN_CAP) {
			over = true;
			skipped.push({ path, topic, tokens: t, reason: "over the pin budget" });
			continue;
		}
		used += t;
		files.push({ path, topic, text, tokens: t });
	}
	return { files, skipped, used, cap: PIN_CAP };
};

// log.ts's "pinned" section; undefined (no section) when nothing is pinned; null before the import (pinSections then
// keeps what the thread was shown).
export const pinnedSection = async (scopes?: readonly string[]): Promise<string | null | undefined> => {
	const p = await pinned(scopes);
	if (p === null) return null;
	const { files, skipped } = p;
	if (!files.length && !skipped.length) return undefined;
	const parts = ["Pinned memory topics, by the user (shown in full; these outrank the rest of your context where they disagree):"];
	for (const f of files) parts.push(`### ${f.path}\n${f.text.trimEnd()}`);
	const over = skipped.filter((s) => s.reason !== "missing");
	if (over.length) parts.push(`Also pinned, not loaded: over the pin budget (${PIN_CAP / 1000}k tokens); read them when relevant: ${over.map((s) => s.path).join(", ")}`);
	return parts.join("\n\n");
};

// ---- Pin deltas ----
//
// pi-durable re-sends a section whole when it changes, so every change to a pinned topic used to re-send all ~12k tokens
// of "pinned" to every warm thread. Instead each conversation's "pinned" stays byte-identical to what it last sent (the
// copy in effect in its transcript, which pi-durable hands sections as `shown`, so it survives a restart), and
// "pinned-changes" carries a short diff of the pins since then. When the prompt is written whole anyway (a new
// conversation, or the first request after a compaction), "pinned" moves up to the current pins and the diff empties.
// A diff over memory.deltaCapTokens tokens refreshes "pinned" instead (one full re-send).
//
// "pinned-changes" is never omitted once shown, only emptied (""; an empty section adds no text): pi-durable appends a
// new section at the end, so adding it ahead of a later one (a thread's instructions) would re-send every section.
// It is added only where pinned is the last section shown; elsewhere (threads from before this) pins re-send whole as
// before, until the next compaction writes the prompt with it.
const CHANGES = "pinned-changes";
const CONTEXT = 2;

// "### path" lines that pinnedSection() writes: after a blank line, naming a file path (not a markdown heading).
const headerOf = (lines: string[], i: number): string | undefined =>
	i === 0 || lines[i - 1] === "" ? (/^### ([\w./-]+\.md)$/.exec(lines[i])?.[1] ?? (lines[i].startsWith("Also pinned, not loaded") ? "(not loaded)" : undefined)) : undefined;

type DiffOp = [" " | "-" | "+", string, number, string[], number];

// The changes from a to b as unified-diff hunks, grouped by the pinned file each falls in. Lines are matched by LCS
// after trimming the common head and tail; a middle too large for that counts as all removed and all added.
export const pinDiff = (a: string, b: string): string => {
	const A = a.split("\n");
	const B = b.split("\n");
	let p = 0;
	while (p < A.length && p < B.length && A[p] === B[p]) p++;
	let s = 0;
	while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
	const n = A.length - p - s;
	const m = B.length - p - s;
	// ops: [kind, line, index in A or B (for header detection)]
	const ops: DiffOp[] = [];
	for (let i = 0; i < p; i++) ops.push([" ", A[i], i, B, i]);
	if (n * m > 4_000_000) {
		for (let i = 0; i < n; i++) ops.push(["-", A[p + i], p + i, A, p + i]);
		for (let j = 0; j < m; j++) ops.push(["+", B[p + j], p + j, B, p + j]);
	} else {
		const w = m + 1;
		const L = new Int32Array((n + 1) * w);
		for (let i = n - 1; i >= 0; i--)
			for (let j = m - 1; j >= 0; j--) L[i * w + j] = A[p + i] === B[p + j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
		let i = 0;
		let j = 0;
		while (i < n || j < m) {
			if (i < n && j < m && A[p + i] === B[p + j]) ops.push([" ", B[p + j], 0, B, p + j]), i++, j++;
			else if (i < n && (j === m || L[(i + 1) * w + j] >= L[i * w + j + 1])) ops.push(["-", A[p + i], 0, A, p + i]), i++;
			else ops.push(["+", B[p + j], 0, B, p + j]), j++;
		}
	}
	for (let k = s; k > 0; k--) ops.push([" ", B[B.length - k], 0, B, B.length - k]);
	// The file each op falls in: the last "### path" line at or before it, in either text.
	let file = "(header)";
	const fileAt = ops.map(([, , , lines, at]) => (file = headerOf(lines, at) ?? file));
	const changed = ops.map((o, k) => (o[0] !== " " ? k : -1)).filter((k) => k >= 0);
	if (!changed.length) return "";
	const out: string[] = [];
	let last: string | undefined;
	for (let c = 0; c < changed.length; ) {
		let end = c;
		while (end + 1 < changed.length && changed[end + 1] - changed[end] <= 2 * CONTEXT + 1) end++;
		const from = Math.max(0, changed[c] - CONTEXT);
		const to = Math.min(ops.length - 1, changed[end] + CONTEXT);
		const f = fileAt[changed[c]];
		if (f !== last) out.push(`--- ${f}`), (last = f);
		out.push("@@");
		for (let k = from; k <= to; k++) out.push(`${ops[k][0]}${ops[k][1]}`);
		c = end + 1;
	}
	return out.join("\n");
};

const untag = (s: string | undefined, key: string): string | undefined =>
	s?.startsWith(`<${key}>\n`) && s.endsWith(`\n</${key}>`) ? s.slice(key.length + 3, -(key.length + 4)) : s;

// What "pinned" and "pinned-changes" render, given `shown` (the sections in effect in this conversation, as
// pi-durable's PromptInput gives them), `current` (pinnedSection() now) and `fresh` (the prompt is about to be written
// whole: the first request after a compaction). undefined omits a section.
export const pinSections = ({
	shown = {},
	current,
	fresh = false,
}: {
	shown?: Record<string, string | undefined>;
	current: string | null | undefined;
	fresh?: boolean;
}): { pinned: string | undefined; changes: string | undefined } => {
	const has = Object.hasOwn(shown, CHANGES);
	const empty = has || fresh ? "" : undefined;
	const frozen = untag(shown.pinned, "pinned");
	// null: the memory table has no rows yet (before the import): keep what this thread was shown.
	if (current === null) return { pinned: frozen, changes: frozen === undefined ? undefined : empty };
	if (current === undefined) return { pinned: undefined, changes: undefined };
	if (fresh || frozen === undefined) return { pinned: current, changes: "" };
	if (frozen === current) return { pinned: frozen, changes: empty };
	// A new section goes last: only add one where "pinned" is the last section shown.
	if (!has && Object.keys(shown).at(-1) !== "pinned") return { pinned: current, changes: undefined };
	const diff = pinDiff(frozen, current);
	const text =
		`<${CHANGES}>\nYour pinned files changed after the pinned section above was written; it is refreshed at the next compaction. ` +
		`Where they differ, these changes are newer and win (unified diff per file: - was pinned, + is pinned now):\n${diff}\n</${CHANGES}>`;
	if (tokens(text) > conf("memory.deltaCapTokens")) return { pinned: current, changes: empty };
	return { pinned: frozen, changes: text };
};

// The first request after a compaction (or a reset): the conversation's newest head marker has no pi.system entry after
// it yet, so pi-durable is about to write the whole prompt. Read from log.sqlite, read-only.
let headsDb: DatabaseSync | undefined;
export const freshPrompt = (dbPath: string, conversationId: number | string): boolean => {
	headsDb ??= new DatabaseSync(dbPath, { readOnly: true });
	const head = (headsDb.prepare(`SELECT max(id) AS h FROM entries WHERE conversation_id = ? AND head IS NOT NULL`).get(conversationId) as { h?: number | null } | undefined)?.h;
	if (head === null || head === undefined) return false;
	return !headsDb.prepare(`SELECT 1 AS x FROM entries WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.kind') = 'pi.system' LIMIT 1`).get(conversationId, head);
};

// ---- Reading ----

// The live topics, as parts of the window.
const topics = (pins: Array<string | null>) => {
	const db = mem();
	return liveTopics(db).map((t) => {
		const text = stringOf(t.text);
		return { id: `memory:${t.topic}`, label: t.topic, how: "on demand", tokens: tokens(text), path: `memory:${t.topic}`, group: groupOf(t.topic), pinned: pins.includes(t.topic), mtime: t.at, by: t.by };
	});
};

const who = (by: string): string => (by === "max" ? "User" : by === "import" ? "the import" : /^\d+$/.test(by) ? `thread ${by}` : by);
// The newest rows, in the shape the window's Recent changes reads.
const commits = () => recent(mem(), 5).map((r) => ({ at: r.at, subject: `${r.topic} ${r.deleted ? "deleted" : "written"} by ${who(r.by)}`, files: [`memory:${r.topic}`] }));

let db: DatabaseSync | undefined;
const open = (dbPath: string): DatabaseSync => (db ??= new DatabaseSync(dbPath, { readOnly: true }));
// The root conversation (harness.root()): the first one nothing owns. Artifact threads are unowned too, but later.
const rootId = (dbPath: string): number =>
	Number((open(dbPath).prepare(`SELECT min(id) AS c FROM conversations WHERE owner_conversation_id IS NULL AND owner_task_id IS NULL`).get() as { c?: number | null } | undefined)?.c ?? 1);

// The latest compaction text of the root conversation (inside pi's <summary> wrapper), timed by the compaction task's end.
const summary = (dbPath: string): { at: number | null; markdown: string } | null => {
	const row = open(dbPath)
		.prepare(
			`SELECT e.record AS record, json_extract(t.record, '$.endedAt') AS at FROM entries e
			 LEFT JOIN tasks t ON t.id = json_extract(e.record, '$.byTaskId')
			 WHERE e.conversation_id = ? AND json_extract(e.record, '$.kind') = 'pi.compaction' ORDER BY e.id DESC LIMIT 1`,
		)
		.get(rootId(dbPath)) as { record: string; at: number | null } | undefined;
	if (!row) return null;
	const parsed = JSON.parse(row.record) as { model?: Array<{ content?: Array<{ text?: string }> }> };
	const text = (parsed.model ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).map((c) => c.text ?? "").join("\n");
	const markdown = (/<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1] ?? text).trim();
	return markdown ? { at: row.at ?? null, markdown } : null;
};

// The prompt as last sent to the root conversation: its pi.system entries replayed (a section set in place, null
// deletes), less the pinned sections (pinned and its changes), which have their own rows.
const prompt = (dbPath: string): { tokens: number; sections: string[] } => {
	const shown = new Map<string, string>();
	const rows = open(dbPath).prepare(`SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.system' ORDER BY id`).all(rootId(dbPath)) as Array<{
		record: string;
	}>;
	for (const { record } of rows) {
		const parsed = JSON.parse(record) as { model?: Array<{ sections?: Record<string, string | null> }> };
		for (const m of parsed.model ?? [])
			for (const [k, v] of Object.entries(m.sections ?? {})) {
				if (v === null) shown.delete(k);
				else shown.set(k, v);
			}
	}
	shown.delete("pinned");
	shown.delete(CHANGES);
	return { tokens: tokens([...shown.values()].join("\n")), sections: [...shown.keys()] };
};

const history = (dbPath: string): { n: number; max: number | null } | undefined =>
	open(dbPath).prepare(`SELECT count(*) AS n, sum(json_extract(record, '$.kind') = 'log.user') AS max FROM entries`).get() as { n: number; max: number | null } | undefined;

const work = async () =>
	Promise.all(
		WORK.map(async (w) => {
			const full = join(home, w.path.slice(2));
			if (w.glob) {
				const re = w.glob;
				const dirs = [full, ...(w.also ?? []).map((a) => join(home, a.slice(2)))];
				const names = [...new Set((await Promise.all(dirs.map((d) => readdir(d).catch(() => [] as string[])))).flat().filter((n) => re.test(n)))];
				return { id: `work:${w.label}`, label: w.label, how: "on demand", path: w.path, group: "work", count: names.length, desc: "BRIEF-*.md" };
			}
			const st = await stat(full).catch(() => null);
			const count = w.dir && st ? (await readdir(full).catch(() => [] as string[])).filter((n) => !n.startsWith(".")).length : undefined;
			return { id: `work:${w.label}`, label: w.label, how: "on demand", path: w.path, group: "work", ...(count !== undefined && { count }), mtime: st?.mtimeMs ?? null };
		}),
	);

const build = async (dbPath: string) => {
	const safe = <T>(p: () => T | Promise<T>, fallback: T): Promise<T> =>
		Promise.resolve()
			.then(p)
			.catch((e: unknown) => {
				console.log(`log: memory: ${e instanceof Error ? e.message : String(e)}`);
				return fallback;
			});
	const pins = await safe(async () => (await readPins()).map(topicOf), [] as Array<string | null>);
	const [pin, f, c, s, p, h, w] = await Promise.all([
		safe(async () => (await pinned()) ?? { files: [], skipped: [], used: 0, cap: PIN_CAP }, { files: [] as PinnedFile[], skipped: [] as SkippedPin[], used: 0, cap: PIN_CAP }),
		safe(() => topics(pins), [] as ReturnType<typeof topics>),
		safe(commits, [] as ReturnType<typeof commits>),
		safe(() => summary(dbPath), null),
		safe(() => prompt(dbPath), null),
		safe(() => history(dbPath) ?? null, null),
		safe(work, [] as Awaited<ReturnType<typeof work>>),
	]);
	const inMind = [
		{ id: "prompt", label: "The prompt", how: "always", tokens: p?.tokens ?? 0, path: "~/Code/log/log.ts", sections: p?.sections ?? [] },
		...pin.files.map((x) => ({ id: `memory:${x.topic}`, label: x.topic, how: "always", tokens: x.tokens, path: `memory:${x.topic}`, pinned: true })),
		...(s ? [{ id: "summary", label: "The compaction text", how: "compaction", tokens: tokens(s.markdown), at: s.at }] : []),
	];
	const loaded = new Set(pin.files.map((x) => x.topic));
	const onDisk = [
		...f.filter((x) => !loaded.has(x.label)),
		...(h ? [{ id: "history", label: "The full history", how: "on demand", path: `~/${relative(homedir(), logHome())}/log.sqlite`, group: "history", count: h.n, maxCount: h.max ?? 0 }] : []),
		...w,
	];
	return { inMind, onDisk, commits: c, pinBudget: { used: pin.used, cap: pin.cap, skipped: pin.skipped.map(({ topic, ...rest }) => ({ ...rest, path: topic })) } };
};

type MemorySnapshot = Awaited<ReturnType<typeof build>>;

// ---- Writing ----

const pin = (topic: string, on: boolean, scope: string | null = null) => (on ? addPin(`${topic}.md`, "max", undefined, Date.now(), scope) : removePin(`${topic}.md`));

const readBody = (req: IncomingMessage): Promise<string> =>
	new Promise((resolve) => {
		let s = "";
		req.on("data", (d: Buffer | string) => (s += d));
		req.on("end", () => resolve(s));
	});
const text = (res: ServerResponse, status: number, s: string): true => (res.writeHead(status, { "content-type": "text/plain" }).end(s), true);

// Stale while revalidate: the modal opens on the last build at once (a cold build takes up to 6 s); a write clears it.
let cache: { at: number; value: MemorySnapshot } | undefined;
let building: Promise<{ at?: number; value: MemorySnapshot }> | undefined;
let gen = 0;
const rebuild = (dbPath: string): Promise<{ at?: number; value: MemorySnapshot }> => {
	const g = gen;
	return (building ??= build(dbPath)
		.then((value) => {
			if (g === gen) cache = { at: Date.now(), value };
			return cache ?? { value };
		})
		.finally(() => {
			if (g === gen) building = undefined;
		}));
};

export async function handleMemory(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	{ json, dbPath, body = readBody }: { json: (req: IncomingMessage, res: ServerResponse, data: unknown) => void; dbPath: string; body?: (req: IncomingMessage) => Promise<string> },
): Promise<boolean> {
	const p = url.pathname;
	if (p === "/api/memory") {
		const stale = cache;
		if (stale && Date.now() - stale.at > 10_000) rebuild(dbPath).catch(() => {});
		json(req, res, (stale ?? (await rebuild(dbPath))).value);
		return true;
	}
	if (p === "/api/memory/summary") {
		let s: { at: number | null; markdown: string } | null = null;
		try {
			s = summary(dbPath);
		} catch {}
		if (!s) return text(res, 404, "No compaction yet.");
		json(req, res, s);
		return true;
	}
	if (p === "/api/memory/topic" && req.method !== "POST") {
		const topic = topicOf(url.searchParams.get("topic"));
		if (!topic) return text(res, 400, "topic: like me/preferences");
		const row = readTopic(mem(), topic);
		if (!row) return text(res, 404, `No topic ${topic}.`);
		if (url.searchParams.get("raw")) return text(res, 200, stringOf(row.text));
		json(req, res, { topic, text: stringOf(row.text), version: row.id, at: row.at, by: row.by, cites: row.cites });
		return true;
	}
	if ((p === "/api/memory/pin" || p === "/api/memory/topic") && req.method === "POST") {
		let b: Record<string, unknown>;
		try {
			b = JSON.parse(await body(req)) as Record<string, unknown>;
		} catch {
			return text(res, 400, "JSON, please.");
		}
		const topic = topicOf(b?.topic ?? b?.path);
		if (!topic) return text(res, 400, "A topic, like me/preferences.");
		try {
			if (p === "/api/memory/pin") {
				if (typeof b.pinned !== "boolean") return text(res, 400, "pinned: true or false");
				if (b.pinned && !readTopic(mem(), topic)) return text(res, 404, `No topic ${topic}.`);
				const scope = typeof b.scope === "string" && /^room:\d+$/.test(b.scope) ? b.scope : null;
				const changed = pin(topic, b.pinned, scope);
				(cache = undefined), (building = undefined), gen++;
				json(req, res, { path: topic, pinned: b.pinned, changed });
				return true;
			}
			if (typeof b.text !== "string") return text(res, 400, "text: a string");
			const base = typeof b.base === "number" ? b.base : null;
			const r = writeTopic(mem(), { topic, text: b.text, by: "max", base });
			(cache = undefined), (building = undefined), gen++;
			if (r.conflict) {
				res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "changed since you opened it", version: r.version }));
				return true;
			}
			json(req, res, { topic, version: r.version });
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			console.log(`log: memory: ${msg}`);
			text(res, 500, msg);
		}
		return true;
	}
	return false;
}
