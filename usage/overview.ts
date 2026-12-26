// Fast, unified Usage overview & 7-day Health rollup (GET /api/usage/overview?day=YYYY-MM-DD).
// Binary-searches entries(id) for the window start so a single read-only SQLite pass finishes in ~80 ms (cached 15 s),
// surfacing AP/Personal payer attribution, stacked hourly composition, cache anatomy, Decisions API ROI, thread context
// health, and Reactions history.
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { WorkspaceTree } from "../server/activity.ts";
import { dayStartMs, localDay } from "../server/organs.ts";
import { price } from "./claudecode.ts";
import { readPiWorkerJobs } from "./pi-jobs.ts";
import { buildShadowRoutingSnapshot, classifyPayerFunding, summarizeFunding } from "./shadow-routing.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * DAY_MS;

type Tok = { input: number; cacheRead: number; cacheWrite: number; output: number };
const emptyTok = (): Tok => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const addTok = (a: Tok, b: Partial<Tok>) => {
	a.input += b.input ?? 0;
	a.cacheRead += b.cacheRead ?? 0;
	a.cacheWrite += b.cacheWrite ?? 0;
	a.output += b.output ?? 0;
};
const hitRate = (t: Tok) => {
	const denom = t.input + t.cacheRead + t.cacheWrite;
	return denom > 0 ? t.cacheRead / denom : 0;
};
const round1 = (x: number) => Math.round(x * 10) / 10;
const round2 = (x: number) => Math.round(x * 100) / 100;
const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

const readJsonl = (path: string, sinceMs: number) => {
	if (!existsSync(path)) return [];
	const out: any[] = [];
	try {
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line) continue;
			try {
				const j = JSON.parse(line);
				if ((j.at ?? 0) >= sinceMs) out.push(j);
			} catch {}
		}
	} catch {}
	return out;
};

const threadTitles = (db: DatabaseSync): Map<number, string> => {
	const m = new Map<number, string>([[1, "Main chat"]]);
	try {
		const rows = db
			.prepare(
				`SELECT d.owner_id AS thread, json_extract(r.content,'$.title') AS title
				FROM documents d
				JOIN document_revisions r ON r.document_id = d.id AND r.kind = 'base'
				WHERE d.scope_kind = 'conversation' AND d.kind IN ('"rexcel.artifact"','"rexcel.room"','rexcel.artifact','rexcel.room')
				ORDER BY d.owner_id, d.id, r.seq`,
			)
			.all() as any[];
		for (const r of rows) if (r.thread !== 1 && typeof r.title === "string" && r.title) m.set(Number(r.thread), r.title);
	} catch {}
	return m;
};

// Binary-search entries(id) for the first id near targetMs (returns an id slightly before targetMs so nothing is missed).
const findStartId = (db: DatabaseSync, targetMs: number): number => {
	const bounds: any = db.prepare("SELECT min(id) lo, max(id) hi FROM entries").get();
	if (!bounds?.lo || !bounds?.hi) return 0;
	let lo = Number(bounds.lo);
	let hi = Number(bounds.hi);
	const tsAt = db.prepare(
		"SELECT coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at'), json_extract(record,'$.at')) ts FROM entries WHERE id >= ? AND coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at'), json_extract(record,'$.at')) IS NOT NULL LIMIT 1",
	);
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const r: any = tsAt.get(mid);
		const ts = Number(r?.ts ?? 0);
		if (!ts || ts < targetMs) lo = mid + 1;
		else hi = mid;
	}
	return Math.max(0, lo - 500);
};

const anthropicModelLabel = (model: string) => {
	const m = model.replace(/^anthropic\//, "");
	if (m === "claude-opus-5-6") return "Opus 5.6";
	if (m === "claude-opus-5-5") return "Opus 5.5";
	if (m === "claude-fable-5-2") return "Fable 5.2";
	if (m === "claude-fable-5-1") return "Fable 5.1";
	if (m === "claude-sonnet-5-6") return "Sonnet 5.6";
	if (m === "claude-sonnet-5-5") return "Sonnet 5.5";
	if (m === "claude-haiku-5-5") return "Haiku 5.5";
	return m || "Opus 5.6";
};

const anthropicAccountLookup = (db: DatabaseSync): ((ts: number) => "ap" | "personal") => {
	const switches: { at: number; from: "ap" | "personal"; to: "ap" | "personal" }[] = [];
	let current: "ap" | "personal" = "ap";
	try {
		const rows = db.prepare("SELECT key, value FROM log_state WHERE store = 'anthropic'").all() as any[];
		for (const r of rows) {
			try {
				const v = JSON.parse(r.value);
				if (r.key === "account" && v?.account === "personal") current = "personal";
				else if (String(r.key).startsWith("switch:") && typeof v?.at === "number")
					switches.push({ at: v.at, from: v.from === "personal" ? "personal" : "ap", to: v.to === "personal" ? "personal" : "ap" });
			} catch {}
		}
	} catch {}
	switches.sort((a, b) => a.at - b.at);
	if (!switches.length) return () => current;
	return (ts: number) => {
		let acct: "ap" | "personal" = switches[0].from;
		for (const s of switches) {
			if (s.at > ts) break;
			acct = s.to;
		}
		return acct;
	};
};

// Classify a model call from log.sqlite into its payer & billing bucket.
const bucketOf = (provider: string, model: string, agyIsKey: boolean, anthropicAcct: "ap" | "personal" = "ap") => {
	if (provider === "anthropic") {
		const personal = anthropicAcct === "personal";
		return {
			id: personal ? "anthropic-threads-personal" : "anthropic-threads",
			label: "Anthropic · Log threads",
			model: anthropicModelLabel(model),
			who: personal ? "Personal" : "AP",
			billing: "Plan",
			harness: "pi",
			metered: false,
		};
	}
	if (provider === "google") {
		if (model.includes("decision")) return { id: "google-decision", label: "Gemini API · Decision 2", model: "gemini-decision-2", who: "AP", billing: "Metered", harness: "pi", metered: true };
		if (model.includes("helium")) return { id: "google-helium", label: "Gemini API · Helium", model: "gemini-4-helium", who: "AP", billing: "Metered", harness: "pi", metered: true };
		return { id: "google-api", label: "Gemini API · Neon", model: model || "gemini-4-neon", who: "AP", billing: "Metered", harness: "pi", metered: true };
	}
	if (provider === "agy") {
		return agyIsKey
			? { id: "agy-key", label: "Gemini API · agy", model: model || "gemini-4-neon", who: "AP", billing: "Metered", harness: "agy", metered: true }
			: { id: "agy-pro", label: "Gemini AI Pro · agy", model: model || "gemini-4-neon", who: "Personal", billing: "Plan", harness: "agy", metered: false };
	}
	if (provider === "openai") return { id: "openai", label: "OpenAI · ChatGPT", model: model || "gpt-6.2-sol", who: "AP", billing: "Plan", harness: "pi", metered: false };
	return { id: `other-${provider}`, label: `${provider} · ${model}`, model, who: "AP", billing: "Metered", harness: "pi", metered: true };
};

type CallRow = {
	cid: number;
	ts: number;
	provider: string;
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costIn: number;
	costOut: number;
	costCR: number;
	costCW: number;
	costTotal: number;
};

type TrafficBalance = {
	windowDays: number;
	totals: {
		turns: number;
		thirdTurns: number;
		thirdSharePct: number;
		midTurnSteers: number;
		thirdSteers: number;
		fyiSteers: number;
		maxSteers: number;
		totalInterruptions: number;
		copyTurns: number;
		copyQuietTurns: number;
		copyQuietPct: number;
		copyUsd: number;
		quietTurns: number;
		quietUsd: number;
		topNonMainHub: { id: number; title: string; thirdTurns: number; thirdSharePct: number } | null;
	};
	threads: Array<{
		id: number;
		title: string;
		turns: number;
		wakeSharePct: number;
		thirdTurns: number;
		thirdSharePct: number;
		midTurnSteers: number;
		thirdSteers: number;
		fyiSteers: number;
		maxSteers: number;
		totalInterruptions: number;
		copyTurns: number;
		copyQuietPct: number;
		copyUsd: number;
		quietTurns: number;
		quietUsd: number;
		avgFirstCtx: number;
		usd: number;
		usdSharePct: number;
	}>;
	history: Array<{
		day: string;
		turns: number;
		thirdTurns: number;
		thirdSharePct: number;
		midTurnSteers: number;
		thirdSteers: number;
		fyiSteers: number;
		totalInterruptions: number;
		copyTurns: number;
		quietTurns: number;
		usd: number;
		thirdUsd: number;
		topHubId: number | null;
		topHubTitle: string | null;
		topHubTurns: number;
		topHubSharePct: number;
	}>;
};

// Single indexed SQL pass returning both model calls for cost/cache anatomy and 7-day traffic balance / daily hub history.
const queryEntriesSince = (
	db: DatabaseSync,
	minId: number,
	from: number,
	to: number,
	weekFrom: number,
	now: number,
	titles: Map<number, string>,
): { calls: CallRow[]; balance: TrafficBalance } => {
	const rows = db
		.prepare(
			`SELECT
				id,
				conversation_id cid,
				json_extract(record, '$.kind') kind,
				coalesce(json_extract(record, '$.model[0].timestamp'), json_extract(record, '$.data.at')) ts,
				json_extract(record, '$.data.by') by_who,
				json_extract(record, '$.data.how') how_field,
				json_extract(record, '$.data.kind') msg_kind,
				coalesce(json_extract(record, '$.data.steer'), 0) steer_flag,
				json_extract(record, '$.byTaskId') by_task,
				json_extract(record, '$.model[0].stopReason') stop_reason,
				substr(coalesce(json_extract(record, '$.data.text'), ''), 1, 24) head,
				coalesce(json_extract(record, '$.model[0].provider'), '') provider,
				coalesce(json_extract(record, '$.model[0].model'), '') model,
				coalesce(json_extract(record, '$.model[0].usage.input'), 0) input,
				coalesce(json_extract(record, '$.model[0].usage.output'), 0) output,
				coalesce(json_extract(record, '$.model[0].usage.cacheRead'), 0) cacheRead,
				coalesce(json_extract(record, '$.model[0].usage.cacheWrite'), 0) cacheWrite,
				coalesce(json_extract(record, '$.model[0].usage.cost.input'), 0) costIn,
				coalesce(json_extract(record, '$.model[0].usage.cost.output'), 0) costOut,
				coalesce(json_extract(record, '$.model[0].usage.cost.cacheRead'), 0) costCR,
				coalesce(json_extract(record, '$.model[0].usage.cost.cacheWrite'), 0) costCW,
				json_extract(record, '$.model[0].usage.cost.total') costTotal,
				case when json_extract(record, '$.kind') = 'pi.assistant' and coalesce(json_extract(record, '$.model[0].stopReason'), '') != 'toolUse' then
					(select group_concat(json_extract(v.value, '$.text'), '') from json_each(json_extract(record, '$.model[0].content')) v where json_extract(v.value, '$.type') = 'text') end txt
			FROM entries
			WHERE id >= ?
				AND json_extract(record, '$.kind') IN ('pi.assistant', 'pi.tool-result', 'log.user', 'log.third', 'log.event')
			ORDER BY id`,
		)
		.all(minId) as any[];

	const calls: CallRow[] = [];
	const curTrig = new Map<number, { id: number; cause: string; source: string }>();
	const lastEv = new Map<number, { kind: string; stopReason: string }>();
	const turns = new Map<string, { cid: number; cause: string; source: string; at: number; firstCtx: number; usd: number; lastTxt: string }>();
	const steers: Array<{ cid: number; at: number; cause: string; isFyi: boolean }> = [];

	for (const r of rows) {
		const cid = Number(r.cid);
		const kind = String(r.kind);
		const ts = Number(r.ts ?? 0);
		const prev = lastEv.get(cid);
		const by = String(r.by_who ?? "");
		const how = String(r.how_field ?? "");
		const msgKind = String(r.msg_kind ?? "");
		const isInput = kind === "log.user" || kind === "log.third" || kind === "log.event";
		const isSteer =
			isInput &&
			r.by_task != null &&
			(prev?.kind === "pi.tool-result" ||
				(prev?.kind === "pi.assistant" && prev.stopReason === "toolUse") ||
				(kind === "log.third" && (by === "mail" || how === "mail" || how === "steer" || Number(r.steer_flag) === 1)));

		if (isSteer) {
			if (ts >= weekFrom && ts <= now) {
				const cause =
					kind === "log.user"
						? "max"
						: kind === "log.event" || by.startsWith("Rexcel") || by.startsWith("Usage (flow)")
							? "machine"
							: "talk";
				steers.push({ cid, at: ts, cause, isFyi: msgKind === "fyi" });
			}
		} else if (kind === "log.user") {
			curTrig.set(cid, { id: Number(r.id), cause: "max", source: "max" });
		} else if (kind === "log.event") {
			const isWake = String(r.head ?? "").startsWith("[event · daily round]");
			curTrig.set(cid, { id: Number(r.id), cause: isWake ? "wake" : "machine", source: isWake ? "wake" : "machine" });
		} else if (kind === "log.third") {
			if (by.startsWith("Rexcel") || by.startsWith("Usage (flow)")) {
				curTrig.set(cid, { id: Number(r.id), cause: "machine", source: "machine" });
			} else {
				const head = String(r.head ?? "");
				const source = head.startsWith("Copy:") ? "copy" : by === "mail" ? "mail-sweep" : by === "Something's wrong" ? "external" : "tell";
				curTrig.set(cid, { id: Number(r.id), cause: "talk", source });
			}
		} else if (kind === "pi.assistant") {
			const costTotal = Number(r.costTotal ?? 0);
			if (ts >= from && ts < to) {
				calls.push({
					cid,
					ts,
					provider: String(r.provider),
					model: String(r.model),
					input: Number(r.input),
					output: Number(r.output),
					cacheRead: Number(r.cacheRead),
					cacheWrite: Number(r.cacheWrite),
					costIn: Number(r.costIn),
					costOut: Number(r.costOut),
					costCR: Number(r.costCR),
					costCW: Number(r.costCW),
					costTotal,
				});
			}
			if (r.costTotal != null && ts >= weekFrom && ts <= now) {
				const trig = curTrig.get(cid) ?? { id: 0, cause: "machine", source: "machine" };
				const key = `${cid}:${trig.id}`;
				let t = turns.get(key);
				if (!t) {
					t = { cid, cause: trig.cause, source: trig.source, at: ts, firstCtx: Number(r.input) + Number(r.cacheRead) + Number(r.cacheWrite), usd: 0, lastTxt: "" };
					turns.set(key, t);
				}
				t.usd += costTotal;
				if (typeof r.txt === "string") t.lastTxt = r.txt;
			}
		}
		lastEv.set(cid, { kind, stopReason: String(r.stop_reason ?? "") });
	}
	calls.sort((a, b) => a.cid - b.cid || a.ts - b.ts);

	// Aggregate 7-day fleet concentration, separate mid-turn steers, and daily hub trajectory.
	type ThreadAgg = {
		turns: number;
		thirdTurns: number;
		midTurnSteers: number;
		thirdSteers: number;
		fyiSteers: number;
		maxSteers: number;
		copyTurns: number;
		copyQuiet: number;
		copyUsd: number;
		quietTurns: number;
		quietUsd: number;
		ctxSum: number;
		usd: number;
	};
	type DayAgg = {
		turns: number;
		thirdTurns: number;
		midTurnSteers: number;
		thirdSteers: number;
		fyiSteers: number;
		copyTurns: number;
		quietTurns: number;
		usd: number;
		thirdUsd: number;
		thirdByThread: Map<number, number>;
	};
	const blankThread = (): ThreadAgg => ({
		turns: 0,
		thirdTurns: 0,
		midTurnSteers: 0,
		thirdSteers: 0,
		fyiSteers: 0,
		maxSteers: 0,
		copyTurns: 0,
		copyQuiet: 0,
		copyUsd: 0,
		quietTurns: 0,
		quietUsd: 0,
		ctxSum: 0,
		usd: 0,
	});
	const blankDay = (): DayAgg => ({
		turns: 0,
		thirdTurns: 0,
		midTurnSteers: 0,
		thirdSteers: 0,
		fyiSteers: 0,
		copyTurns: 0,
		quietTurns: 0,
		usd: 0,
		thirdUsd: 0,
		thirdByThread: new Map(),
	});
	const byThread = new Map<number, ThreadAgg>();
	const byDay = new Map<string, DayAgg>();
	let allTurns = 0,
		allThird = 0,
		allSteers = 0,
		allThirdSteers = 0,
		allFyiSteers = 0,
		allMaxSteers = 0,
		allCopy = 0,
		allCopyQuiet = 0,
		allCopyUsd = 0,
		allQuiet = 0,
		allQuietUsd = 0,
		allUsd = 0;

	for (const t of turns.values()) {
		const isThird = t.cause === "talk";
		const isCopy = t.source === "copy";
		const isQuiet = t.lastTxt.trim() === "·";
		allTurns++;
		allUsd += t.usd;
		if (isThird) allThird++;
		if (isCopy) {
			allCopy++;
			allCopyUsd += t.usd;
			if (isQuiet) allCopyQuiet++;
		}
		if (isQuiet) {
			allQuiet++;
			allQuietUsd += t.usd;
		}
		let tr = byThread.get(t.cid);
		if (!tr) {
			tr = blankThread();
			byThread.set(t.cid, tr);
		}
		tr.turns++;
		tr.ctxSum += t.firstCtx;
		tr.usd += t.usd;
		if (isThird) tr.thirdTurns++;
		if (isCopy) {
			tr.copyTurns++;
			tr.copyUsd += t.usd;
			if (isQuiet) tr.copyQuiet++;
		}
		if (isQuiet) {
			tr.quietTurns++;
			tr.quietUsd += t.usd;
		}
		const dayKey = localDay(t.at);
		let dr = byDay.get(dayKey);
		if (!dr) {
			dr = blankDay();
			byDay.set(dayKey, dr);
		}
		dr.turns++;
		dr.usd += t.usd;
		if (isThird) {
			dr.thirdTurns++;
			dr.thirdUsd += t.usd;
			dr.thirdByThread.set(t.cid, (dr.thirdByThread.get(t.cid) ?? 0) + 1);
		}
		if (isCopy) dr.copyTurns++;
		if (isQuiet) dr.quietTurns++;
	}

	for (const s of steers) {
		allSteers++;
		if (s.cause === "talk") allThirdSteers++;
		if (s.cause === "max") allMaxSteers++;
		if (s.isFyi) allFyiSteers++;
		let tr = byThread.get(s.cid);
		if (!tr) {
			tr = blankThread();
			byThread.set(s.cid, tr);
		}
		tr.midTurnSteers++;
		if (s.cause === "talk") tr.thirdSteers++;
		if (s.cause === "max") tr.maxSteers++;
		if (s.isFyi) tr.fyiSteers++;
		const dayKey = localDay(s.at);
		let dr = byDay.get(dayKey);
		if (!dr) {
			dr = blankDay();
			byDay.set(dayKey, dr);
		}
		dr.midTurnSteers++;
		if (s.cause === "talk") dr.thirdSteers++;
		if (s.isFyi) dr.fyiSteers++;
	}

	const threadRows = [...byThread.entries()]
		.map(([id, r]) => ({
			id,
			title: titles.get(id) ?? `Thread ${id}`,
			turns: r.turns,
			wakeSharePct: allTurns > 0 ? round1((100 * r.turns) / allTurns) : 0,
			thirdTurns: r.thirdTurns,
			thirdSharePct: allThird > 0 ? round1((100 * r.thirdTurns) / allThird) : 0,
			midTurnSteers: r.midTurnSteers,
			thirdSteers: r.thirdSteers,
			fyiSteers: r.fyiSteers,
			maxSteers: r.maxSteers,
			totalInterruptions: r.turns + r.midTurnSteers,
			copyTurns: r.copyTurns,
			copyQuietPct: r.copyTurns > 0 ? Math.round((100 * r.copyQuiet) / r.copyTurns) : 0,
			copyUsd: round2(r.copyUsd),
			quietTurns: r.quietTurns,
			quietUsd: round2(r.quietUsd),
			avgFirstCtx: r.turns > 0 ? Math.round(r.ctxSum / r.turns) : 0,
			usd: round2(r.usd),
			usdSharePct: allUsd > 0 ? round1((100 * r.usd) / allUsd) : 0,
		}))
		.sort((a, b) => b.thirdTurns - a.thirdTurns || b.midTurnSteers - a.midTurnSteers || b.usd - a.usd);

	const topNonMain = threadRows.find((r) => r.id !== 1 && r.thirdTurns > 0) ?? null;
	const history = [...byDay.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([day, d]) => {
			let topId: number | null = null;
			let topTurns = 0;
			for (const [cid, n] of d.thirdByThread) {
				if (n > topTurns || (n === topTurns && (topId == null || cid < topId))) {
					topId = cid;
					topTurns = n;
				}
			}
			return {
				day,
				turns: d.turns,
				thirdTurns: d.thirdTurns,
				thirdSharePct: d.turns > 0 ? round1((100 * d.thirdTurns) / d.turns) : 0,
				midTurnSteers: d.midTurnSteers,
				thirdSteers: d.thirdSteers,
				fyiSteers: d.fyiSteers,
				totalInterruptions: d.turns + d.midTurnSteers,
				copyTurns: d.copyTurns,
				quietTurns: d.quietTurns,
				usd: round2(d.usd),
				thirdUsd: round2(d.thirdUsd),
				topHubId: topId,
				topHubTitle: topId != null ? titles.get(topId) ?? `Thread ${topId}` : null,
				topHubTurns: topTurns,
				topHubSharePct: d.thirdTurns > 0 ? round1((100 * topTurns) / d.thirdTurns) : 0,
			};
		});

	return {
		calls,
		balance: {
			windowDays: 7,
			totals: {
				turns: allTurns,
				thirdTurns: allThird,
				thirdSharePct: allTurns > 0 ? round1((100 * allThird) / allTurns) : 0,
				midTurnSteers: allSteers,
				thirdSteers: allThirdSteers,
				fyiSteers: allFyiSteers,
				maxSteers: allMaxSteers,
				totalInterruptions: allTurns + allSteers,
				copyTurns: allCopy,
				copyQuietTurns: allCopyQuiet,
				copyQuietPct: allCopy > 0 ? Math.round((100 * allCopyQuiet) / allCopy) : 0,
				copyUsd: round2(allCopyUsd),
				quietTurns: allQuiet,
				quietUsd: round2(allQuietUsd),
				topNonMainHub: topNonMain
					? { id: topNonMain.id, title: topNonMain.title, thirdTurns: topNonMain.thirdTurns, thirdSharePct: topNonMain.thirdSharePct }
					: null,
			},
			threads: threadRows.slice(0, 10),
			history,
		},
	};
};

const queryCc = (db: DatabaseSync, from: number, to: number) => {
	const out: { ts: number; cost: number; account: "ap" | "personal"; tokens: Tok }[] = [];
	const rows = db
		.prepare(
			`SELECT value FROM log_state
			WHERE store = 'cc-call'
				AND json_extract(value, '$.at') >= ?
				AND json_extract(value, '$.at') < ?`,
		)
		.all(from, to) as any[];
	for (const r of rows) {
		const c = JSON.parse(r.value);
		const t = c.tokens ?? {};
		out.push({
			ts: Number(c.at),
			cost: price(c.model, t) ?? 0,
			account: c.account === "personal" ? "personal" : "ap",
			tokens: { input: t.input ?? 0, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0, output: t.output ?? 0 },
		});
	}
	return out;
};

type ScriptCall = { ts: number; thread: number; provider: string; model: string; cost: number; tokens: Tok };
// Models a thread's script called itself (llm_query in codemode): they write no entry, only a request span under a
// pi.tool phase (the `queries` view).
const queryScriptCalls = (home: string, from: number, to: number): ScriptCall[] => {
	const path = `${home}/telemetry.sqlite`;
	if (!existsSync(path)) return [];
	const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
	try {
		const rows = db
			.prepare(
				`SELECT r.started_us / 1000.0 ts, r.attributes a,
					(SELECT json_extract(s.attributes, '$."conversation.id"') FROM telemetry_spans s WHERE s.trace_id = r.trace_id AND s.name = 'pi.durable.submit' LIMIT 1) thread
				FROM telemetry_spans r JOIN telemetry_spans p ON p.id = r.parent_id
				WHERE r.name = 'pi.ai.request' AND r.started_us >= ? AND r.started_us < ?
					AND json_extract(p.attributes, '$."task.name"') = 'pi.tool' AND json_extract(r.attributes, '$."cost.total"') > 0`,
			)
			.all(from * 1000, to * 1000) as any[];
		return rows.map((r) => {
			const a = JSON.parse(r.a);
			return {
				ts: Number(r.ts),
				thread: Number(r.thread) || 0,
				provider: String(a.provider ?? ""),
				model: String(a.model ?? ""),
				cost: Number(a["cost.total"]),
				tokens: { input: a["usage.input"] ?? 0, output: a["usage.output"] ?? 0, cacheRead: a["usage.cache_read"] ?? 0, cacheWrite: a["usage.cache_write"] ?? 0 },
			};
		});
	} finally {
		db.close();
	}
};

const queryLaptops = (db: DatabaseSync, from: number, to: number) => {
	const rows = db
		.prepare(
			`SELECT coalesce(json_extract(value, '$.host'), '?') host,
				sum(coalesce(json_extract(value, '$.cost'), 0)) usd,
				count(*) calls
			FROM log_state
			WHERE store = 'cc-otel'
				AND json_extract(value, '$.ev') = 'api_request'
				AND json_extract(value, '$.at') >= ?
				AND json_extract(value, '$.at') < ?
			GROUP BY 1`,
		)
		.all(from, to) as any[];
	let ap = 0, mbp = 0, other = 0, calls = 0;
	for (const r of rows) {
		const u = Number(r.usd) || 0;
		calls += Number(r.calls) || 0;
		if (r.host === "ap") ap += u;
		else if (r.host === "mbp") mbp += u;
		else other += u;
	}
	return { usd: round2(ap + mbp + other), ap: round2(ap), mbp: round2(mbp), other: round2(other), calls };
};

// Classify uncached prompt tokens (explicit cacheWrite on Anthropic, uncached input on Google/OpenAI) into
// cold wake (>1h idle), warm bust (>20k uncached within 1h when prev prompt >40k, cacheRead < 60% of prev,
// and prompt didn't shrink >50% as in a compaction or lean wake), or normal incremental turn.
const classifyCalls = (calls: CallRow[]) => {
	const prevByCid = new Map<number, CallRow>();
	return calls.map((c) => {
		const prev = prevByCid.get(c.cid);
		prevByCid.set(c.cid, c);
		const dt = prev ? c.ts - prev.ts : Infinity;
		const uncached = c.cacheWrite + c.input;
		const prompt = uncached + c.cacheRead;
		const prevPrompt = prev ? prev.input + prev.cacheRead + prev.cacheWrite : 0;
		let cwKind: "cold" | "bust" | "turn" = "turn";
		if (uncached > 0) {
			if (!prev || dt > HOUR_MS) cwKind = "cold";
			else if (dt < HOUR_MS && uncached > 20_000 && prevPrompt > 40_000 && c.cacheRead < prevPrompt * 0.6 && prompt >= prevPrompt * 0.5) cwKind = "bust";
		}
		return { ...c, cwKind };
	});
};

export function createOverview({ home, getQuota, getTree }: { home: string; getQuota: (since?: number) => any; getTree?: () => WorkspaceTree }) {
	const cache = new Map<string, { at: number; value: any }>();

	const compute = (dayStr: string) => {
		const now = Date.now();
		const todayStr = localDay(now);
		const day = /^\d{4}-\d{2}-\d{2}$/.test(dayStr) ? dayStr : todayStr;
		const from = dayStartMs(day);
		const to = from + DAY_MS;
		const prevFrom = from - DAY_MS;
		const weekFrom = now - WEEK_MS;
		const isToday = day === todayStr;

		const db = new DatabaseSync(`${home}/log.sqlite`, { readOnly: true, timeout: 5000 });
		try {
			const titles = threadTitles(db);
			const accountAt = anthropicAccountLookup(db);
			const quota = getQuota(isToday ? from : undefined);

			// Single fast indexed SQL pass covering both 7-day health window and selected day + yesterday.
			const earliest = Math.min(prevFrom, weekFrom);
			const latest = Math.max(to, now + 1000);
			const startId = findStartId(db, earliest);
			const scanned = queryEntriesSince(db, startId, earliest, latest, weekFrom, now, titles);
			const allCalls = classifyCalls(scanned.calls);
			const balance = scanned.balance;

			const dayCalls = allCalls.filter((c) => c.ts >= from && c.ts < to);
			const prevCalls = allCalls.filter((c) => c.ts >= prevFrom && c.ts < from);
			const weekCalls = allCalls.filter((c) => c.ts >= weekFrom && c.ts <= now);

			const allCc = queryCc(db, prevFrom, to);
			const dayCc = allCc.filter((c) => c.ts >= from && c.ts < to);
			const prevCc = allCc.filter((c) => c.ts >= prevFrom && c.ts < from);
			const allPiJobs = readPiWorkerJobs(`${home}/jobs`, { from: prevFrom, to });
			const dayPiJobs = allPiJobs.filter((j) => j.at >= from && j.at < to);
			const prevPiJobs = allPiJobs.filter((j) => j.at >= prevFrom && j.at < from);
			const laptops = queryLaptops(db, from, to);
			const allScripts = queryScriptCalls(home, prevFrom, to);

			// Payer breakdown for selected day
			const payerMap = new Map<
				string,
				{
					id: string;
					label: string;
					model: string;
					who: string;
					billing: string;
					harness: string;
					metered: boolean;
					turns: number;
					tokens: Tok;
					usd: number;
					cacheReadUsd: number;
					cacheWriteUsd: number;
					cacheWriteUnknown: boolean;
				}
			>();
			const touchPayer = (meta: any) => {
				const cur = payerMap.get(meta.id);
				if (cur) return cur;
				const next = { ...meta, turns: 0, tokens: emptyTok(), usd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, cacheWriteUnknown: false };
				payerMap.set(meta.id, next);
				return next;
			};

			const hourly = Array.from({ length: 24 }, (_, h) => ({
				hour: h,
				start: from + h * HOUR_MS,
				anthropic: 0,
				claudeCode: 0,
				geminiApi: 0,
				geminiPro: 0,
				cacheRead: 0,
				cacheWrite: 0,
				io: 0,
				tokens: 0,
				calls: 0,
			}));

			const threadDay = new Map<number, { id: number; title: string; calls: number; usd: number; ctxSum: number; tokens: Tok; cwUsd: number; coldUsd: number; busts: number }>();
			const allTok = emptyTok();

			for (const c of dayCalls) {
				// Skip 0-token intermediate agy tool-step entries (agy puts full turn usage on the final assistant entry).
				const hasTok = c.input + c.cacheRead + c.cacheWrite + c.output > 0;
				if (c.provider === "agy" && !hasTok && c.costTotal === 0) continue;
				const agyIsKey = c.provider === "agy" ? c.costTotal > 0 : false;
				const meta = bucketOf(c.provider, c.model, agyIsKey, c.provider === "anthropic" ? accountAt(c.ts) : "ap");
				const p = touchPayer(meta);
				p.turns++;
				p.usd += c.costTotal;
				p.cacheReadUsd += c.costCR;
				if (c.provider === "anthropic" || c.costCW > 0) p.cacheWriteUsd += c.costCW;
				else if (c.provider === "google" || c.provider === "agy") p.cacheWriteUnknown = true;
				addTok(p.tokens, c);
				addTok(allTok, c);

				const h = Math.max(0, Math.min(23, Math.floor((c.ts - from) / HOUR_MS)));
				const hb = hourly[h];
				hb.calls++;
				hb.tokens += c.input + c.cacheRead + c.cacheWrite + c.output;
				hb.cacheRead += c.costCR;
				hb.cacheWrite += c.costCW;
				hb.io += c.costIn + c.costOut;
				if (c.provider === "anthropic") hb.anthropic += c.costTotal;
				else if (c.provider === "google" || (c.provider === "agy" && agyIsKey)) hb.geminiApi += c.costTotal;
				else if (c.provider === "agy") hb.geminiPro += c.costTotal;
				else hb.anthropic += c.costTotal;

				let t = threadDay.get(c.cid);
				if (!t) {
					t = { id: c.cid, title: titles.get(c.cid) ?? `Thread ${c.cid}`, calls: 0, usd: 0, ctxSum: 0, tokens: emptyTok(), cwUsd: 0, coldUsd: 0, busts: 0 };
					threadDay.set(c.cid, t);
				}
				t.calls++;
				t.usd += c.costTotal;
				t.ctxSum += c.input + c.cacheRead + c.cacheWrite;
				addTok(t.tokens, c);
				const uncachedUsd = c.costCW + c.costIn;
				t.cwUsd += uncachedUsd;
				if (c.cwKind === "cold") t.coldUsd += uncachedUsd;
				if (c.cwKind === "bust") t.busts++;
			}

			for (const c of allScripts) {
				if (c.ts < from) continue;
				const p = touchPayer(bucketOf(c.provider, c.model, false, c.provider === "anthropic" ? accountAt(c.ts) : "ap"));
				p.turns++;
				p.usd += c.cost;
				p.cacheWriteUnknown = true;
				addTok(p.tokens, c.tokens);
				addTok(allTok, c.tokens);
				const hb = hourly[Math.max(0, Math.min(23, Math.floor((c.ts - from) / HOUR_MS)))];
				hb.calls++;
				hb.tokens += c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output;
				hb.io += c.cost;
				if (c.provider === "google") hb.geminiApi += c.cost;
				else hb.anthropic += c.cost;
				const t = threadDay.get(c.thread);
				if (t) t.usd += c.cost;
			}

			if (dayCc.length) {
				for (const c of dayCc) {
					const personal = c.account === "personal";
					const p = touchPayer({
						id: personal ? "anthropic-cc-personal" : "anthropic-cc",
						label: "Anthropic · Claude Code",
						model: "Workers / CLI",
						who: personal ? "Personal" : "AP",
						billing: "Plan",
						harness: "cc",
						metered: false,
					});
					p.turns++;
					p.usd += c.cost;
					p.cacheWriteUnknown = true;
					addTok(p.tokens, c.tokens);
					addTok(allTok, c.tokens);
					const h = Math.max(0, Math.min(23, Math.floor((c.ts - from) / HOUR_MS)));
					const hb = hourly[h];
					hb.calls++;
					hb.claudeCode += c.cost;
					hb.tokens += c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output;
					hb.cacheRead += c.cost * 0.55;
					hb.cacheWrite += c.cost * 0.25;
					hb.io += c.cost * 0.2;
				}
			}

			for (const j of dayPiJobs) {
				const personal = j.account === "personal";
				const isHelium = j.model.includes("helium");
				const p = touchPayer(
					isHelium
						? {
								id: personal ? "google-helium-personal" : "google-helium",
								label: "Gemini API · Helium",
								model: "gemini-4-helium",
								who: personal ? "Personal" : "AP",
								billing: "Metered",
								harness: "pi",
								metered: true,
							}
						: {
								id: personal ? "google-api-personal" : "google-api",
								label: "Gemini API · Neon",
								model: j.model || "gemini-4-neon",
								who: personal ? "Personal" : "AP",
								billing: "Metered",
								harness: "pi",
								metered: true,
							},
				);
				p.turns += j.calls;
				p.usd += j.cost;
				p.cacheWriteUnknown = true;
				addTok(p.tokens, j.tokens);
				addTok(allTok, j.tokens);
				const h = Math.max(0, Math.min(23, Math.floor((j.at - from) / HOUR_MS)));
				const hb = hourly[h];
				hb.calls += j.calls;
				hb.geminiApi += j.cost;
				hb.tokens += j.tokens.input + j.tokens.cacheRead + j.tokens.cacheWrite + j.tokens.output;
				const crWeight = j.tokens.cacheRead * (isHelium ? 0.075 : 0.15);
				const ioWeight = j.tokens.input * (isHelium ? 1.5 : 3) + j.tokens.output * (isHelium ? 7.5 : 15);
				const totalWeight = crWeight + ioWeight;
				const crShare = totalWeight > 0 ? crWeight / totalWeight : 0;
				hb.cacheRead += j.cost * crShare;
				hb.io += j.cost * (1 - crShare);
			}

			const dayRecall = readJsonl(`${home}/recall.jsonl`, from).filter((r) => r.at < to && r.filtered);
			const dayTriage = readJsonl(`${home}/mail-triage.jsonl`, from).filter((r) => r.at < to);
			const decCallsDay = dayRecall.length + dayTriage.length;
			const decCostDay = dayRecall.reduce((s, r) => s + (r.cost ?? 0), 0) + dayTriage.reduce((s, r) => s + (r.cost ?? 0), 0);
			if (decCallsDay > 0) {
				const p = touchPayer({ id: "google-decision", label: "Gemini API · Decision 2", model: "gemini-decision-2", who: "AP", billing: "Metered", harness: "pi", metered: true });
				p.turns += decCallsDay;
				p.usd += decCostDay;
				p.cacheWriteUnknown = true;
				p.tokens.input += Math.round(decCostDay * 10_000_000);
			}

			const anthropicOverage = Boolean(quota?.anthropic?.overageInUse);
			const anthropicVerified = Boolean(quota?.anthropic?.windows?.["5h"] || quota?.anthropic?.windows?.["7d"]);
			const order = ["anthropic-threads", "anthropic-threads-personal", "anthropic-cc", "anthropic-cc-personal", "google-api", "google-api-personal", "google-helium", "google-helium-personal", "google-decision", "agy-key", "agy-pro", "openai"];
			const payers = [...payerMap.values()]
				.sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99))
				.map((p) => {
					const isAnthropic = p.id.startsWith("anthropic-");
					const funding = classifyPayerFunding({
						id: p.id,
						usd: p.usd,
						overageActive: isAnthropic && anthropicOverage,
						entitlementVerified: isAnthropic && anthropicVerified,
						now,
					});
					const { cacheWriteUnknown, ...rest } = p;
					return {
						...rest,
						usd: round4(p.usd),
						cacheHitRate: round4(hitRate(p.tokens)),
						cacheReadUsd: round4(p.cacheReadUsd),
						cacheWriteUsd: cacheWriteUnknown ? ("unknown" as const) : round4(p.cacheWriteUsd),
						...funding,
					};
				});

			const fundingSummary = summarizeFunding(payers);
			const shadow = buildShadowRoutingSnapshot({ home, tree: getTree?.(), quota, observedPayers: payers, now });

			const meteredUsd = payers.filter((p) => p.metered).reduce((s, p) => s + p.usd, 0);
			const planEquivUsd = payers.filter((p) => !p.metered).reduce((s, p) => s + p.usd, 0);
			const totalUsd = meteredUsd + planEquivUsd;
			const yesterdayTotalUsd =
				prevCalls.reduce((s, c) => s + c.costTotal, 0) +
				prevCc.reduce((s, c) => s + c.cost, 0) +
				prevPiJobs.reduce((s, j) => s + j.cost, 0) +
				allScripts.reduce((s, c) => s + (c.ts < from ? c.cost : 0), 0);

			// 7-day Health rollup
			const anatomy = { cacheWriteColdUsd: 0, cacheWriteBustUsd: 0, cacheWriteTurnUsd: 0, cacheReadUsd: 0, outputUsd: 0, inputUsd: 0, bustCount: 0, coldCount: 0 };
			const weekTok = emptyTok();
			const weekThreads = new Map<number, { id: number; title: string; calls: number; usd: number; ctxSum: number; tokens: Tok; coldUsd: number; bustUsd: number; busts: number }>();
			for (const c of weekCalls) {
				addTok(weekTok, c);
				const uncachedUsd = c.costCW + c.costIn;
				anatomy.cacheReadUsd += c.costCR;
				anatomy.outputUsd += c.costOut;
				if (c.cwKind === "cold") {
					anatomy.cacheWriteColdUsd += uncachedUsd;
					if (uncachedUsd > 0.01) anatomy.coldCount++;
				} else if (c.cwKind === "bust") {
					anatomy.cacheWriteBustUsd += uncachedUsd;
					anatomy.bustCount++;
				} else {
					anatomy.cacheWriteTurnUsd += c.costCW;
					anatomy.inputUsd += c.costIn;
				}
				let t = weekThreads.get(c.cid);
				if (!t) {
					t = { id: c.cid, title: titles.get(c.cid) ?? `Thread ${c.cid}`, calls: 0, usd: 0, ctxSum: 0, tokens: emptyTok(), coldUsd: 0, bustUsd: 0, busts: 0 };
					weekThreads.set(c.cid, t);
				}
				t.calls++;
				t.usd += c.costTotal;
				t.ctxSum += c.input + c.cacheRead + c.cacheWrite;
				addTok(t.tokens, c);
				if (c.cwKind === "cold") t.coldUsd += uncachedUsd;
				if (c.cwKind === "bust") {
					t.bustUsd += uncachedUsd;
					t.busts++;
				}
			}

			const weekRecall = readJsonl(`${home}/recall.jsonl`, weekFrom);
			const filteredRecall = weekRecall.filter((r) => r.filtered);
			const weekTriage = readJsonl(`${home}/mail-triage.jsonl`, weekFrom);
			const decisions = {
				recall: {
					runs: weekRecall.length,
					filtered: filteredRecall.length,
					poolTotal: filteredRecall.reduce((s, r) => s + (r.pool ?? 0), 0),
					keptTotal: filteredRecall.reduce((s, r) => s + (r.hits?.length ?? 0), 0),
					avgClsMs: filteredRecall.length ? Math.round(filteredRecall.reduce((s, r) => s + (r.clsMs ?? 0), 0) / filteredRecall.length) : 0,
					cost: round4(filteredRecall.reduce((s, r) => s + (r.cost ?? 0), 0)),
				},
				mail: {
					total: weekTriage.length,
					deferred: weekTriage.filter((r) => r.action === "defer").length,
					delivered: weekTriage.filter((r) => r.action === "deliver").length,
					cost: round4(weekTriage.reduce((s, r) => s + (r.cost ?? 0), 0)),
				},
			};

			const reactions = (db.prepare("SELECT key, value FROM log_state WHERE store = 'reaction' ORDER BY at DESC LIMIT 16").all() as any[]).map((r) => {
				const v = JSON.parse(r.value);
				return {
					key: r.key,
					rule: v.rule,
					thread: v.thread,
					title: titles.get(Number(v.thread)) ?? `Thread ${v.thread}`,
					at: v.at,
					value: v.value,
					after: v.after,
					line: v.line,
					reaction: v.reaction,
				};
			});

			const formatThread = (t: any) => ({
				id: t.id,
				title: t.title,
				calls: t.calls,
				usd: round2(t.usd),
				avgContext: t.calls ? Math.round(t.ctxSum / t.calls) : 0,
				cacheHitRate: round4(hitRate(t.tokens)),
				coldUsd: round2(t.coldUsd),
				busts: t.busts,
			});

			return {
				at: now,
				day,
				isToday,
				from,
				to,
				summary: {
					totalUsd: round2(totalUsd),
					planEquivUsd: round2(planEquivUsd),
					meteredUsd: round2(meteredUsd),
					yesterdayTotalUsd: round2(yesterdayTotalUsd),
					cacheHitRate: round4(hitRate(allTok)),
					calls: dayCalls.length + dayCc.length + dayPiJobs.reduce((s, j) => s + j.calls, 0) + decCallsDay,
					tokens: allTok,
					laptops,
					funding: fundingSummary,
				},
				quota: {
					anthropic: quota?.anthropic ?? null,
					agy: quota?.agy ?? null,
				},
				payers,
				shadow,
				hourly: hourly.map((h) => ({
					...h,
					anthropic: round4(h.anthropic),
					claudeCode: round4(h.claudeCode),
					geminiApi: round4(h.geminiApi),
					geminiPro: round4(h.geminiPro),
					cacheRead: round4(h.cacheRead),
					cacheWrite: round4(h.cacheWrite),
					io: round4(h.io),
				})),
				threads: [...threadDay.values()].sort((a, b) => b.usd - a.usd).slice(0, 12).map(formatThread),
				health: {
					windowDays: 7,
					totalUsd: round2(weekCalls.reduce((s, c) => s + c.costTotal, 0)),
					calls: weekCalls.length,
					cacheHitRate: round4(hitRate(weekTok)),
					anatomy: {
						cacheWriteColdUsd: round2(anatomy.cacheWriteColdUsd),
						cacheWriteBustUsd: round2(anatomy.cacheWriteBustUsd),
						cacheWriteTurnUsd: round2(anatomy.cacheWriteTurnUsd),
						cacheReadUsd: round2(anatomy.cacheReadUsd),
						outputUsd: round2(anatomy.outputUsd),
						inputUsd: round2(anatomy.inputUsd),
						bustCount: anatomy.bustCount,
						coldCount: anatomy.coldCount,
					},
					threads: [...weekThreads.values()].sort((a, b) => b.usd - a.usd).slice(0, 12).map(formatThread),
					balance,
					decisions,
					reactions,
				},
			};
		} finally {
			db.close();
		}
	};

	return (dayStr?: string) => {
		const key = dayStr && /^\d{4}-\d{2}-\d{2}$/.test(dayStr) ? dayStr : localDay();
		const hit = cache.get(key);
		if (hit && Date.now() - hit.at < 15_000) return hit.value;
		const value = compute(key);
		cache.set(key, { at: Date.now(), value });
		if (cache.size > 16) cache.delete(cache.keys().next().value!);
		return value;
	};
}
