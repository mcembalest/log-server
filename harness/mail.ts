// Messages between threads as mail (docs/threads.md): a tell joins the receiver's current work when it is busy, and
// otherwise waits in its mailbox (log_state "mail", key = conversation id) until it next wakes for another reason (the user,
// a job note, its daily round, an urgent tell). Waking a thread to read a message it could read later was 58% of
// log-thread spend (11-27..12-05). The sender marks a tell `now` when it can't wait (the user is waiting on the answer).
// Delivery retains letters in SQLite until pi-durable confirms submission (with a sticky batchId -> requestId so
// retries across crashes are idempotent), then removes the delivered batch and marks blackboard submission (legacy: read) in one transaction.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import { bradleyGate, type GateResult, makeLocalD1Classifier, markSubmitted, publish, updateGate } from "../server/blackboard.ts";
import { conf } from "../server/config.ts";
import { entries, get, set, stateDb } from "../server/state.ts";

const STORE = "mail";
const inFlight = new Map<string, Promise<void>>();
type MailListener = (cid: number) => void;
const mailListeners = new Set<MailListener>();

export const onMailChange = (fn: MailListener) => {
	mailListeners.add(fn);
	return () => {
		mailListeners.delete(fn);
	};
};

const notifyMail = (cid: number | string) => {
	const id = Number(cid);
	if (!Number.isInteger(id)) return;
	for (const fn of mailListeners) {
		try {
			fn(id);
		} catch {}
	}
};

export type PendingMailItem = {
	id: string;
	bbId: number | null;
	by: string;
	from: number | null;
	kind: string | null;
	at: number;
	text: string;
	refs: { ref: string; ok: boolean; why: string }[];
	plugged: boolean;
};

const runTx = <T>(home: string | undefined, fn: (db: any) => T): T => {
	const db = stateDb(home);
	db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn(db);
		db.exec("COMMIT");
		return out;
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
};

export const mailbox = (cid: number | string, home?: string): any[] => get(STORE, String(cid), [], home);

export const pendingMail = (cid: number | string, home?: string): PendingMailItem[] => {
	const box = mailbox(cid, home);
	if (!Array.isArray(box) || !box.length) return [];
	const pluggedAll = box.some((l: any) => typeof l?.plugged === "number" && l.plugged > 0);
	return box.map((l: any) => ({
		id: String(l?.id ?? ""),
		bbId: typeof l?.bbId === "number" ? l.bbId : null,
		by: String(l?.by ?? l?.data?.by ?? "someone"),
		from: Number.isInteger(Number(l?.data?.from)) && Number(l?.data?.from) > 0 ? Number(l.data.from) : null,
		kind: typeof l?.data?.kind === "string" ? l.data.kind : null,
		at: Number(l?.at ?? l?.data?.at ?? 0),
		text: String(l?.data?.text ?? l?.text ?? ""),
		refs: Array.isArray(l?.data?.refs) ? l.data.refs : [],
		plugged: pluggedAll || Boolean(l?.plugged),
	}));
};

export const post = (cid: number | string, letter: any, home?: string) => {
	const existingId = typeof letter?.id === "string" && letter.id ? letter.id : undefined;
	if (existingId && mailbox(cid, home).some((l: any) => l?.id === existingId)) return;
	let bbId = letter?.bbId;
	if (!bbId) {
		try {
			const row = publish(
				{
					topic: String(letter?.data?.topic ?? "mail"),
					fromThread: Number(letter?.data?.from ?? 0) || 0,
					toThread: Number(cid) || null,
					kind: (["ask", "report", "fyi", "fact"].includes(letter?.data?.kind) ? letter.data.kind : "fyi") as any,
					text: String(letter?.text ?? ""),
					refs: Array.isArray(letter?.data?.refs) ? letter.data.refs : [],
				},
				{ home, status: "open", now: letter?.at ?? Date.now() },
			);
			bbId = row.id;
		} catch {}
	}
	const entry = { ...letter, id: existingId ?? randomUUID(), ...(bbId ? { bbId } : {}) };
	const inserted = runTx(home, (db) => {
		const row = db.prepare("SELECT value FROM log_state WHERE store = ? AND key = ?").get(STORE, String(cid)) as { value: string } | undefined;
		const cur: any[] = row ? JSON.parse(row.value) : [];
		if (existingId && cur.some((l: any) => l?.id === existingId)) return false;
		db.prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(
			STORE,
			String(cid),
			JSON.stringify([...cur, entry]),
			Date.now(),
		);
		return true;
	});
	if (inserted) notifyMail(cid);
};

// Called inside the claim transaction. One row per participating owner, no body text.
// Leases recover after process death. Native request IDs fence a late submit.
type Wake = {
	at: number; lease: number; failures: number; next: number; starts: number[];
	originStarts?: Record<string, number[]>;
	batchId?: string; receipt?: { requestId: string; admittedAt: number };
};
const WAKES = "mail-wake";
const minute = 60_000;
const LOOP_WINDOW = 15 * minute;
const wakeOf = (key: string, home?: string): Wake | undefined => get(WAKES, key, undefined, home);
const askOrigins = (batch: any[]): string[] => [
	...new Set(batch.filter(l => l?.data?.kind === "ask").map(l => String(l?.data?.by ?? l?.by ?? "unknown"))),
];
const reserve = (key: string, batchId: string, now: number, batch: any[], home?: string) => {
	const prior = wakeOf(key, home);
	if (prior && (prior.lease > now || prior.next > now)) return false;
	const isRetry = prior?.batchId === batchId;
	const starts = (prior?.starts ?? []).filter(at => now - at < LOOP_WINDOW);
	const originStarts: Record<string, number[]> = {};
	for (const [origin, list] of Object.entries(prior?.originStarts ?? {})) {
		const fresh = list.filter(at => now - at < LOOP_WINDOW);
		if (fresh.length) originStarts[origin] = fresh;
	}
	const origins = askOrigins(batch);
	if (!isRetry) {
		// Loop ceilings (limits.mailOriginLoopLimit / limits.mailDestLoopLimit), per LOOP_WINDOW.
		const ORIGIN_LOOP_LIMIT = conf("limits.mailOriginLoopLimit", home);
		const DEST_LOOP_LIMIT = conf("limits.mailDestLoopLimit", home);
		if (starts.length >= DEST_LOOP_LIMIT) return false; // destination ceiling bounds multi-sender/indirect storms
		if (origins.length && !origins.some(o => (originStarts[o]?.length ?? 0) < ORIGIN_LOOP_LIMIT)) return false;
	}
	const rows = entries(WAKES, home).map(([, row]) => row as Wake);
	if (rows.filter(r => r.lease > now).length >= 4 || rows.filter(r => now - r.at < minute).length >= 4) return false;
	const nextStarts = isRetry ? starts : [...starts, now];
	if (!isRetry) {
		for (const o of origins) originStarts[o] = [...(originStarts[o] ?? []), now];
	}
	set(WAKES, key, {
		at: now, lease: now + 5 * minute, failures: isRetry ? prior.failures : 0,
		next: now + minute, starts: nextStarts, originStarts, batchId, receipt: prior?.receipt,
	}, home);
	return true;
};

const failedWake = (key: string, at: number, home?: string) => runTx(home, () => {
	const row = wakeOf(key, home);
	if (!row || row.at !== at || !row.batchId) return;
	const failures = Math.min(6, row.failures + 1);
	set(WAKES, key, { ...row, lease: 0, failures, next: at + minute * 2 ** (failures - 1) }, home);
});

// Claims the next pending batch in SQLite without removing it: if a prior attempt already stamped a batchId (and
// crashed before ack), reuses that exact batchId + slice so retries send the identical pi-durable requestId even if
// new letters arrived meanwhile. In canary ask mode, a previously stamped passive-only batch never delays newly
// arriving unstamped asks: unstamped letters claim a fresh batchId while the passive batch keeps its sticky ID.
const claimBatch = (cid: number | string, home?: string, askAt?: number): { batchId: string; batch: any[] } | null =>
	runTx(home, (db) => {
		const key = String(cid);
		const row = db.prepare("SELECT value FROM log_state WHERE store = ? AND key = ?").get(STORE, key) as { value: string } | undefined;
		const box: any[] = row ? JSON.parse(row.value) : [];
		if (!box.length) return null;
		if (askAt !== undefined) {
			const existingAsk = box.find((l) => typeof l?.batchId === "string" && l.batchId && l.data?.kind === "ask")?.batchId as string | undefined;
			if (existingAsk) {
				const slice = box.filter((l) => l?.batchId === existingAsk);
				if (askAt - oldestAsk(slice) < 30_000 || !reserve(key, existingAsk, askAt, slice, home)) return null;
				return { batchId: existingAsk, batch: slice };
			}
			const unstamped = box.filter((l) => !(typeof l?.batchId === "string" && l.batchId));
			if (!unstamped.length || askAt - oldestAsk(unstamped) < 30_000) return null;
			const batchId = randomUUID();
			if (!reserve(key, batchId, askAt, unstamped, home)) return null;
			const stamped: any[] = [];
			const nextBox = box.map((l) => {
				if (typeof l?.batchId === "string" && l.batchId) return l;
				const s = { ...l, id: l?.id ?? randomUUID(), batchId };
				stamped.push(s);
				return s;
			});
			db.prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(
				STORE,
				key,
				JSON.stringify(nextBox),
				Date.now(),
			);
			return { batchId, batch: stamped };
		}
		const existing = box.find((l) => typeof l?.batchId === "string" && l.batchId)?.batchId as string | undefined;
		if (existing) {
			return { batchId: existing, batch: box.filter((l) => l?.batchId === existing) };
		}
		const batchId = randomUUID();
		const stamped = box.map((l) => ({ ...l, id: l?.id ?? randomUUID(), batchId }));
		db.prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(
			STORE,
			key,
			JSON.stringify(stamped),
			Date.now(),
		);
		return { batchId, batch: stamped };
	});

// Atomically removes the confirmed batch from log_state and updates its blackboard rows in one SQLite transaction,
// leaving any concurrently-arrived letters (without this batchId) untouched.
const ackBatch = (cid: number | string, batchId: string, batch: any[], home?: string, now = Date.now()) => {
	const changed = runTx(home, (db) => {
		const key = String(cid);
		const row = db.prepare("SELECT value FROM log_state WHERE store = ? AND key = ?").get(STORE, key) as { value: string } | undefined;
		const box: any[] = row ? JSON.parse(row.value) : [];
		if (!box.some(l => l?.batchId === batchId)) return false; // late duplicate ack
		const wake = wakeOf(key, home);
		if (wake?.batchId === batchId) {
			const requestId = `mail:${batchId}`;
			set(WAKES, key, { ...wake, batchId: undefined, lease: 0, failures: 0,
				receipt: { requestId, admittedAt: now } }, home);
		}
		const rest = box.filter((l) => l?.batchId !== batchId);
		if (rest.length) {
			db.prepare("INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(
				STORE,
				key,
				JSON.stringify(rest),
				now,
			);
		} else {
			db.prepare("DELETE FROM log_state WHERE store = ? AND key = ?").run(STORE, key);
		}
		const ids = batch.map((l: any) => l?.bbId).filter((id: unknown): id is number => typeof id === "number");
		if (ids.length && wake?.batchId === batchId) {
			markSubmitted(ids, home);
		} else if (ids.length) {
			try {
				db.prepare(`UPDATE blackboard SET status = 'read', read_at = ? WHERE id IN (${ids.map(() => "?").join(",")}) AND status != 'read'`).run(
					now,
					...ids,
				);
			} catch {}
		}
		return true;
	});
	if (changed) notifyMail(cid);
};

// Drains pending batches for `cid` sequentially with crash-safe retain-until-confirmed semantics and idempotent requestId.
export const flushMailbox = async ({
	cid,
	home,
	deliver,
	format = letters,
	askAt,
}: {
	cid: number | string;
	home?: string;
	deliver: (cid: number | string, text: string, box: any[], requestId: string) => unknown;
	format?: (box: any[]) => string;
	askAt?: number;
}): Promise<number> => {
	const lockKey = `${home ?? ""}::${String(cid)}`;
	const prev = inFlight.get(lockKey);
	if (prev && askAt !== undefined) return 0;
	let delivered = 0;
	const run = (async () => {
		if (prev) await prev.catch(() => {});
		while (true) {
			const claimed = claimBatch(cid, home, askAt);
			if (!claimed || !claimed.batch.length) break;
			const requestId = `mail:${claimed.batchId}`;
			try {
				await deliver(cid, format(claimed.batch), claimed.batch, requestId);
			} catch (error) {
				if (askAt !== undefined) failedWake(String(cid), askAt, home);
				throw error;
			}
			ackBatch(cid, claimed.batchId, claimed.batch, home);
			delivered += claimed.batch.length;
			if (askAt !== undefined) break; // arrivals during submit wait for the hook or next sweep
		}
	})();
	inFlight.set(lockKey, run);
	try {
		await run;
		return delivered;
	} finally {
		if (inFlight.get(lockKey) === run) inFlight.delete(lockKey);
	}
};

// Layer 3 Bradley operad plug gate (●) over queued mailbox letters:
//   - explicit `ask` -> wake immediately (100% ask recall)
//   - all `fyi` -> plug into Layer 1 blackboard at $0 (rides next natural wake, never cold-wakes Layer 4)
//   - `report`/untagged -> Tier 3a local $0 d1-2B (if LOG_D1_URL) -> Tier 3b cloud gemini-decision-2 (pWake < 0.50 -> plug ●)
const triageMailbox = async (
	cid: string,
	box: any[],
	ageMs: number,
	classify?: (ctx: any, timeoutMs?: number) => Promise<any>,
	localClassify = makeLocalD1Classifier(),
	home?: string,
): Promise<GateResult> => {
	const hasAsk = box.some((l) => l.data?.kind === "ask");
	if (hasAsk) return { action: "wake", tier: "typed_ask", p: 1, cost: 0, ms: 0 };
	if (box.every((l) => l.data?.kind === "fyi")) return { action: "plug", tier: "typed_fyi", p: 0, cost: 0, ms: 0 };

	const combined = box.map((l) => `[${l.data?.kind ?? "untagged"} from ${l.data?.by ?? l.by ?? "?"}] ${String(l.text ?? "").slice(0, 1200)}`).join("\n\n");
	const cloudClassify = classify
		? async () => {
				const t0 = Date.now();
				const res = await classify(
					{
						state: {
							receiver_thread: Number(cid),
							waiting_hours: +(ageMs / 3_600_000).toFixed(2),
							letters: box.map((l) => ({ kind: l.data?.kind ?? "untagged", from: l.data?.by ?? l.by, text: String(l.text ?? "").slice(0, 1200) })),
						},
						questions: {
							needs_wake: {
								type: "bool",
								instructions:
									"Does this mailbox require waking an idle frontier LLM thread right now (ask, question, bug, blocker, conflict, or decision), or can it stay plugged in the SQLite blackboard until the next natural wake?",
								criteria: {
									true: "Contains an active ask, question, bug, blocker, conflict, or decision needed from the receiver.",
									false: "Routine FYI, completion report, status update, or passive context safe to plug in the blackboard.",
								},
							},
						},
					},
					2000,
				);
				const w = res?.answers?.needs_wake;
				if (w?.probability === undefined) return null;
				return {
					p: Number(w.probability),
					cost: Number(res.usage?.cost?.total ?? 0),
					ms: Date.now() - t0,
				};
			}
		: undefined;

	const gate = await bradleyGate(
		{ kind: "report", topic: "mail", text: combined },
		{ localClassify, cloudClassify, policy: { lo1: 0.25, hi1: 0.80, th2: 0.50, directAsk: true } },
	);
	try {
		if (home) {
			appendFileSync(
				`${home}/mail-triage.jsonl`,
				JSON.stringify({
					at: Date.now(),
					cid: Number(cid),
					count: box.length,
					ageH: +(ageMs / 3_600_000).toFixed(2),
					action: gate.action,
					tier: gate.tier,
					pWake: +gate.p.toFixed(3),
					cost: +gate.cost.toFixed(6),
				}) + "\n",
			);
		}
	} catch {}
	return gate;
};

// Bounded delivery for actionable mail (maxAge = 6 h); Bradley-plugged fyi/reports stay in the Layer 1 blackboard
// and ride the thread's next natural wake (user message, ask, job note, daily round) with zero Layer 4 cold wake.
export const sweepMail = async ({ deliver, home, exclude = new Set<string>(), classify = undefined, localClassify = undefined, maxAge = 6 * 3_600_000, now = Date.now() }: any) => {
	for (const [cid, box] of entries(STORE, home)) {
		if (exclude.has(cid) || !Array.isArray(box) || !box.length) continue;
		const oldest = Math.min(...box.map((l) => l.at ?? now));
		const waitMs = now - oldest;
		if (waitMs < maxAge) continue;
		// Already plugged for this exact mailbox snapshot — wait for a new letter or natural wake.
		if (box.at(-1)?.plugged === box.length) continue;

		const gate = await triageMailbox(cid, box, waitMs, classify, localClassify ?? makeLocalD1Classifier(), home);
		const bbIds = box.map((l) => l?.bbId).filter((id): id is number => typeof id === "number");
		if (gate.action === "plug") {
			if (bbIds.length) {
				try {
					updateGate(bbIds, "plugged", gate, home);
				} catch {}
			}
			const latest = mailbox(cid, home);
			if (latest.length === box.length) {
				latest[latest.length - 1] = { ...latest[latest.length - 1], plugged: latest.length };
				set(STORE, cid, latest, home);
				notifyMail(cid);
			}
			continue;
		}
		if (bbIds.length) {
			try {
				updateGate(bbIds, "woken", gate, home);
			} catch {}
		}
		try {
			await flushMailbox({
				cid,
				home,
				deliver,
				format: (got) => `[mail · waited over ${Math.round(maxAge / 3_600_000)} h]\n${letters(got)}`,
			});
		} catch (e: any) {
			console.error(`log: old mail for ${cid} not delivered; retained in mailbox:`, e?.message ?? e);
		}
	}
};

// One message holding every letter, oldest first.
export const letters = (box: any[]): string =>
	box.length === 1
		? box[0].text
		: `${box.length} messages from other threads, read now:\n\n${box.map((l: any, i: number) => `${i + 1}. ${l.text}`).join("\n\n")}`;

// deliver(cid, text, box, requestId): durably submits the mail into the thread's running work (a steer). home: log's folder.
export const mailHook = ({ deliver, home }: { deliver: (cid: number | string, text: string, box: any[], requestId: string) => unknown; home?: string }) =>
	hook(GenerationTask, {
		beforeRequest: async (_request, api) => {
			try {
				await flushMailbox({ cid: api.conversationId, home, deliver });
			} catch (e: any) {
				console.error(`log: mail for ${api.conversationId} not delivered; retained in mailbox:`, e?.message ?? e);
			}
			return undefined;
		},
	});

const oldestAsk = (box: any[]): number =>
	box.reduce((at, l) => l?.data?.kind === "ask" && Number.isFinite(l.at) ? Math.min(at, l.at) : at, Infinity);

// One existing timer. Rotate attempted owners behind untouched ones, including on failed submits.

export const mailer = ({ conversation, kind, home, ctx, classify = undefined, askMode = "off", askOwners = "" }: any) => {
	const deliver = async (cid: number | string, text: string, box: any[], requestId: string) => {
		const conv = await conversation(Number(cid));
		if (!conv) throw new Error(`conversation ${cid} not found`);
		await conv.submit(
			{
				type: "input",
				content: text,
				entry: {
					kind,
					data: {
						text,
						at: Date.now(),
						by: "mail",
						requestId,
						letters: box.map((l: any) => ({
							...(l.data ?? { by: l.by, at: l.at }),
							...(l?.id ? { mailId: l.id } : {}),
							...(typeof l?.bbId === "number" ? { bbId: l.bbId } : {}),
						})),
					},
				},
				whenBusy: "steer",
				requestId,
			},
			ctx,
		);
	};
	const owners = new Set<string>(String(askOwners).split(",").filter(Boolean));
	const enabled = owners.size > 0 && (askMode === "canary" || askMode === "shadow");
	let legacyAt = Date.now() + 10 * minute;
	let active = 0;
	const sweep = async (now = Date.now()) => {
		if (!enabled) return sweepMail({ deliver, home, classify, now });
		const tasks: Promise<unknown>[] = [];
		if (now >= legacyAt) {
			legacyAt = now + 10 * minute;
			tasks.push(sweepMail({ deliver, home, classify, now, exclude: askMode === "canary" ? owners : undefined }));
		}
		const due = [...owners].map(cid => {
			const first = oldestAsk(mailbox(cid, home));
			return { cid, first, priority: Math.max(wakeOf(cid, home)?.at ?? 0, first) };
		}).filter(item => now - item.first >= 30_000).sort((a, b) => a.priority - b.priority);
		if (askMode === "shadow") {
			if (due.length) console.log("log: eligible queued ask owners", due.length);
		} else for (const { cid } of due) {
			if (active >= 4) break;
			if (inFlight.has(`${home ?? ""}::${cid}`)) continue;
			active++;
			const task = flushMailbox({ cid, home, deliver, askAt: now })
				.catch((e) => console.error(`log: mail for ${cid} retained:`, e?.message ?? e))
				.finally(() => { active--; });
			tasks.push(task);
			// A denied reservation returns immediately. Avoid starving later eligible owners.
			if (wakeOf(cid, home)?.at !== now) await task;
		}
		await Promise.all(tasks);
	};
	const tick = () => sweep().catch((e) => console.log("log: mail sweep failed", e?.message ?? e));
	return { hook: mailHook({ home, deliver }), sweep, start: () => setInterval(tick, enabled ? minute : 10 * minute).unref() };
};
