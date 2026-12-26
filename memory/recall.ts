import { installation, isRelay } from "../server/installation.ts";
// Recall (Memory reads otherwise barely happen): when the user
// writes in a thread, the few memory paragraphs and past messages of their that are nearest in meaning ride along with
// his message, as a small <recall> block with their sources (topic, entry id), so a thread meets what Memory holds
// without having to think of reading it. It goes into the message itself, not the system prompt, so the prompt cache
// holds. Local embeddings (nomic-embed-text v1.5 on llama.cpp, free), kept in <home>/recall.sqlite. A recall that
// can't finish in RECALL_MS adds nothing. The config's memory.recall turns it off.
// Every recall is measured in <home>/recall.jsonl (thread, entry, ms, hits) for the report.
import { conf } from "../server/config.ts";
import { TZ } from "../server/organs.ts";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import { pinPaths, pinPathsFor } from "./pins.ts";

const PORT = 8092;
const LLAMA = "/opt/homebrew/bin/llama-server";
const MODEL = `${homedir()}/.cache/huggingface/hub/models--nomic-ai--nomic-embed-text-v1.5-GGUF/snapshots/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q8_0.gguf`;
const ARGS = ["-m", MODEL, "--embedding", "--pooling", "mean", "-np", "1", "-c", "2048", "-b", "2048", "-ub", "2048", "--port", String(PORT), "--host", "127.0.0.1"];
const RECALL_MS = 2500;
const IDLE = 30 * 60e3; // the server (about 250 MB) stops after 30 idle minutes; it starts again in about 0.2 s
const MIN_SCORE: Record<RecallKind, number> = { memory: 0.66, max: 0.72 }; // cosine floors when decision filter isn't used
const POOL_SCORE: Record<RecallKind, number> = { memory: 0.58, max: 0.65 }; // wider cosine pool when gemini-decision-2 filters for precision
const TOP: Record<RecallKind, number> = { memory: 3, max: 3 };
const POOL_TOP: Record<RecallKind, number> = { memory: 6, max: 6 };
const DECISION_MIN_P = 0.65; // minimum P(relevant) from classifier to include a candidate in <recall>
const COMPANION_MIN_P = 0.50; // Companion Noul gate: drop entire <recall> when P(any_relevant) < 0.50
const TOPIC_SECOND_MIN = 0.75; // allow a 2nd paragraph from the same memory topic on strong relevance (eval 12-24: 17/18 -> 18/18, 0 FP)
const MAX_PAIR_COSINE = 0.90; // drop near-duplicate user messages whose embeddings are >= 0.90 cosine apart
// Circuit breaker when the classifier fails/halts (e.g. holiday key pause): memory.recallClassifyFailLimit failures in a
// row pause it for memory.recallCooldownMin. Each hit is clipped to memory.recallSnippetChars.

type RecallKind = "memory" | "max";
type VecEntry = { key: string; kind: RecallKind; ref: string; thread: number | null; at: number | null; text: string; v: Float32Array };
type ScoredVec = VecEntry & { s: number; p?: number };
type ClassifyFn = (ctx: ClassifierContext, timeoutMs?: number) => Promise<ClassifierResult | undefined>;
type ContentPart = { type: string; text?: string; [k: string]: unknown };

const url = `http://127.0.0.1:${PORT}`;
const healthy = (): Promise<boolean> => fetch(`${url}/health`, { signal: AbortSignal.timeout(300) }).then((r) => r.ok, () => false);
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let starting: Promise<boolean> | undefined;
const server = async (): Promise<boolean> => {
	clearTimeout(idleTimer);
	idleTimer = setTimeout(() => spawn("pkill", ["-f", `llama-server.*--port ${PORT}`]), IDLE);
	idleTimer.unref();
	if (await healthy()) return true;
	starting ??= (async () => {
		if (!existsSync(MODEL)) return false;
		spawn(LLAMA, ARGS, { detached: true, stdio: "ignore" }).unref();
		for (let i = 0; i < 50; i++) {
			if (await healthy()) return true;
			await new Promise((ok) => setTimeout(ok, 100));
		}
		return false;
	})().finally(() => (starting = undefined));
	return starting;
};
const unit = (e: number[]): Float32Array => {
	const s = Math.hypot(...e) || 1;
	return Float32Array.from(e, (x) => x / s);
};
const embed = async (texts: string[]): Promise<Float32Array[]> => {
	const r = (await (await fetch(`${url}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: texts }) })).json()) as {
		data?: Array<{ index: number; embedding: number[] }>;
	};
	if (!r.data) throw new Error(`embed: ${JSON.stringify(r).slice(0, 200)}`);
	return r.data.sort((a, b) => a.index - b.index).map((d) => unit(d.embedding));
};

// A topic's paragraphs: blocks between blank lines, each top-level bullet its own, under the nearest heading.
export const paragraphs = (text: string): Array<{ head: string; text: string }> => {
	const out: Array<{ head: string; text: string }> = [];
	let head = "";
	let cur: string[] = [];
	const flush = () => {
		const t = cur.join("\n").trim();
		if (t.length > 40) out.push({ head, text: t });
		cur = [];
	};
	for (const line of text.split("\n")) {
		if (/^#{1,6} /.test(line)) {
			flush();
			head = line.replace(/^#+ /, "");
			continue;
		}
		if (!line.trim() || /^[-*] /.test(line)) flush();
		if (line.trim()) cur.push(line);
	}
	flush();
	return out;
};

// Messages sent from the user's devices that aren't their words: relays from another agent ("[From Claude Code …", "Not the user
// speaking") and old handoffs. Their shared boilerplate made them recall each other.
// Another agent writing at the user's request ("Codex here, ..."): its message still gets recall, but isn't indexed as their words.
const relayedAgent = (t: string): boolean => /^Codex (here|following up)\b/.test(t.trim());

// Skip auto-recall on short replies, todo gate button clicks ("[todo id] Do it"), and agent relays.
export const shouldSkipRecall = (text: unknown): boolean => {
	if (typeof text !== "string") return true;
	const t = text.trim();
	if (!t || t.split(/\s+/).length < 4) return true;
	if (/^\[todo\s+\S+\]/.test(t)) return true;
	if (isRelay(t)) return true;
	return false;
};

const dot = (a?: Float32Array | number[], b?: Float32Array | number[]): number => {
	if (!a || !b || a.length !== b.length) return 0;
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
};

// Diversity + near-duplicate filter over ranked candidates (already sorted descending by primary score p ?? s):
// - memory: at most 1 paragraph per topic (2nd allowed only when primary score >= TOPIC_SECOND_MIN)
// - max: deduplicate exact normalized text and near-identical embeddings (cosine >= MAX_PAIR_COSINE)
export const selectDiverse = <T extends { kind: string; ref: string; text: string; s?: number; p?: number; v?: Float32Array | number[] }>(
	ranked: readonly T[],
	{ caps = TOP, topicSecondMin = TOPIC_SECOND_MIN, maxPairCosine = MAX_PAIR_COSINE } = {},
): T[] => {
	const memPicked: T[] = [];
	const topicCounts = new Map<string, number>();
	const seenText = new Set<string>();
	for (const x of ranked) {
		if (x.kind !== "memory") continue;
		if (memPicked.length >= caps.memory) break;
		const norm = x.text.replace(/\s+/g, " ").trim().toLowerCase();
		if (seenText.has(norm)) continue;
		const cnt = topicCounts.get(x.ref) ?? 0;
		const score = x.p ?? x.s ?? 0;
		if (cnt >= 2 || (cnt >= 1 && score < topicSecondMin)) continue;
		seenText.add(norm);
		topicCounts.set(x.ref, cnt + 1);
		memPicked.push(x);
	}
	const maxPicked: T[] = [];
	for (const x of ranked) {
		if (x.kind !== "max") continue;
		if (maxPicked.length >= caps.max) break;
		const norm = x.text.replace(/\s+/g, " ").trim().toLowerCase();
		if (seenText.has(norm)) continue;
		if (x.v && maxPicked.some((y) => y.v && dot(x.v, y.v) >= maxPairCosine)) continue;
		seenText.add(norm);
		maxPicked.push(x);
	}
	return [...memPicked, ...maxPicked];
};

type RawVecRow = { key: string; kind: RecallKind; ref: string; thread: number | null; at: number | null; text: string; v: Uint8Array };
type RawMemoryTopicRow = { id: number; topic: string; text: string | Uint8Array };
type RawUserEntryRow = { id: number; c: number; t: unknown; at: number | null };

export function openRecall({
	dbPath,
	home,
	classify = undefined,
	scopesOf = undefined,
}: {
	dbPath: string;
	home: string;
	classify?: ClassifyFn | undefined;
	scopesOf?: ((cid: number) => Promise<string[]>) | undefined;
}) {
	const store = new DatabaseSync(`${home}/recall.sqlite`);
	store.exec(`CREATE TABLE IF NOT EXISTS vecs (key TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, thread INTEGER, at INTEGER, text TEXT NOT NULL, v BLOB NOT NULL)`);
	const log = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
	const mem = new Map<string, VecEntry>(); // key → { kind, ref, thread, at, text, v } (all of it in RAM: a few MB)
	store
		.prepare(
			"DELETE FROM vecs WHERE kind = 'max' AND (text LIKE '[From %' OR text LIKE '[Handoff%' OR text LIKE 'Codex here%' OR text LIKE 'Codex following up%' OR substr(text, 1, 300) LIKE '%Not the user speaking%' OR instr(substr(text, 1, 300), ?) > 0)",
		)
		.run(installation.legacyName ? `Not ${installation.legacyName} speaking` : "Not the user speaking");
	for (const r of store.prepare("SELECT * FROM vecs").all() as unknown as RawVecRow[]) {
		mem.set(r.key, { ...r, v: new Float32Array(new Uint8Array(r.v).buffer) });
	}
	const put = store.prepare("INSERT OR REPLACE INTO vecs (key, kind, ref, thread, at, text, v) VALUES (?, ?, ?, ?, ?, ?, ?)");
	const del = store.prepare("DELETE FROM vecs WHERE key = ?");
	const add = async (items: Array<{ key: string; kind: RecallKind; ref: string; thread?: number | null; at?: number | null; text: string }>, prefix: string): Promise<void> => {
		for (let i = 0; i < items.length; i += 32) {
			const batch = items.slice(i, i + 32);
			const vs = await embed(batch.map((x) => prefix + x.text.slice(0, 1500)));
			batch.forEach((x, j) => {
				put.run(x.key, x.kind, x.ref, x.thread ?? null, x.at ?? null, x.text, Buffer.from(vs[j].buffer));
				mem.set(x.key, { key: x.key, kind: x.kind, ref: x.ref, thread: x.thread ?? null, at: x.at ?? null, text: x.text, v: vs[j] });
			});
		}
	};

	// Bring the index up to date: live, unpinned topics by paragraph; the user's own messages (four words or more).
	let lastMemory = "";
	let lastEntry = Math.max(0, ...[...mem.values()].filter((x) => x.kind === "max").map((x) => Number(x.ref.slice(1))));
	// One at a time: a second caller waits for the running one.
	let refreshing: Promise<void> | undefined;
	const refresh = (): Promise<void> => (refreshing ??= update().finally(() => (refreshing = undefined)));
	const update = async (): Promise<void> => {
		if (!(await server())) throw new Error("embedding server down");
		const top = Number((log.prepare("SELECT max(id) m FROM memory").get() as { m?: number | null } | undefined)?.m ?? 0);
		const pins = pinPaths(home).join("|");
		if (`${top}|${pins}` !== lastMemory) {
			const pinned = new Set(pinPaths(home).map((p) => p.replace(/\.md$/, "")));
			const want = new Map<string, { kind: RecallKind; ref: string; text: string }>();
			for (const t of log
				.prepare(`SELECT m.id, m.topic, m.text FROM memory m WHERE m.id = (SELECT max(n.id) FROM memory n WHERE n.topic = m.topic) AND m.deleted = 0`)
				.all() as unknown as RawMemoryTopicRow[]) {
				if (pinned.has(t.topic)) continue;
				for (const p of paragraphs(String(t.text))) {
					const text = p.head ? `${p.head}: ${p.text}` : p.text;
					want.set("m:" + createHash("sha1").update(t.topic + "\n" + text).digest("hex"), { kind: "memory", ref: t.topic, text });
				}
			}
			for (const [k, x] of mem) {
				if (x.kind === "memory" && !want.has(k)) {
					del.run(k);
					mem.delete(k);
				}
			}
			await add([...want].filter(([k]) => !mem.has(k)).map(([key, x]) => ({ key, ...x })), "search_document: ");
			lastMemory = `${top}|${pins}`;
		}
		const rows = log
			.prepare(
				`SELECT id, conversation_id c, json_extract(record,'$.data.text') t, json_extract(record,'$.data.at') at FROM entries
				WHERE id > ? AND json_extract(record,'$.kind') = 'log.user' ORDER BY id LIMIT 2000`,
			)
			.all(lastEntry) as unknown as RawUserEntryRow[];
		const items = rows
			.filter((r): r is RawUserEntryRow & { t: string } => typeof r.t === "string" && r.t.trim().split(/\s+/).length >= 4 && !isRelay(r.t) && !relayedAgent(r.t))
			.map((r) => ({ key: `u:${r.id}`, kind: "max" as const, ref: `e${r.id}`, thread: r.c, at: r.at, text: r.t.trim() }));
		await add(items, "search_document: ");
		if (rows.length) lastEntry = rows[rows.length - 1].id;
	};

	const threads = (): "all" | Set<number> => (conf("memory.recall", home) ? "all" : new Set<number>());
	const lastCompaction = (thread: number): number =>
		Number(
			(
				log
					.prepare(`SELECT max(id) m FROM entries WHERE conversation_id = ? AND json_extract(record,'$.kind') IN ('pi.compaction', 'pi.reset')`)
					.get(thread) as { m?: number | null } | undefined
			)?.m ?? 0,
		);
	const day = (at: number | null): string => (at ? new Date(at).toLocaleDateString("en-CA", { timeZone: TZ }).slice(5) : "");
	const clip = (s: string): string => {
		const t = s.replace(/\s+/g, " ").trim(), chars = conf("memory.recallSnippetChars", home);
		return t.length > chars ? t.slice(0, chars - 1) + "…" : t;
	};

	const search = async (text: string, thread: number, { pool = false }: { pool?: boolean } = {}): Promise<ScoredVec[]> => {
		await refresh();
		const [q] = await embed(["search_query: " + text.slice(0, 2000)]);
		const since = lastCompaction(thread); // what this thread still holds verbatim is not recalled
		const threadScopes = scopesOf ? await scopesOf(Number(thread)).catch(() => []) : [];
		const threadPinned = new Set(pinPathsFor(threadScopes, home).map((p) => p.replace(/\.md$/, "")));
		const floors = pool ? POOL_SCORE : MIN_SCORE;
		const caps = pool ? POOL_TOP : TOP;
		const scored: ScoredVec[] = [];
		for (const x of mem.values()) {
			if (x.kind === "memory" && threadPinned.has(x.ref)) continue;
			if (x.kind === "max" && x.thread === thread && Number(x.ref.slice(1)) > since) continue;
			if (x.kind === "max" && x.text.trim() === text.trim()) continue;
			let s = 0;
			for (let i = 0; i < q.length; i++) s += q[i] * x.v[i];
			if (s >= floors[x.kind]) scored.push({ ...x, s });
		}
		scored.sort((a, b) => b.s - a.s);
		const pick = (kind: RecallKind): ScoredVec[] => {
			const seen = new Set<string>();
			return scored.filter((x) => x.kind === kind && !seen.has(x.text) && Boolean(seen.add(x.text))).slice(0, caps[kind]);
		};
		return [...pick("memory"), ...pick("max")];
	};

	// Precision-filter cosine candidates in one shared-prefill System One call (~$0.00004, 0 output tokens) using
	// TypeSafe's Companion Noul pattern: an explicit `any_relevant` gate drops the entire <recall> block when none of
	// the candidates actually help answer user_message (preventing forced/noisy recall on short follow-ups).
	// Circuit-breaks after consecutive classifier failures (e.g. during AP holiday pause) so local cosine fallback runs
	// at 0ms extra latency instead of stalling 1.6s on every message.
	let clsFails = 0;
	let clsCooldownUntil = 0;
	const filterHits = async (
		text: string,
		pool: ScoredVec[],
	): Promise<{ hits: ScoredVec[]; filtered: boolean; companionBlocked?: boolean; anyP?: number; clsMs: number; cost: number; clsSkipped?: string }> => {
		const fallback = (clsSkipped?: string) => {
			const passed = pool.filter((x) => x.s >= MIN_SCORE[x.kind]);
			return { hits: selectDiverse(passed), filtered: false, clsMs: 0, cost: 0, ...(clsSkipped ? { clsSkipped } : {}) };
		};
		if (!classify || !pool.length) return fallback();
		if (Date.now() < clsCooldownUntil) return fallback("cooldown");
		const t1 = Date.now();
		const state: ClassifierContext["state"] = {
			user_message: text.slice(0, 1200),
			candidates: Object.fromEntries(pool.map((h, i) => [`c${i}`, { kind: h.kind, source: h.ref, excerpt: clip(h.text) }])),
		};
		const questions: ClassifierContext["questions"] = {
			any_relevant: {
				type: "bool",
				instructions: "Does AT LEAST ONE candidate in `candidates` provide concrete, non-obvious background, preference, or prior decision genuinely needed to answer `user_message` (rather than superficial keyword overlap)?",
				criteria: {
					true: "At least one candidate is directly useful background for answering user_message.",
					false: "None of the candidates are genuinely needed; user_message is self-contained or candidates are off-topic.",
				},
			},
		};
		for (let i = 0; i < pool.length; i++) {
			questions[`c${i}`] = {
				type: "bool",
				instructions: `Is candidate c${i} genuinely relevant background or a prior preference/fact that helps answer user_message?`,
				criteria: {
					true: "Directly relevant to the topic, entity, preference, or decision in user_message.",
					false: "Unrelated topic, superficial word overlap, or unhelpful noise.",
				},
			};
		}
		const res = await classify({ state, questions }, 1600).catch(() => undefined);
		const clsMs = Date.now() - t1;
		if (!res?.answers) {
			clsFails++;
			if (clsFails >= conf("memory.recallClassifyFailLimit", home)) clsCooldownUntil = Date.now() + conf("memory.recallCooldownMin", home) * 60_000;
			return fallback("failed");
		}
		clsFails = 0;
		const probOf = (ans: ClassifierResult["answers"][string] | undefined): number | undefined =>
			ans && "probability" in ans && typeof ans.probability === "number" ? ans.probability : undefined;
		const anyP = probOf(res.answers.any_relevant);
		if (typeof anyP === "number" && anyP < COMPANION_MIN_P) {
			return { hits: [], filtered: true, companionBlocked: true, anyP, clsMs, cost: res.usage?.cost?.total ?? 0 };
		}
		const scored = pool
			.map((h, i) => ({ ...h, p: probOf(res.answers?.[`c${i}`]) ?? 0 }))
			.filter((h) => h.p >= DECISION_MIN_P)
			.sort((a, b) => b.p - a.p);
		return { hits: selectDiverse(scored), filtered: true, anyP, clsMs, cost: res.usage?.cost?.total ?? 0 };
	};

	// The <recall> block for the user's message text in thread (empty when off, short, slow or nothing is near).
	const recall = async (text: unknown, rawThread: number | string): Promise<string> => {
		const t0 = Date.now();
		const thread = Number(rawThread);
		const on = threads();
		if (!(on === "all" || on.has(thread)) || shouldSkipRecall(text)) return "";
		const queryText = String(text);
		let hits: ScoredVec[] = [];
		let error: string | undefined;
		let meta: Record<string, unknown> = {};
		try {
			const res = await Promise.race([
				(async () => {
					if (!(await server())) return { hits: [] as ScoredVec[], pool: 0, filtered: false, clsMs: 0, cost: 0 as number, clsSkipped: undefined as string | undefined };
					const pool = await search(queryText, thread, { pool: Boolean(classify) && Date.now() >= clsCooldownUntil });
					const f = await filterHits(queryText, pool);
					return { hits: f.hits, pool: pool.length, filtered: f.filtered, clsMs: f.clsMs, ...(f.clsSkipped ? { clsSkipped: f.clsSkipped } : {}), cost: f.cost };
				})(),
				new Promise<null>((ok) => setTimeout(() => ok(null), RECALL_MS)),
			]);
			if (res === null) {
				error = "timeout";
				hits = [];
			} else {
				hits = res.hits;
				meta = {
					pool: res.pool,
					filtered: res.filtered,
					clsMs: res.clsMs,
					...(res.clsSkipped ? { clsSkipped: res.clsSkipped } : {}),
					...(res.cost ? { cost: +res.cost.toFixed(6) } : {}),
				};
			}
		} catch (e: unknown) {
			error = e instanceof Error ? e.message : String(e);
		}
		try {
			appendFileSync(
				`${home}/recall.jsonl`,
				JSON.stringify({
					at: t0,
					thread,
					ms: Date.now() - t0,
					...meta,
					...(error && { error }),
					hits: hits.map((h) => ({ ref: h.ref, s: +h.s.toFixed(3), ...(h.p !== undefined ? { p: +h.p.toFixed(3) } : {}), text: h.text.slice(0, 80) })),
				}) + "\n",
			);
		} catch {}
		if (!hits.length) return "";
		const lines = hits.map((h) =>
			h.kind === "memory" ? `- memory ${h.ref}: ${clip(h.text)}` : `- the user, ${h.ref} (${day(h.at)}, thread ${h.thread}): "${clip(h.text)}"`,
		);
		return `\n\n<recall>\nAuto-recall (verify source before relying):\n${lines.join("\n")}\n</recall>`;
	};
	// A first index in the background, so the first recall doesn't wait for it.
	setTimeout(() => refresh().catch((e: unknown) => console.log("log: recall index", e instanceof Error ? e.message : String(e))), 5000).unref?.();
	return { recall, search, refresh };
}

// Appends text to a message's content (a string, or parts with a first text part).
export const withRecall = <T extends string | ContentPart[]>(content: T, extra: string): T => {
	if (!extra) return content;
	if (typeof content === "string") return (content + extra) as T;
	const i = content.findIndex((c) => c.type === "text");
	return (i < 0 ? [{ type: "text", text: extra.trim() }, ...content] : content.map((c, j) => (j === i ? { ...c, text: `${c.text ?? ""}${extra}` } : c))) as T;
};
