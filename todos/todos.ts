// log's todo list: the Todos doc, the todo tool, GET /api/todos/<id> for a todo's modal in the view, and GET /api/todos
// for every open item's live line (liveLines). Whose move (who), due, someday, reviewed and a review gate's review ids;
// touched (when it last changed) is server-held like created.
// The model sends the list; the server keeps each item's times itself, carried over by id: `created`, `done`, and
// `spans` ([startMs, endMs|null] for each stretch it was active), and a `detail` (markdown, carried; dropped with its gate when the gate goes, kept without a gate). A todo's work is declared: its `outcome` (one sentence,
// carried by id like spans), commits with a `Todo: <id>` trailer in any repo, and the user's [todo <id>] messages. What
// happened during its spans (time, other messages and commits) is only a guess, shown apart and faint.
//
// Safety (Sestoft, Little, van der Aalst; LOG.md, the Log design; it was analysis/substrate-reading.md §5 E, G, H). Also server-held and carried by id:
// `error` ({ why, at, attempts }: its worker failed `fails` times, set by events.mjs through withError, cleared when log
// sends it done or an attempt succeeds); a gate's `gateAt` (when it opened; carried while the gate text is unchanged),
// and `parked`. Open gates are capped (GATES: { cap, parkDays }); parked gates
// aren't counted. A write over the cap is kept, and its result
// says so. sweepGates silently parks a gate older than parkDays (7); the Sunday weekly review is the one
// keep/someday/drop asker.
//
// The user's tap, shown at once: `pending` ({ text, at }) is their [todo <id>] word, written by
// /api/send (withPending) the moment they tap, before the Todos thread acts. A todo write keeps it while the item's gate,
// status, next and text are unchanged, and drops it once any of them changes. Left PENDING_MS (30 min) with no change,
// it turns into `unhandled` (same shape, expirePending), so a stuck thread shows; that lasts until the item changes or he
// taps again. A gate with pending no longer waits on the user: out of openGates, gateCount and /api/needs.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { logHome } from "../server/places.ts";
import { DatabaseSync } from "node:sqlite";
import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { MAIN, ORGANS } from "../server/organs.ts";
import { taskTitle } from "../workers/sheet.ts";
import { dataRootOf, HARD_FLAGS, hardEnv, inWritable, stagedGitAsync } from "../workers/safegit.ts";

export const Todos = defineDoc({
	kind: "log.todos",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ items: [] }),
	checkpointWhen: () => true, // each write replaces the whole list
});

const STATUS = ["pending", "active", "done"];
const FIELDS = ["parent", "next", "worker", "gate", "waits"];
// Whose move it is: the user's or log's. An open gate counts as the user's whatever this says.
const WHO = ["max", "log"];
const DUE = /^\d{4}-\d{2}-\d{2}$/;

// A todo's owner: the thread that answers for it, a thread id (number) or "main" for the main
// chat (conversation 1). Others tell the owner; they don't gate or set jobs for it. undefined when not a thread id.
export const ownerOf = (v, main = sharedList.root ?? 1) => {
	if (v === "main" || (v != null && v !== "" && Number(v) === main)) return "main";
	return /^\d+$/.test(String(v ?? "")) ? Number(v) : undefined;
};
// The owner as a conversation id (main chat -> its id), to compare with the thread that acts.
export const ownerId = (o, main = sharedList.root ?? 1) => (o === "main" ? main : o);

// The new list, with each item's times carried over from the old one by id. creator: the conversation writing the list,
// the default owner of an item new to it (no prev, no owner given).
export const merge = (old, incoming, now = Date.now(), creator = undefined) => {
	const before = new Map(old.map((t) => [t.id, t]));
	return incoming.map((t, i) => {
		const id = String(t.id || i + 1);
		const prev = before.get(id);
		const spans = (prev?.spans ?? []).map((s) => [...s]);
		const open = spans.at(-1)?.[1] === null;
		if (t.status === "active" && !open) spans.push([now, null]);
		if (t.status !== "active" && open) spans.at(-1)[1] = now;
		const item = { id, text: t.text, status: t.status };
		for (const f of FIELDS) if (t[f] != null && t[f] !== "") item[f] = String(t[f]);
		// An either-or gate: the answers the user picks between (one button each), in place of the single Approve.
		const choices = Array.isArray(t.choices) ? t.choices.map((c) => String(c).trim()).filter(Boolean) : [];
		if (item.gate && choices.length) item.choices = choices;
		if (WHO.includes(t.who)) item.who = t.who;
		const due = String(t.due ?? "").trim().slice(0, 10);
		if (DUE.test(due)) item.due = due;
		// Someday: kept on the list, folded under Quiet, off the weekly review's "keep" pile.
		// Priority (a star user taps in the modal): kept while open; starred items are never parked, so priority wins over someday.
		// Omitted, it is carried from prev (the model rewriting the list must not drop the user's star); false clears; an explicit someday without priority parks it.
		const star = t.priority === true || (t.priority === undefined && prev?.priority === true && t.someday !== true);
		if (star && t.status !== "done") item.priority = true;
		else if (t.someday === true && t.status !== "done") item.someday = true;
		// The weekly review gate: the ids it asks keep / someday / drop about, one toggle each.
		const review = Array.isArray(t.review) ? t.review.map((r) => String(r).trim()).filter(Boolean) : [];
		if (item.gate && review.length) item.review = review;
		item.created = prev?.created ?? now;
		if (t.status === "done") item.done = prev?.status === "done" && prev.done ? prev.done : now;
		// Owner: kept like the other carried fields; a new item defaults to the thread that wrote it.
		const owner = ownerOf(t.owner) ?? ownerOf(prev?.owner) ?? (prev ? undefined : ownerOf(creator));
		if (owner !== undefined) item.owner = owner;
		const outcome = String(t.outcome ?? "").trim() || prev?.outcome;
		if (outcome) item.outcome = outcome;
		// A detail (markdown): an incoming one is always kept, with or without a gate. Omitted, it is carried like outcome,
		// except when this write removes the gate (prev had one, the item has none): then the gate's detail goes with it.
		const detail = String(t.detail ?? "").trim() || (prev?.gate && !item.gate ? "" : prev?.detail);
		if (detail) item.detail = detail;
		// A re-request after a failed try ({ why, n }): kept with an open gate, carried while the gate text stays, dropped with it.
		if (item.gate && item.status !== "done") {
			const r = t.retry;
			const why = typeof r?.why === "string" ? r.why.trim().slice(0, 160).trim() : "";
			const retry = why && Number.isInteger(r.n) && r.n >= 1 ? { why, n: r.n } : r === null ? undefined : prev?.gate === item.gate ? prev.retry : undefined; // retry: null clears it
			if (retry) item.retry = retry;
		}
		if (spans.length) item.spans = spans;
		// When the weekly review last covered it: true stamps now, a time is kept as sent, absent carries it.
		const reviewed = t.reviewed === true ? now : Number.isFinite(t.reviewed) && t.reviewed > 0 ? t.reviewed : prev?.reviewed;
		if (reviewed) item.reviewed = reviewed;
		// When it last changed (a revision of anything the user sees), for Quiet's "untouched 3+ days".
		item.touched = prev && same(prev, item) ? (prev.touched ?? lastSeen(prev)) : now;
		// Safety fields: an open gate's start (and its parking) last while its text does; #ERR until done.
		if (item.gate && item.status !== "done") {
			const same = prev?.gate === item.gate && prev.gateAt;
			item.gateAt = same ? prev.gateAt : now;
			if (same && prev.parked) item.parked = true;
		}
		if (prev?.error && item.status !== "done") item.error = prev.error;
		// The cost gate (costGates): costAlertAt is server-held and never cleared, so the $100 gate opens once; a cap
		// (dollars, from the user's "Cap at $N") is sent by the Todos thread and carried until it gates; 0 clears it. The
		// gate's own mark and choices are carried while its text is, so a write that echoes the gate keeps its buttons.
		if (prev?.costAlertAt) item.costAlertAt = prev.costAlertAt;
		const cap = t.cap === 0 ? undefined : Number(t.cap) > 0 ? Number(t.cap) : prev?.cap;
		if (cap && item.status !== "done") item.cap = cap;
		if (item.gate && prev?.costGate && prev.gate === item.gate) {
			item.costGate = true;
			if (!item.choices && prev.choices) item.choices = prev.choices;
		}
		// The user's tap: kept while the Todos thread hasn't touched the item, dropped once it has.
		if (prev && unchanged(prev, item))
			for (const k of ["pending", "unhandled"]) if (prev[k]) item[k] = prev[k];
		return item;
	});
};

// ---- Naming a todo in a message ----
// The ids of todos on the list that a message names: "todo <id>", "Todo: <id>" or "[todo <id>]", an explicit id first.
// Only ids that exist count, so ordinary prose ("the todo list") names nothing.
export const namedTodos = (text, items, explicit) => {
	const ids = new Set((items ?? []).map((t) => t.id));
	const out = [];
	const add = (id) => ids.has(id) && !out.includes(id) && out.push(id);
	if (explicit != null && String(explicit).trim()) add(String(explicit).trim());
	for (const m of String(text ?? "").matchAll(/\btodo:?\s+\[?([A-Za-z0-9][\w.-]*)\]?/gi)) add(m[1]) || add(m[1].replace(/[.-]+$/, ""));
	return out;
};
const hhmm = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
// The one-line current state of a todo, read from the list at delivery time: what a tell or a flag naming it ends with.
// ownerName(owner): the owner's name (a thread's, "the main chat"); none when it has no owner.
export const todoLine = (t, ownerName = (o) => String(o)) =>
	`[todo ${t.id} now: ${t.status} · next: ${t.next || "none"} · worker: ${t.worker || "none"} · gate: ${t.gate ? "yes" : "no"} · owner: ${t.owner !== undefined ? ownerName(t.owner) : "none"} · touched ${hhmm(t.touched ?? lastSeen(t))}]`;

// ---- Whose move, due dates and the live line ----

// The latest time an item shows a sign of life of its own: touched, created, done, its spans' edges.
export const lastSeen = (t) => Math.max(t.touched ?? 0, t.created ?? 0, t.done ?? 0, ...(t.spans ?? []).flat().filter((x) => x != null));
// Today's date, local, as YYYY-MM-DD (a due date is a local day).
export const localDay = (ms = Date.now()) => {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
// Open items whose due day has passed (the menu bar's /api/needs counts them).
export const overdueOf = (items, now = Date.now()) => items.filter((t) => t.due && t.status !== "done" && t.due < localDay(now));

// The live line of each open item that is active or has a job: from the latest job record whose todo is the item's id
// (or, for an item naming a worker, whose name is that worker). A job counts as live while it isn't closed and has
// shown activity (an event, its start) in the last STALE_MS; otherwise the line reads "no worker · quiet <age>", the
// age from the latest of the job's activity and the item's own (lastSeen).
export const STALE_MS = 30 * 60_000;
const jobSeen = (j) => Math.max(j.set ?? 0, j.start ?? 0, j.end ?? 0, j.closed ?? 0, ...(j.events ?? []).map((e) => e.at ?? 0), ...(j.runs ?? []).flatMap((r) => [r.start ?? 0, r.end ?? 0]));
// shortModel("anthropic/claude-sonnet-5-5") -> "Sonnet": the model's family for a holdup line; a clean fallback otherwise.
export const shortModel = (m) => {
	if (typeof m !== "string" || !m.trim() || m === "default") return undefined;
	const raw = m.trim().replace(/^[a-z0-9-]+\//i, "").replace(/^claude-/i, "");
	const fam = raw.match(/sonnet|haiku|opus|neon|fable/i)?.[0];
	if (fam) return fam[0].toUpperCase() + fam.slice(1).toLowerCase();
	const clean = raw.replace(/[-_.]?v?\d+([-_.]\d+)*/g, "").replace(/[-_]+/g, " ").trim();
	return clean ? clean[0].toUpperCase() + clean.slice(1) : undefined;
};
const isChecker = (j) => !!j.checks || j.role === "checker" || /^CHECK-/i.test(j.name ?? "");
const isFailedJob = (j) => j.outcome === "FAILED" || j.outcome === "#CYCLE";
// opts: { stuck?: (block) => stuck record, pendingRestart?: { since, landed, todos? } }. Each entry keeps the old fields
// (live, cel, block, doing, outcome, at, since) and adds the holdup's: `state` (first match wins: failed, tap, blocked,
// restart, restarting, checking, running, waiting, idle) and what that state reads from the records (why, tries, model,
// builderDoneAt, queuedCheck, waits, landed). Computed from the records only; web/src/lib/holdup.ts words it.
export const liveLines = (items, jobs, now = Date.now(), title = () => undefined, opts = {}) => {
	const out = {};
	const pr = opts.pendingRestart;
	for (const t of items) {
		if (t.status === "done") continue;
		// The latest one running (a builder rather than its checker waiting on it), else the latest.
		const mine = jobs.filter((x) => x.todo === t.id || (t.worker && x.name === t.worker));
		const j = mine.findLast((x) => !x.closed && x.outcome === "running") ?? mine.at(-1);
		const last = mine.at(-1);
		const fresh = !!j && !j.closed && now - jobSeen(j) < STALE_MS;
		const at = Math.max(lastSeen(t), j ? jobSeen(j) : 0);
		const base = fresh
			? { live: true, cel: j.addr, block: j.block, doing: (j.brief && title(j.brief)) || j.name, outcome: j.outcome, at: jobSeen(j), since: j.start ?? j.set }
			: { live: false, at, ...(j && { cel: j.addr, block: j.block, outcome: j.outcome }) };
		const model = shortModel(j?.model);
		const failedJob = last && isFailedJob(last) && !(fresh && !isFailedJob(j)) ? last : undefined;
		const stuck = j && !j.closed ? (j.stuck ?? opts.stuck?.(j.block)) : undefined;
		let e;
		if (t.error || failedJob) {
			const fails = t.error?.attempts?.length ?? mine.filter(isFailedJob).length;
			e = { ...base, state: "failed", why: t.error?.why ?? failedJob?.result, at: t.error?.at ?? failedJob?.end ?? (failedJob ? jobSeen(failedJob) : at), ...(fails > 1 && { tries: fails }), ...(failedJob && { cel: failedJob.addr, block: failedJob.block }) };
		} else if (t.gate && !t.pending && !t.parked) e = { ...base, state: "tap", at: t.gateAt ?? lastSeen(t) };
		else if (j && !j.closed && (stuck || j.outcome === "blocked")) e = { ...base, state: "blocked", live: true, why: stuck?.why ?? stuck?.text ?? j.result, at: stuck?.at ?? jobSeen(j) };
		else if (pr && (!pr.todos || pr.todos.includes(t.id))) e = { ...base, state: "restart", since: pr.since, landed: pr.landed };
		else if (j && !j.closed && j.outcome === "stopped") e = { ...base, state: "restarting", live: false, at: jobSeen(j) };
		else if (fresh && isChecker(j)) {
			const builderDoneAt = mine.findLast((x) => !isChecker(x) && x.outcome === "DONE")?.end;
			e = { ...base, state: "checking", ...(model && { model }), ...(builderDoneAt && { builderDoneAt }) };
		} else if (fresh) e = { ...base, state: "running", ...(model && { model }), ...(mine.some((x) => isChecker(x) && (x.outcome === "waiting" || x.outcome === "queued")) && { queuedCheck: true }) };
		else if (t.waits) e = { ...base, state: "waiting", waits: t.waits, live: false };
		else if (j || t.status === "active") e = { ...base, state: "idle", live: false };
		else continue;
		out[t.id] = e;
	}
	return out;
};

// ---- the user's tap (pending), #ERR, gate cap and time-outs ----

const unchanged = (a, b) => ["gate", "status", "next", "text"].every((k) => (a[k] ?? "") === (b[k] ?? ""));
export const PENDING_MS = Number(process.env.REXCEL_PENDING_MS) || 30 * 60_000;
// The list with id's pending set to { text, at } (a new tap replaces the last, and clears a "not handled"). Only a tap
// counts: text that is not one of the todo's current choices (exact, trimmed; "Approve" when it has none, as the modal's
// button) is talk, and leaves the item as it was.
// extra: words that count as a tap besides the gate's own (a request gate's "Not now", which the view sends as text).
export const withPending = (items, id, text, now = Date.now(), extra = []) =>
	items.map((t) => {
		if (t.id !== id) return t;
		text = String(text ?? "").trim();
		const own = t.choices?.length ? t.choices : ["Approve"];
		// "approved" is what the plain Approve button says (sent via /api/send); it counts as the gate's Approve.
		if (![...own, ...extra].includes(text) && !(text === "approved" && own.some((c) => /^approve$/i.test(c)))) return t;
		const { unhandled: _, ...rest } = t;
		return { ...rest, pending: { text, at: now } };
	});
// The list with id's priority star on or off (the user's tap in the modal). On unparks someday. A missing or done item: unchanged.
// Returns { items, changed, prev, item, wasSomeday }.
export const withPriority = (items, id, on, now = Date.now()) => {
	const prev = items.find((t) => t.id === id);
	if (!prev || prev.status === "done") return { items, changed: false };
	const { priority: _p, someday: _s, ...rest } = prev;
	const item = on ? { ...rest, priority: true, touched: now } : { ...rest, ...(prev.someday && { someday: true }), touched: now };
	return { items: items.map((t) => (t.id === id ? item : t)), changed: true, prev, item, wasSomeday: !!prev.someday };
};
// Pending taps older than ms turn into unhandled ("not handled").
export const expirePending = (items, now = Date.now(), ms = PENDING_MS) => {
	let changed = false;
	const next = items.map((t) => {
		if (!t.pending || now - t.pending.at < ms) return t;
		changed = true;
		const { pending, ...rest } = t;
		return { ...rest, unhandled: pending };
	});
	return { items: changed ? next : items, changed };
};

export const HOME = logHome();
export const GATES = { cap: 8, parkDays: 7 };
export const gateConfig = () => ({ ...GATES });
// Open gates that wait on the user (the menu bar's), not parked ones, nor ones they have just answered (pending).
export const openGates = (items) => items.filter((t) => t.gate && t.status !== "done" && !t.parked && !t.pending);
// The count the cap is about: open gates, one each.
export const gateCount = (items) => openGates(items).length;
// The list with id's error set (an object) or cleared (undefined).
export const withError = (items, id, error) =>
	items.map((t) => {
		if (t.id !== id) return t;
		const { error: _, ...rest } = t;
		return error && t.status !== "done" ? { ...rest, error } : rest;
	});
// Gates older than parkDays are parked, silently. A gate from before gateAt existed starts now.
export const sweepGates = (items, now = Date.now(), cfg = GATES) => {
	let changed = false;
	const next = items.map((t) => {
		if (!t.gate || t.status === "done") return t;
		const u = { ...t };
		if (!u.gateAt) u.gateAt = now;
		if ((now - u.gateAt) / 86_400_000 > cfg.parkDays) u.parked = true;
		if (JSON.stringify(u) !== JSON.stringify(t)) changed = true;
		return u;
	});
	return { items: changed ? next : items, changed };
};
// Gates the user closed per day over the last 7 days, from the todo tool's history (each call's list, in log.sqlite): an
// open gate whose id has no open gate in the next list was closed then.
export const closedPerDay = (dbPath, now = Date.now()) => {
	let db;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const rows = db
			.prepare(
				`SELECT json_extract(record, '$.model[0].timestamp') AS at, json_extract(j.value, '$.arguments') AS args
				 FROM entries, json_each(json_extract(record, '$.model[0].content')) j
				 WHERE json_extract(record, '$.model[0].role') = 'assistant' AND json_extract(j.value, '$.type') = 'toolCall'
				   AND json_extract(j.value, '$.name') = 'todo' AND json_extract(record, '$.model[0].timestamp') >= ? ORDER BY at`,
			)
			.all(now - 14 * 86_400_000);
		const from = now - 7 * 86_400_000;
		let open = new Set();
		let closed = 0;
		for (const r of rows) {
			let items;
			try {
				items = JSON.parse(r.args).items ?? [];
			} catch {
				continue;
			}
			const next = new Set(items.filter((t) => t.gate && t.status !== "done").map((t) => String(t.id)));
			if (r.at >= from) for (const id of open) if (!next.has(id)) closed++;
			open = next;
		}
		return Math.round((closed / 7) * 10) / 10;
	} catch {
		return undefined;
	} finally {
		db?.close();
	}
};

// Threads that keep the user's one list (the main chat's) rather than a list of their own: the Todos memo thread, which
// runs the daily todo note, and the Workers thread. log.mjs fills it.
export const sharedList = { root: undefined, threads: new Set(), ids: () => new Set(), ownedBy: (_id) => new Set() };
export const listOwner = (id) => (sharedList.root !== undefined && sharedList.threads.has(id) ? sharedList.root : id);
// Any other thread's todo tool keeps that thread's own small plan. A write from such a thread that carries the user's list
// (3 or more of its ids) would go to a private copy no one sees; refuse it and point at the Todos thread instead.
const privatePlan = (conversationId) => sharedList.root !== undefined && conversationId !== sharedList.root && !sharedList.threads.has(conversationId);
export const strayCopy = (conversationId, items) => {
	if (!privatePlan(conversationId)) return [];
	const shared = sharedList.ids();
	return (items ?? []).map((t) => String(t?.id ?? "")).filter((id) => shared.has(id));
};
// A gate or a move of the user's written to a private plan is never seen: neither the Todos view nor /api/needs reads
// private plans (APlang thread). Refuse it; the ids that carry one.
export const strayGates = (conversationId, items) =>
	!privatePlan(conversationId) ? [] : (items ?? []).filter((t) => String(t?.gate ?? "").trim() || t?.who === "max").map((t) => String(t?.id ?? t?.text ?? ""));

// A todo list as the tool answers it: the changed items first, then the open ones, then a count of the done ones left out
// (all = true shows every item as the whole list). Dropped ids (changed but gone) are named in one line.
const renderList = (items, changed, all) => {
	const mark = { pending: "[ ]", active: "[>]", done: "[x]" };
	const line = (t) => `${mark[t.status]} ${t.id}. ${t.text}${t.who === "max" ? " (the user's)" : ""}${t.due ? ` (due ${t.due})` : ""}${t.priority ? " (priority)" : ""}${t.someday ? " (someday)" : ""}${t.cap ? ` (cap $${t.cap})` : ""}${t.waits ? ` (waits on ${t.waits})` : ""}${t.retry ? ` (try ${t.retry.n}: ${t.retry.why})` : ""}${t.gate ? ` (gate: ${t.gate}${t.choices ? `: ${t.choices.join(" / ")}` : ""})` : ""}`;
	if (all) return items.map(line).join("\n") || "Todo list cleared.";
	const ids = new Set(changed);
	const byId = new Map(items.map((t) => [t.id, t]));
	const head = changed.filter((id) => byId.has(id)).map((id) => line(byId.get(id)));
	const gone = changed.filter((id) => !byId.has(id));
	const open = items.filter((t) => t.status !== "done" && !ids.has(t.id)).map(line);
	const hidden = items.filter((t) => t.status === "done" && !ids.has(t.id)).length;
	const parts = [];
	if (head.length) parts.push(`changed:\n${head.join("\n")}`);
	if (gone.length) parts.push(`dropped: ${gone.join(", ")}`);
	// A write answers with what it changed; the open list only on a bare read, so each write isn't a copy of the list.
	if (open.length) parts.push(changed.length ? `${open.length} other open items not shown` : open.join("\n"));
	if (hidden) parts.push(`${hidden} done items not shown`);
	return parts.join("\n") || "Todo list cleared.";
};
export const todoTool = defineTool({
	name: "todo",
	description:
		"Change your todo list, which people see at the top of the log. Prefer patches: set: [{id, ...fields}] and drop: [ids] change only what they name. " +
		"With items (the whole list, in order, keeping ids) an open item you leave out is removed, but done items you leave out are kept; remove one with drop. " +
		"A write answers with the changed items; a bare call lists the open ones and a count of the done (done: true shows them all). Mark items active while you work on them and done when finished. Optional per item: parent (id of the todo " +
		"it is part of), next (the next step, short), worker (the worker's name when a worker cel does it), gate (what you " +
		"wait on the user to approve), owner (the thread that answers for it: a thread id or \"main\"; a new item defaults to your own thread; others tell the owner, and flags naming the todo go to it), choices (with a gate that is a choice rather than a yes, the answers they pick between, " +
		"e.g. [\"Keep\", \"Discard\"]; each becomes a button), detail (with every gate; also allowed without a gate, for a plan or steps the user should see on the todo: markdown the user can open for context: what is decided and why now, " +
		"each choice in plain words and where it leads, your pick and why, where to read more; kept until you send a new one), outcome (when it is done or has made real progress: one plain " +
		"sentence saying what was done and where, e.g. \"Gates get one button per choice; live in 3c20702.\"; kept until you " +
		"send a new one), who (whose move it is: \"max\" when the next step is the user's own hands, " +
			"e.g. booking flights or making a token; \"log\" when log or a worker holds it; an open gate counts as the user's anyway), due (a date it must be done by, " +
			"YYYY-MM-DD; shown as \"by Sun Nov 15 · 2 days\", red once passed), someday (true: kept but parked out of the way, folded under Quiet), priority (true: the user starred it; floats to the top; the user's tap only, keep it as it is), reviewed " +
			"(true when the weekly review has just covered it: the server stamps the time, and the item stays off the next review for 7 days), review (on " +
			"the weekly review gate only: the ids it asks about; the user answers keep / someday / drop for each and one message comes back, " +
			"\"[todo <gate id>] <id>: keep; <id>: drop; ...\"), cap (dollars: when the user answers a cost gate \"Cap at $N\", send cap: N with the gate " +
			"removed; the server gates again when the todo's cost reaches it; 0 clears it). The server itself opens a cost gate, \"Still worth it?\" " +
			"with choices Keep going / Cap at $N / Stop, the first time a todo's cost (its jobs and its parts') reaches $100: on Keep going, remove the " +
			"gate; on Cap, remove it and send cap; on Stop, stop its work and close it with an outcome saying so.Commits for a todo end with a trailer line \"Todo: <id>\". The user steers a todo with messages starting [todo <id>]. Send an empty list to clear it. " +
		"An item the server marked with error (#ERR: its worker failed again and again) should become a gate with choices like [\"Retry\", \"Rewrite the brief\", \"Drop\"]. " +
		"Use it for work of three or more steps. " +
		"Another thread may write this list too: each result ends with the list's revision; pass it back as base on your next " +
		"write. If someone changed an item since your base, the write is refused and names the items: read the list again " +
		"and resend. Leaving out an item's gate removes it; the result says so (gate removed on <id>). " +
		"To change a few items, prefer set: [{id, ...fields}] (instead of items): it changes only the fields given on the items named (null removes a field; " +
		"an unknown id is added at the end and needs text and status), and drop: [ids] removes items. With set, base is optional and refuses only if a named item changed since.",
	parameters: {
		type: "object",
		properties: {
			set: { type: "array", description: "Patch: [{id, ...fields}]; only the named items and fields change; null removes a field", items: { type: "object", required: ["id"] } },
			drop: { type: "array", items: { type: "string" }, description: "Ids of items to remove" },
			done: { type: "boolean", description: "true: show done items too (a write or a bare read lists open items and what changed)" },
			base: { type: "number", description: "The revision your copy of the list is from (the last todo result's \"revision N\")" },
			items: {
				type: "array",
				items: {
					type: "object",
					required: ["text", "status"],
					properties: {
						id: { type: "string", description: "Keep an item's id across updates" },
						text: { type: "string" },
						status: { anyOf: STATUS.map((s) => ({ type: "string", const: s })) },
						parent: { type: "string" },
						next: { type: "string" },
						worker: { type: "string" },
						gate: { type: "string" },
						waits: { type: "string", description: "id of another todo this one waits on; the stall timer skips it while that todo is open" },
						retry: {
							anyOf: [
								{ type: "object", properties: { why: { type: "string" }, n: { type: "integer" } }, required: ["why", "n"] },
								{ type: "null" },
							],
							description: "a re-request after a failed try: n = which try this is, why = what went wrong last time (one short line, e.g. 'bench failed: chat-parity 54/56'). Set retry only after a refused, failed or spent approval; send retry: null to clear a stale one. A request superseded by our own choice is not a retry: keep n as is, or drop retry.",
						},
						choices: { type: "array", items: { type: "string" } },
						outcome: { type: "string" },
						detail: { type: "string" },
						who: { anyOf: WHO.map((w) => ({ type: "string", const: w })) },
						due: { type: "string", description: "YYYY-MM-DD" },
						someday: { type: "boolean" },
						priority: { type: "boolean", description: "true: the user starred this as high priority (floats to Today / top of Log's move; cleared when done)" },
						reviewed: { type: "boolean", description: "true: the weekly review covered it just now" },
						review: { type: "array", items: { type: "string" }, description: "On the weekly review gate: the ids it asks keep / someday / drop about" },
						owner: { type: "string", description: "The thread that answers for this todo: a thread id, or \"main\" for the main chat. Defaults to the thread that creates it. Tell the owner; don't gate or set jobs for a todo you don't own." },
						cap: { type: "number", description: "Dollars: after the user's \"Cap at $N\" on a cost gate, N; 0 clears it" },
					},
				},
			},
		},
	},
	replay: "safe",
	execute: async (args, api, context) => {
		const patch = args.items == null && (args.set || args.drop);
		// Any other thread that owns todos on the user's list edits those, and only those, in place (set / drop by id).
		const owner = privatePlan(api.conversationId) && sharedList.ownedBy(api.conversationId);
		if (owner) {
			const named = [...(args.set ?? []).map((t) => String(t?.id ?? "")), ...(args.drop ?? []).map(String)];
			const not = named.filter((id) => !owner.has(id));
			if (args.items != null || not.length)
				return { output: [{ type: "text", text: `Refused: this thread changes only the todos it owns on the user's list (${[...owner].join(", ") || "none"}), by set or drop. ${not.length ? `${not.join(", ")} ${not.length > 1 ? "aren't" : "isn't"} yours: tell the owner, or ask Todos (16694) for a new one.` : "Send set: [{id, ...fields}]."}` }] };
		}
		const listOf = () => (owner ? sharedList.root : listOwner(api.conversationId));
		if (args.items == null && !patch) {
			if (args.base != null) return { output: [{ type: "text", text: "Refused: send items (the whole list), or set / drop." }] };
			// A bare call reads: the open items, a count of the done ones, the revision.
			let cur = [];
			let crev = 0;
			await api.commit(async (tx) => {
				const doc = await tx.doc(Todos, listOf());
				cur = JSON.parse(JSON.stringify(doc.items ?? [])).filter((t) => !owner || owner.has(t.id));
				crev = doc.rev ?? 0;
			}, context);
			return { output: [{ type: "text", text: `${renderList(cur, [], args.done)}\nrevision ${crev}` }] };
		}
		const sets = patch ? (args.set ?? []) : [];
		const drops = new Set((args.drop ?? []).map(String));
		const touchedItems = patch ? sets : args.items;
		const stray = owner ? [] : strayCopy(api.conversationId, touchedItems);
		if (stray.length >= 3)
			return {
				output: [{ type: "text", text: `Refused: this thread's todo tool keeps only its own plan, not the user's list (${stray.slice(0, 5).join(", ")}${stray.length > 5 ? ", ..." : ""} are their). To change their list, tell the Todos thread: artifact tell {id: 16694, text}.` }],
			};
		if (!owner && strayGates(api.conversationId, touchedItems).length)
			return {
				output: [{ type: "text", text: `Refused: gates and the user's moves go on the user's list, which this thread can't write. Tell the Todos thread: artifact tell {id: ${ORGANS.todos ?? MAIN}, text}, with the gate, choices and detail, and it adds it.` }],
			};
		let items = [];
		let changed = [];
		let before = 0;
		let rev = 0;
		let stale = [];
		let gone = [];
		let bad;
		await api.commit(async (tx) => {
			const doc = await tx.doc(Todos, listOf());
			const old = doc.items ?? [];
			let next;
			let named;
			if (patch) {
				// Only the named items change: each is its old self plus the fields given (null removes one), merged alone.
				const byId = new Map(old.map((t) => [t.id, t]));
				named = new Set([...sets.map((p) => String(p.id)), ...drops]);
				const built = [];
				for (const p of sets) {
					const id = String(p.id);
					const { id: _id, ...fields } = p;
					const item = { ...(byId.get(id) ?? {}), ...fields, id };
					for (const k of Object.keys(item)) if (item[k] === null) delete item[k];
					if (!byId.has(id) && (!String(item.text ?? "").trim() || !item.status)) return void (bad = id);
					built.push(item);
				}
				const done = new Map(merge(old, built, Date.now(), api.conversationId).map((t) => [t.id, t]));
				next = old.filter((t) => !drops.has(t.id)).map((t) => done.get(t.id) ?? t);
				for (const [id, t] of done) if (!byId.has(id)) next.push(t);
			} else {
				next = merge(old, args.items, Date.now(), api.conversationId);
				// Done items left out of a whole-list write are kept (a shorter answer hides them), unless named in drop.
				const sent = new Set(next.map((t) => t.id));
				for (const t of old) if (t.status === "done" && !sent.has(t.id) && !drops.has(t.id)) next.push(t);
			}
			rev = doc.rev ?? 0;
			stale = staleIds(doc, next, args.base).filter((id) => !named || named.has(id));
			if (stale.length) return;
			before = gateCount(old);
			gone = JSON.parse(JSON.stringify(droppedGates(old, next))); // plain copies: these are overlay items, unusable after the commit settles
			const revs = { ...(doc.revs ?? {}) };
			rev += 1;
			changed = changedIds(old, next);
			for (const id of changed) revs[id] = rev;
			// Keep the last 200 revisions' worth; an older base than that is refused only by rev, never wrongly passed.
			for (const id of Object.keys(revs)) if (revs[id] <= rev - 200) delete revs[id];
			doc.items = next;
			items = JSON.parse(JSON.stringify(next)); // plain copies: next holds overlay items, unusable after the commit settles
			doc.rev = rev;
			doc.revs = revs;
		}, context);
		if (bad) return { output: [{ type: "text", text: `Refused: ${bad} is not on the list; a new item needs text and status.` }] };
		if (stale.length)
			return {
				output: [{ type: "text", text: `Refused: the list is at revision ${rev}, your copy is from ${args.base}, and since then ${stale.join(", ")} changed. Read the list again and send it with base ${rev}.` }],
			};
		// Over the cap the write still stands; the result says so (Little: more open gates only means longer waits).
		const { cap } = gateConfig();
		const count = gateCount(items);
		const list = renderList(owner ? items.filter((t) => owner.has(t.id) || changed.includes(t.id)) : items, changed, args.done);
		const over = count > cap && count > before ? `\nover the gate cap (${count}/${cap}): fold new questions into an existing gate` : "";
		const removed = gone.map((t) => `\ngate removed on ${t.id}: ${t.gate}`).join("");
		return { output: [{ type: "text", text: (list || "Todo list cleared.") + over + removed + `\nrevision ${rev}` }] };
	},
});

// ---- Two writers, one list ----
// The main chat and the Todos thread each send the whole list. The doc keeps its own revision, `rev` (bumped by each
// todo write), and `revs` ({ id: rev it last changed or was dropped at }); durable keeps only the latest revision, so
// this is what says what changed since a writer's copy. A write with `base` older than rev that changes or drops an
// item changed since base is refused; a write without base goes through as before.
const SHOWN = ["owner", "text", "status", "parent", "next", "worker", "gate", "choices", "outcome", "detail", "who", "due", "someday", "priority", "review", "reviewed", "cap", "waits", "retry"];
const same = (a, b) => (!a && !b) || (a && b && SHOWN.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null)));
// Ids whose item differs between two lists (changed, added or dropped).
const changedIds = (old, next) => {
	const a = new Map(old.map((t) => [t.id, t]));
	const b = new Map(next.map((t) => [t.id, t]));
	return [...new Set([...a.keys(), ...b.keys()])].filter((id) => !same(a.get(id), b.get(id)));
};
// The ids a write from base would overwrite: changed since base, and this write makes them differ from now.
export const staleIds = (doc, next, base) => {
	if (base == null || !(Number(base) < (doc.rev ?? 0))) return [];
	const since = new Set(Object.entries(doc.revs ?? {}).filter(([, r]) => r > Number(base)).map(([id]) => id));
	return changedIds(doc.items ?? [], next).filter((id) => since.has(id));
};
// Open gates a write takes away (the item kept but its gate gone, or the item dropped), for the result to name.
export const droppedGates = (old, next) => {
	const after = new Map(next.map((t) => [t.id, t]));
	return old.filter((t) => t.gate && t.status !== "done" && !after.get(t.id)?.gate && after.get(t.id)?.status !== "done");
};

// ---- GET /api/todos/<id> ----

// Every repo log works in: each git repo directly under ~/Code.
const repos = () => {
	const under = (dir) => {
		try {
			return readdirSync(dir).sort().map((n) => `${dir}/${n}`);
		} catch {
			return [];
		}
	};
	// One entry per real repo: a symlinked name resolves to the repo it points at and is kept once.
	const seen = new Set();
	return under(`${homedir()}/Code`)
		.filter((d) => existsSync(`${d}/.git`))
		.filter((d) => {
			let real = d;
			try {
				real = realpathSync(d);
			} catch {}
			return !seen.has(real) && seen.add(real);
		});
};
// Hardened. On a data repo
// (~/Artifacts: the log shell writes the tree) only through stagedGitAsync (its own .git over a Mac-only staging tree;
// these calls read history only, so nothing is copied); any other folder a container writes gets no git (skipped, as a
// failed git). The rest (~/Code/*) is read-only to every container.
const route = (cwd) => {
	const d = dataRootOf(cwd);
	if (d && d.rel === "") return { data: d.root };
	return d || inWritable(cwd) ? { no: true } : {};
};
const run = async (cwd, args, maxBuffer) => {
	const r = route(cwd);
	if (r.no) return { ok: false, out: "" };
	if (r.data) {
		const s = await stagedGitAsync(r.data, args, { timeout: 5000, maxBuffer });
		return { ok: s.status === 0, out: s.status === 0 ? s.stdout : "" };
	}
	return new Promise((resolve) =>
		execFile("git", [...HARD_FLAGS, "-C", cwd, ...args], { timeout: 5000, maxBuffer, env: hardEnv() }, (e, out) => resolve({ ok: !e, out: e ? "" : out })),
	);
};
const gitOk = async (cwd, args) => (await run(cwd, args, 1 << 20)).ok;
const git = async (cwd, args) => (await run(cwd, args, 4 << 20)).out;

// Commits in a repo (git log args): short hash, time, subject, Todo: trailer values and the files they touched.
const commits = async (repo, args) => {
	const out = await git(repo, ["log", "--all", ...args, "--format=%x1e%h%x1f%ct%x1f%s%x1f%(trailers:key=Todo,valueonly,separator=%x2c)", "--name-only"]);
	return out
		.split("\x1e")
		.filter((s) => s.trim())
		.map((s) => {
			const [head, ...files] = s.split("\n");
			const [hash, ct, subject, todo = ""] = head.split("\x1f");
			const todos = todo.split(/[\s,]+/).filter(Boolean);
			return { repo: repo.replace(homedir(), "~"), hash, at: Number(ct) * 1000, subject, todos, files: files.filter(Boolean).slice(0, 8) };
		});
};
// Commits that share a subject within one repo are one change (`git log --all` also finds unlanded worktree branches
// and cherry-picks): one entry, the copy reachable from main (else the newest), copies: n, landed: whether any copy is.
const mainOf = async (repo) => {
	for (const b of ["main", "master"]) if (await gitOk(repo, ["rev-parse", "--verify", "-q", b])) return b;
	return "HEAD";
};
const collapse = async (list) => {
	const groups = new Map();
	for (const c of list) {
		const k = `${c.repo}\x1f${c.subject}`;
		(groups.get(k) ?? groups.set(k, []).get(k)).push(c);
	}
	const mains = new Map();
	const out = [];
	for (const g of groups.values()) {
		const repo = g[0].repo.replace(/^~/, homedir());
		if (!mains.has(repo)) mains.set(repo, mainOf(repo));
		const main = await mains.get(repo);
		const on = await Promise.all(g.map((c) => gitOk(repo, ["merge-base", "--is-ancestor", c.hash, main])));
		const i = on.indexOf(true);
		const keep = i >= 0 ? g[i] : g.reduce((a, b) => (b.at > a.at ? b : a));
		out.push({ ...keep, copies: g.length, landed: i >= 0 });
	}
	return out;
};
// The commits that name this todo in a Todo: trailer (several ids allowed, by comma or space), across every repo.
const declared = async (id, rs) => {
	const all = await Promise.all(rs.map((r) => commits(r, ["-i", "--grep=^Todo:"])));
	return all.flat().filter((c) => c.todos.includes(id));
};

// opts: { stuck: (block) => stuck record (optional), todos: () => items, messages: () => view messages, threadMessages: () => (or a promise of) the Todos thread's view messages, dbPath, jobs: () => job records (jobs.mjs) }
export const todoView = ({ todos, messages, threadMessages = () => [], dbPath, jobs = () => [], stuck, home = HOME }) => {
	// Work tied to the todo, not to the hours it was active: the assistant turns that answer its own [todo <id>] messages
	// (up to the next user, event or third message) and its jobs' usage.cost. No tied work: no cost (not $0.00).
	const tied = (all, tag, id) => {
		let turns = 0;
		let cost = 0;
		let has = false;
		let answering = false;
		for (const m of all) {
			if (m.role === "assistant") {
				if (!answering) continue;
				turns++;
				if (m.cost > 0) (cost += m.cost), (has = true);
			} else answering = m.role === "user" && tag.test(m.text ?? "");
		}
		let steps = turns;
		for (const j of jobs())
			if (j.todo === id && j.usage?.cost !== undefined) (cost += j.usage.cost), (has = true), steps++;
		return { ...(has && { cost }), steps };
	};
	// The todo's worker: its latest job record (events.mjs) by the worker's name, else by the todo's id.
	const worker = (name, id) => {
		const j = jobs().findLast((x) => (name && x.name === name) || x.todo === id);
		if (!j) return name ? { name } : undefined;
		return { name: j.name, block: j.block, at: j.start ?? j.set, task: j.brief, job: j.id, outcome: j.outcome, ...(j.usage?.cost !== undefined && { cost: j.usage.cost }) };
	};
	const detail = async (id) => {
		const list = todos();
		const t = list.find((x) => x.id === id);
		if (!t) return undefined;
		const now = Date.now();
		const spans = t.spans ?? [];
		const w = worker(t.worker, id);
		const tag = new RegExp(`^\\[todo ${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`, "i");
		const brief = (m) => ({ id: m.id, role: m.role, at: m.at, text: (m.text ?? "").slice(0, 280) });
		const all = messages();
		// Declared: the user's [todo <id>] messages (a gate's answer among them) and the commits with its Todo: trailer.
		//  they go to the Todos thread, so both sources are read: merged, the same text within 2 s once, oldest first.
		const mine_ = (list) => list.filter((m) => m.role === "user" && tag.test(m.text ?? ""));
		const said = [...mine_(all), ...mine_(await Promise.resolve(threadMessages()).catch(() => []))]
			.sort((x, y) => (x.at ?? 0) - (y.at ?? 0))
			.filter((m, i, a) => !a.slice(0, i).some((o) => o.text === m.text && Math.abs((o.at ?? 0) - (m.at ?? 0)) <= 2000))
			.slice(-40)
			.map(brief);
		const rs = repos(); // read once per request
		const raw = await declared(id, rs);
		const mine = (await collapse(raw)).sort((x, y) => y.at - x.at);
		// The jobs: records of this todo's and its parts' (all the way down), newest first.
		const ids = new Set([id]);
		for (let grew = true; grew; ) {
			grew = false;
			for (const x of list) if (x.parent && ids.has(x.parent) && !ids.has(x.id)) ids.add(x.id), (grew = true);
		}
		const jobList = jobs()
			.filter((j) => ids.has(j.todo))
			.map((j) => ({ id: j.id, cel: j.addr, brief: j.brief ? String(j.brief).split("/").pop() : undefined, start: j.start ?? j.set, end: j.end, outcome: j.outcome, result: j.result, verdict: j.verdict }))
			.sort((x, y) => (y.start ?? 0) - (x.start ?? 0));
		return {
			todo: t,
			messages: said,
			jobs: jobList,
			commits: mine.slice(0, 30),
			around: { time: spans.reduce((n, [a, b]) => n + ((b ?? now) - a), 0), ...tied(all, tag, id) }, // cost and steps of its own work
			worker: w,
			children: list.filter((x) => x.parent === id).map(({ id, text, status }) => ({ id, text, status })),
		};
	};
	return {
		detail,
		handle: async (req, res, url, { json }) => {
			// GET /api/todos: each open item's live line (liveLines), for the list.
			if (url.pathname === "/api/todos" && req.method === "GET") {
				return json(req, res, { live: liveLines(todos(), jobs(), Date.now(), taskTitle, { stuck }) }), true;
			}
			const m = url.pathname.match(/^\/api\/todos\/([^/]+)$/);
			if (!m || req.method !== "GET") return false;
			const d = await detail(decodeURIComponent(m[1]));
			if (!d) res.writeHead(404).end();
			else json(req, res, d);
			return true;
		},
	};
};
