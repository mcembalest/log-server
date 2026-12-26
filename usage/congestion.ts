// Compact congestion read model over active/undelivered runs (server/runs.ts ACTIVE_RUN_WHERE)
// and queued inter-thread asks (log_state 'mail'), shared by Usage, Explorer, and owner-local signals.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { logHome } from "../server/places.ts";
import { ACTIVE_RUN_WHERE } from "../server/runs.ts";

export type OwnerState = "blocked" | "active" | "quiet";
export type OutcomeClass = "success" | "failed" | "asking" | "active" | "unknown";

export interface QueueItem {
	id: string;
	stage: "queued" | "running" | "awaiting_delivery" | "asking" | "handoff_ask";
	name: string;
	outcome: string;
	outcomeClass: OutcomeClass;
	since: number;
	ageMs: number;
	attempts: number;
	deliveryAttempts: number;
	heavy?: boolean;
	todo?: string;
	from?: string;
	recordPath?: string;
	blockedReason?: string;
}

export interface StageBucket {
	count: number;
	oldestWaitMs: number | null;
	oldestItem: QueueItem | null;
	items: QueueItem[];
}

export interface CongestionBlocker {
	id: string;
	stage: "queued" | "awaiting_delivery" | "asking" | "handoff_ask" | "unowned";
	name: string;
	outcome: string;
	outcomeClass: OutcomeClass;
	ageMs: number;
	reason: string;
	action: string;
	attempts: number;
	deliveryAttempts: number;
	recordPath?: string;
}

export interface OwnerCongestion {
	ownerKey: string;
	ownerId: number | null;
	ownerLabel: string;
	unowned: boolean;
	state: OwnerState;
	review: "unknown";
	queued: StageBucket;
	running: StageBucket;
	awaitingDelivery: StageBucket & { byOutcome: { success: number; failed: number; asking: number; unknown: number } };
	askingOpen: StageBucket;
	handoffAsks: StageBucket;
	activeLoad: number;
	activeSharePct: number;
	blockers: CongestionBlocker[];
	oldestBlocker: CongestionBlocker | null;
	signal: string | null;
}

export interface CongestionOptions {
	// For compact interactive snapshots only. Full dashboards and alerts remain exhaustive.
	onPartial?: () => void;
	home?: string;
	dbPath?: string;
	now?: number;
	root?: number;
	owner?: string | number | null;
	titles?: ReadonlyMap<number, string>;
	todoOwners?: ReadonlyMap<string, number | string>;
	queueStallMs?: number;
	deliveryStallMs?: number;
	askStallMs?: number;
	hasJobFile?: (id: string) => boolean;
}

const OK = new Set(["DONE", "VERIFIED"]);
const FAIL = new Set(["FAILED", "stopped", "lease expired", "exited", "error", "timed out"]);
const QUEUED = new Set(["waiting", "queued"]);

export const formatAge = (ms: number | null | undefined): string => {
	if (ms == null || !Number.isFinite(ms)) return "—";
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	return h < 48 ? (m % 60 ? `${h}h ${m % 60}m` : `${h}h`) : `${Math.floor(h / 24)}d ${h % 24}h`;
};

const outcomeClassOf = (o: string): OutcomeClass =>
	OK.has(o) ? "success" : o === "asking" ? "asking" : FAIL.has(o) ? "failed" : QUEUED.has(o) || o === "running" ? "active" : "unknown";

const parseOwner = (raw: unknown, todo: string | undefined, todoOwners: ReadonlyMap<string, number | string> | undefined, root: number) => {
	const one = (v: unknown) => {
		const s = v == null ? "" : String(v).trim();
		if (!s || s === "unowned" || s === "null" || s === "undefined") return null;
		if (s.toLowerCase() === "main") return { ownerKey: String(root), ownerId: root, unowned: false };
		const n = Number(s);
		return Number.isInteger(n) && n > 0 ? { ownerKey: String(n), ownerId: n, unowned: false } : { ownerKey: s, ownerId: null, unowned: false };
	};
	return one(raw) ?? (todo ? one(todoOwners?.get(todo)) : null) ?? { ownerKey: "unowned", ownerId: null, unowned: true };
};

const normFilter = (owner: string | number | null | undefined, root: number): string | null => {
	if (owner === undefined) return null;
	if (owner === null) return "unowned";
	const s = String(owner).trim();
	if (!s) return null;
	if (s === "unowned") return "unowned";
	if (s.toLowerCase() === "main") return String(root);
	const n = Number(s);
	return Number.isInteger(n) && n > 0 ? String(n) : s;
};

const hasTable = (db: DatabaseSync, name: string) =>
	Boolean((db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name) as { ok?: number } | undefined)?.ok);

const bucketOf = (items: QueueItem[]): StageBucket => {
	const sorted = [...items].sort((a, b) => b.ageMs - a.ageMs || a.id.localeCompare(b.id));
	return { count: sorted.length, oldestWaitMs: sorted[0]?.ageMs ?? null, oldestItem: sorted[0] ?? null, items: sorted };
};

const maxAge = (xs: Array<number | null>): number | null => {
	const nums = xs.filter((x): x is number => x != null);
	return nums.length ? Math.max(...nums) : null;
};

export const resolveTitles = (db: DatabaseSync, ids: Set<number>, root: number, provided?: ReadonlyMap<number, string>) => {
	const out = new Map<number, string>([[root, "Main"], ...(provided ?? [])]);
	const missing = [...ids].filter((id) => !out.has(id));
	if (!missing.length || !hasTable(db, "documents") || !hasTable(db, "document_revisions")) return out;
	try {
		const rows = db
			.prepare(
				`SELECT d.owner_id AS thread, json_extract(r.content, '$.title') AS title
				 FROM documents d JOIN document_revisions r ON r.document_id = d.id AND r.kind = 'base'
				 WHERE d.scope_kind = 'conversation' AND d.owner_id IN (${missing.map(() => "?").join(",")})
				   AND d.kind IN ('"rexcel.artifact"', '"rexcel.room"', 'rexcel.artifact', 'rexcel.room')
				 ORDER BY d.owner_id, d.id, r.seq`,
			)
			.all(...(missing as SQLInputValue[])) as Array<{ thread?: number; title?: string }>;
		for (const r of rows) if (typeof r.thread === "number" && r.title?.trim()) out.set(r.thread, r.title.trim());
	} catch {}
	return out;
};

const formatSignal = (o: Omit<OwnerCongestion, "signal">): string | null => {
	if (o.state !== "blocked" || !o.oldestBlocker) return null;
	const b = o.oldestBlocker;
	const sub = [o.awaitingDelivery.byOutcome.failed && `${o.awaitingDelivery.byOutcome.failed} failed`, o.awaitingDelivery.byOutcome.asking && `${o.awaitingDelivery.byOutcome.asking} asking`].filter(Boolean);
	const parts = [
		o.queued.count && `${o.queued.count} queued (${formatAge(o.queued.oldestWaitMs)})`,
		o.running.count && `${o.running.count} running`,
		o.awaitingDelivery.count && `${o.awaitingDelivery.count} awaiting delivery (${formatAge(o.awaitingDelivery.oldestWaitMs)}${sub.length ? `, ${sub.join("/")}` : ""})`,
		o.askingOpen.count && `${o.askingOpen.count} asking (${formatAge(o.askingOpen.oldestWaitMs)})`,
		o.handoffAsks.count && `${o.handoffAsks.count} handoff ask${o.handoffAsks.count === 1 ? "" : "s"} (${formatAge(o.handoffAsks.oldestWaitMs)})`,
	].filter(Boolean);
	return `[queue · blocked · ${o.unowned ? "unowned" : o.ownerLabel}] ${parts.join(", ")}; review unknown · oldest blocker: ${b.id} (${b.name}, ${b.reason}, ${formatAge(b.ageMs)}) · next: ${b.action}`;
};

export const readCongestion = (opts: CongestionOptions = {}) => {
	const now = opts.now ?? Date.now();
	const root = opts.root ?? 1;
	const home = opts.home ?? logHome();
	const dbPath = opts.dbPath ?? join(home, "log.sqlite");
	const jobsDir = join(opts.home ?? (opts.dbPath ? dirname(opts.dbPath) : home), "jobs");
	const hasJobFile = opts.hasJobFile ?? ((id: string) => !/[\\/]|\.\./.test(id) && existsSync(join(jobsDir, `${id}.json`)));
	const th = { queueStallMs: opts.queueStallMs ?? 10 * 60_000, deliveryStallMs: opts.deliveryStallMs ?? 5 * 60_000, askStallMs: opts.askStallMs ?? 5 * 60_000 };
	const ownerFilter = normFilter(opts.owner, root);
	const empty = {
		at: now,
		thresholds: th,
		summary: {
			owners: 0, blockedOwners: 0, activeOwners: 0, unownedActive: 0,
			queued: 0, oldestQueuedMs: null as number | null, running: 0, oldestRunningMs: null as number | null,
			awaitingDelivery: 0, oldestAwaitingDeliveryMs: null as number | null, failedAwaiting: 0,
			askingOpen: 0, handoffAsks: 0, oldestHandoffAskMs: null as number | null,
			missingBackingJobs: 0, passiveFeedbackPointers: 0,
			topOwnerKey: null as string | null, topOwnerLabel: null as string | null, topOwnerSharePct: 0,
			review: "unknown" as const,
		},
		owners: [] as OwnerCongestion[],
	};
	if (!existsSync(dbPath)) return empty;

	const bounded = opts.onPartial;
	const db = new DatabaseSync(dbPath, { readOnly: true, timeout: bounded ? 10 : 2000 });
	try {
		type Acc = { ownerKey: string; ownerId: number | null; unowned: boolean; queued: QueueItem[]; running: QueueItem[]; awaitingDelivery: QueueItem[]; askingOpen: QueueItem[]; handoffAsks: QueueItem[] };
		const byOwner = new Map<string, Acc>();
		const accOf = (ownerKey: string, ownerId: number | null, unowned: boolean) =>
			byOwner.get(ownerKey) ?? byOwner.set(ownerKey, { ownerKey, ownerId, unowned, queued: [], running: [], awaitingDelivery: [], askingOpen: [], handoffAsks: [] }).get(ownerKey)!;
		let missingBackingJobs = 0;

		// 1. By default an uncapped metadata-only query over active/undelivered runs (never selects prompt/cmd/result).
		if (bounded) db.exec("BEGIN");
		if (hasTable(db, "runs")) {
			// Bound before filtering: the active predicate itself parses JSON across the archive.
			const source = bounded ? "(SELECT id, thread, todo, status, started, at, record, kind FROM runs ORDER BY rowid DESC LIMIT 512)" : "runs";
			const valid = "CASE WHEN octet_length(record) <= 32768 THEN json_valid(record) ELSE 0 END";
			if (bounded && (db.prepare("SELECT 1 FROM runs LIMIT 1 OFFSET 512").get() ||
				db.prepare(`SELECT 1 FROM ${source} WHERE NOT (${valid}) LIMIT 1`).get())) bounded();
			const rows = db
				.prepare(
					`SELECT id, thread, todo, status, started, at,
						coalesce(json_extract(record, '$.name'), id) AS name, json_extract(record, '$.from') AS rec_from,
						json_extract(record, '$.outcome') AS rec_outcome, json_extract(record, '$.set') AS rec_set,
						json_extract(record, '$.start') AS rec_start, json_extract(record, '$.end') AS rec_end,
						json_extract(record, '$.told') AS rec_told, json_extract(record, '$.closed') AS rec_closed,
						coalesce(json_extract(record, '$.heavy'), 0) AS heavy,
						coalesce(json_extract(record, '$.deliveryAttempts'), 0) AS delivery_attempts,
						coalesce(json_array_length(record, '$.runs'), 1) AS runs_count,
						json_extract(record, '$.dependsOn') AS depends_on
					 FROM ${source} WHERE ${bounded ? `CASE WHEN ${valid} THEN (${ACTIVE_RUN_WHERE}) ELSE 0 END` : ACTIVE_RUN_WHERE} ORDER BY coalesce(started, at) ASC`,
				)
				.all() as Array<Record<string, unknown>>;

			const depIds = new Set<string>();
			const depsByRow = new Map<string, string[]>();
			for (const r of rows) {
				if (r.rec_end != null || !r.depends_on) continue;
				try {
					const arr = JSON.parse(String(r.depends_on));
					if (Array.isArray(arr) && arr.length) {
						const list = arr.map(String);
						depsByRow.set(String(r.id), list);
						for (const d of list) depIds.add(d);
					}
				} catch {}
			}
			const depStatus = new Map<string, string>();
			if (depIds.size) {
				if (bounded && depIds.size > 512) bounded();
				const list = bounded ? [...depIds].slice(0, 512) : [...depIds];
				for (const d of db.prepare(`SELECT id, status FROM runs WHERE id IN (${list.map(() => "?").join(",")})`).all(...(list as SQLInputValue[])) as Array<{ id: string; status: string | null }>) {
					if (d.status) depStatus.set(d.id, d.status);
				}
			}

			for (const r of rows) {
				const id = String(r.id);
				const outcome = String(r.rec_outcome ?? r.status ?? "unknown");
				const todo = typeof r.todo === "string" && r.todo ? r.todo : undefined;
				const owner = parseOwner(r.rec_from ?? r.thread, todo, opts.todoOwners, root);
				if (ownerFilter && owner.ownerKey !== ownerFilter) continue;
				const end = typeof r.rec_end === "number" ? r.rec_end : null;
				const told = typeof r.rec_told === "number" ? r.rec_told : null;
				const closed = typeof r.rec_closed === "number" ? r.rec_closed : null;
				const setAt = typeof r.rec_set === "number" ? r.rec_set : Number(r.started ?? r.at ?? now);
				const startAt = typeof r.rec_start === "number" ? r.rec_start : setAt;
				const base = { id, name: String(r.name || id), outcome, outcomeClass: outcomeClassOf(outcome), attempts: Math.max(1, Number(r.runs_count ?? 1)), deliveryAttempts: Number(r.delivery_attempts ?? 0), heavy: Boolean(r.heavy), todo, recordPath: `jobs/${id}.json` };
				if (end == null && QUEUED.has(outcome)) {
					const badDep = (depsByRow.get(id) ?? []).find((d) => FAIL.has(depStatus.get(d) ?? ""));
					accOf(owner.ownerKey, owner.ownerId, owner.unowned).queued.push({ ...base, stage: "queued", since: setAt, ageMs: Math.max(0, now - setAt), ...(badDep && { blockedReason: `upstream ${badDep} ${depStatus.get(badDep)}` }) });
				} else if (end == null && outcome === "running") {
					accOf(owner.ownerKey, owner.ownerId, owner.unowned).running.push({ ...base, stage: "running", since: startAt, ageMs: Math.max(0, now - startAt) });
				} else if (end != null && told !== end) {
					// Match workers/runner.ts sweepRuns: an undelivered row without its backing jobs/<id>.json cannot be delivered.
					if (!hasJobFile(id)) {
						missingBackingJobs++;
						continue;
					}
					accOf(owner.ownerKey, owner.ownerId, owner.unowned).awaitingDelivery.push({ ...base, stage: "awaiting_delivery", since: end, ageMs: Math.max(0, now - end) });
				} else if (outcome === "asking" && closed == null) {
					const since = told ?? end ?? setAt;
					accOf(owner.ownerKey, owner.ownerId, owner.unowned).askingOpen.push({ ...base, stage: "asking", since, ageMs: Math.max(0, now - since) });
				}
			}
		}

		// 2. Authoritative pending inter-thread asks (log_state 'mail', real data.kind === 'ask'; no body text).
		if (hasTable(db, "log_state")) {
			const mrows = (bounded
				? db.prepare("SELECT key, CASE WHEN octet_length(value) <= 65536 THEN value END AS value FROM log_state WHERE store = 'mail' LIMIT 65").all()
				: ownerFilter && ownerFilter !== "unowned"
					? db.prepare("SELECT key, value FROM log_state WHERE store = 'mail' AND key = ?1").all(ownerFilter)
					: db.prepare("SELECT key, value FROM log_state WHERE store = 'mail'").all()
			) as Array<{ key: string; value: string }>;
			if (bounded && mrows.length > 64) { bounded(); mrows.length = 64; }
			for (const row of mrows) {
				let box: unknown;
				try { box = JSON.parse(row.value); } catch { bounded?.(); continue; }
				if (!Array.isArray(box)) { bounded?.(); continue; }
				const owner = parseOwner(row.key, undefined, undefined, root);
				if (ownerFilter && owner.ownerKey !== ownerFilter) continue;
				for (let i = 0; i < box.length; i++) {
					const l = box[i] as Record<string, unknown> | undefined;
					const data = l?.data && typeof l.data === "object" ? (l.data as Record<string, unknown>) : undefined;
					if (data?.kind !== "ask") continue;
					const at = typeof l?.at === "number" ? l.at : typeof data.at === "number" ? data.at : now;
					const id = typeof l?.id === "string" && l.id ? `mail:${l.id}` : typeof l?.bbId === "number" ? `bb:${l.bbId}` : `mail:${row.key}:${i}`;
					const from = typeof data.by === "string" ? data.by : typeof l?.by === "string" ? l.by : undefined;
					accOf(owner.ownerKey, owner.ownerId, owner.unowned).handoffAsks.push({ id, stage: "handoff_ask", name: from ? `Ask from ${from}` : "Queued ask", outcome: "ask", outcomeClass: "asking", since: at, ageMs: Math.max(0, now - at), attempts: 1, deliveryAttempts: 0, from });
				}
			}
		}

		const titles = bounded ? new Map<number, string>() : resolveTitles(db, new Set([...byOwner.values()].map((a) => a.ownerId).filter((x): x is number => x != null)), root, opts.titles);
		const owners: OwnerCongestion[] = [];
		for (const a of byOwner.values()) {
			const queued = bucketOf(a.queued);
			const running = bucketOf(a.running);
			const awaitingBase = bucketOf(a.awaitingDelivery);
			const byOutcome = { success: 0, failed: 0, asking: 0, unknown: 0 };
			for (const it of awaitingBase.items) byOutcome[it.outcomeClass === "success" || it.outcomeClass === "failed" || it.outcomeClass === "asking" ? it.outcomeClass : "unknown"]++;
			const awaitingDelivery = { ...awaitingBase, byOutcome };
			const askingOpen = bucketOf(a.askingOpen);
			const handoffAsks = bucketOf(a.handoffAsks);
			const blockers: CongestionBlocker[] = [];
			const push = (it: QueueItem, stage: CongestionBlocker["stage"], reason: string, action: string, cls: OutcomeClass = it.outcomeClass) =>
				blockers.push({ id: it.id, stage, name: it.name, outcome: it.outcome, outcomeClass: cls, ageMs: it.ageMs, reason, action, attempts: it.attempts, deliveryAttempts: it.deliveryAttempts, recordPath: it.recordPath });

			for (const it of awaitingDelivery.items) {
				if (it.outcomeClass === "failed") push(it, "awaiting_delivery", "failed awaiting delivery", `inspect \`rexcel log ${it.id}\` and resolve or retry`, "failed");
				else if (it.outcomeClass === "asking") push(it, "awaiting_delivery", "asking awaiting delivery", `check \`rexcel status ${it.id}\` and reply with \`rexcel reply ${it.id} "..."\``, "asking");
				else if (it.deliveryAttempts >= 2 || it.ageMs >= th.deliveryStallMs) push(it, "awaiting_delivery", "stalled delivery", `inspect \`rexcel status ${it.id}\` and deliver/land its result`);
			}
			for (const it of askingOpen.items) push(it, "asking", "waiting on owner reply", `reply with \`rexcel reply ${it.id} "..."\``, "asking");
			for (const it of handoffAsks.items) if (it.ageMs >= th.askStallMs) push(it, "handoff_ask", "queued ask awaiting delivery", "open thread to read and answer pending ask", "asking");
			for (const it of queued.items) {
				if (it.blockedReason) push(it, "queued", it.blockedReason, `retry failed upstream or \`rexcel stop ${it.id}\``, "failed");
				else if ((running.count === 0 && it.ageMs >= th.queueStallMs) || it.ageMs >= th.queueStallMs * 3) push(it, "queued", running.count === 0 ? "stalled in queue" : "queued past stall threshold", `check admission blocker with \`rexcel status ${it.id}\``, "active");
			}
			if (a.unowned) {
				const seen = new Set(blockers.map((b) => b.id));
				for (const it of [...awaitingDelivery.items, ...askingOpen.items, ...queued.items, ...running.items]) {
					if (!seen.has(it.id)) push(it, "unowned", "missing result owner", `assign --from THREAD or todo owner for ${it.id}`);
				}
			}
			blockers.sort((x, y) => y.ageMs - x.ageMs || x.id.localeCompare(y.id));
			const state: OwnerState = blockers.length ? "blocked" : queued.count + running.count + awaitingDelivery.count + askingOpen.count + handoffAsks.count > 0 ? "active" : "quiet";
			const activeLoad = queued.count + running.count + awaitingDelivery.count + askingOpen.count + handoffAsks.count;
			const ownerLabel = a.unowned ? "Unowned" : a.ownerId != null ? titles.get(a.ownerId) ?? `Thread #${a.ownerId}` : a.ownerKey;
			const base = { ownerKey: a.ownerKey, ownerId: a.ownerId, ownerLabel, unowned: a.unowned, state, review: "unknown" as const, queued, running, awaitingDelivery, askingOpen, handoffAsks, activeLoad, activeSharePct: 0, blockers, oldestBlocker: blockers[0] ?? null };
			owners.push({ ...base, signal: formatSignal(base) });
		}

		const totalActiveLoad = owners.reduce((n, o) => n + o.activeLoad, 0);
		for (const o of owners) o.activeSharePct = totalActiveLoad > 0 ? Math.round((1000 * o.activeLoad) / totalActiveLoad) / 10 : 0;
		const topByLoad = [...owners].sort((a, b) => b.activeLoad - a.activeLoad || a.ownerLabel.localeCompare(b.ownerLabel))[0] ?? null;
		let passiveFeedbackPointers = 0;
		if (hasTable(db, "log_state")) {
			const row = db.prepare("SELECT count(*) n FROM log_state WHERE store = 'feedback-index'").get() as { n?: number } | undefined;
			passiveFeedbackPointers = Number(row?.n ?? 0);
		}

		const rank: Record<OwnerState, number> = { blocked: 0, active: 1, quiet: 2 };
		owners.sort((a, b) => rank[a.state] - rank[b.state] || (b.oldestBlocker?.ageMs ?? b.awaitingDelivery.oldestWaitMs ?? b.handoffAsks.oldestWaitMs ?? b.queued.oldestWaitMs ?? b.running.oldestWaitMs ?? 0) - (a.oldestBlocker?.ageMs ?? a.awaitingDelivery.oldestWaitMs ?? a.handoffAsks.oldestWaitMs ?? a.queued.oldestWaitMs ?? a.running.oldestWaitMs ?? 0) || a.ownerLabel.localeCompare(b.ownerLabel));

		return {
			at: now,
			thresholds: th,
			summary: {
				owners: owners.length,
				blockedOwners: owners.filter((o) => o.state === "blocked").length,
				activeOwners: owners.filter((o) => o.state === "active").length,
				unownedActive: owners.filter((o) => o.unowned).reduce((n, o) => n + o.queued.count + o.running.count + o.awaitingDelivery.count + o.askingOpen.count, 0),
				queued: owners.reduce((n, o) => n + o.queued.count, 0),
				oldestQueuedMs: maxAge(owners.map((o) => o.queued.oldestWaitMs)),
				running: owners.reduce((n, o) => n + o.running.count, 0),
				oldestRunningMs: maxAge(owners.map((o) => o.running.oldestWaitMs)),
				awaitingDelivery: owners.reduce((n, o) => n + o.awaitingDelivery.count, 0),
				oldestAwaitingDeliveryMs: maxAge(owners.map((o) => o.awaitingDelivery.oldestWaitMs)),
				failedAwaiting: owners.reduce((n, o) => n + o.awaitingDelivery.byOutcome.failed, 0),
				askingOpen: owners.reduce((n, o) => n + o.askingOpen.count + o.awaitingDelivery.byOutcome.asking, 0),
				handoffAsks: owners.reduce((n, o) => n + o.handoffAsks.count, 0),
				oldestHandoffAskMs: maxAge(owners.map((o) => o.handoffAsks.oldestWaitMs)),
				missingBackingJobs,
				passiveFeedbackPointers,
				topOwnerKey: topByLoad && topByLoad.activeLoad > 0 ? topByLoad.ownerKey : null,
				topOwnerLabel: topByLoad && topByLoad.activeLoad > 0 ? topByLoad.ownerLabel : null,
				topOwnerSharePct: topByLoad && topByLoad.activeLoad > 0 ? topByLoad.activeSharePct : 0,
				review: "unknown" as const,
			},
			owners,
		};
	} finally {
		db.close();
	}
};

export const ownerCongestionSignal = (owner: string | number | null | undefined, opts: Omit<CongestionOptions, "owner"> = {}) => {
	const key = normFilter(owner, opts.root ?? 1);
	if (!key) return { owner: null, signal: null };
	try {
		const hit = readCongestion({ ...opts, owner: key }).owners.find((o) => o.ownerKey === key) ?? null;
		return { owner: hit, signal: hit?.signal ?? null };
	} catch {
		return { owner: null, signal: null };
	}
};
