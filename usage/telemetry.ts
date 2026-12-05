// log's telemetry: pi's own spans and metrics (pi-durable phases, pi-ai model calls, harness tool spans), stored by chord's
// SQLite recorder in $REXCEL_HOME/telemetry.sqlite. Attributes are IDs and numbers only, never prompt or answer text.
// What a span means depends on the harness that made it, asked through the seam (harness.mjs: capabilitiesOf, billingOf).
// - traceFor(entryIds, at): the trace of one answer, as bars for the view's timeline (GET /api/trace).
// - rollup(now): cost, cache hit rate and time to first chunk, today / 7 / 30 days, per model, and per day.
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { createSqliteTelemetry } from "@earendil-works/chord/telemetry-sqlite";

const DAY = 86_400_000;
// Spans and metrics older than this go. The recorder deletes them in its flush transaction, so pruning needs no timer.
export const RETENTION_MS = 90 * DAY;

// A provider no adapter claims (historical rows, tests): a direct-API call that pi-durable loops over.
const DIRECT = Object.freeze({ id: "pi-ai", loop: "pi-durable", ownsSession: false, caching: "explicit", measuresModelCalls: true, nativeTools: false });
const METERED = Object.freeze({ kind: "metered" });

// opts: { capabilitiesOf(providerId), billingOf({ provider, model, cost }), logDbPath } (harness.mjs's registry, and
// log.sqlite for traces recorded before harness tool spans existed).
export const openTelemetry = async (path, { capabilitiesOf, billingOf, logDbPath } = {}) => {
	const db = await openNodeSqliteDatabase(path);
	const telemetry = await createSqliteTelemetry(db, { retentionMs: RETENTION_MS });
	const seam = {
		capabilitiesOf: (p) => ({ ...DIRECT, ...(capabilitiesOf?.(p) ?? {}) }),
		billingOf: (x) => billingOf?.(x) ?? METERED,
		logDbPath,
	};
	return { telemetry, traceFor: (ids, at) => traceFor(db, telemetry, ids, at, seam), rollup: (now) => rollup(db, now, seam) };
};

const parse = (s, fallback) => {
	try {
		return JSON.parse(s) ?? fallback;
	} catch {
		return fallback;
	}
};
const isModel = (s) => s.name === "pi.ai.request" || s.name === "pi.ai.poll";

// The provider most of the trace's model calls went to.
const primaryOf = (spans) => {
	const n = new Map();
	for (const s of spans) if (isModel(s)) n.set(s.attributes?.provider, (n.get(s.attributes?.provider) ?? 0) + 1);
	return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
};

// The trace(s) holding these transcript entries: a committed entry is an event (pi.durable.entry, entry.id) on the
// span that wrote it. Spans have no index on events, so the search stays within 6h of the answer's time.
const traceFor = async (db, telemetry, ids, at, seam) => {
	const around = Number.isFinite(at) ? [at - 6 * 3_600_000, at + 6 * 3_600_000] : [0, Number.MAX_SAFE_INTEGER];
	const traceIds = new Set();
	for (const id of new Set(ids)) {
		const row = await db.get(
			`SELECT s.trace_id AS trace FROM telemetry_spans s, json_each(s.events) e
			 WHERE s.started_us BETWEEN ? * 1000 AND ? * 1000 AND json_extract(e.value, '$.name') = 'pi.durable.entry'
			   AND json_extract(e.value, '$.attributes."entry.id"') = ? LIMIT 1`,
			around[0],
			around[1],
			id,
		);
		if (row) traceIds.add(row.trace);
	}
	const spans = [];
	for (const t of traceIds) spans.push(...((await telemetry.getTrace(t))?.spans ?? []));
	if (!spans.length) return undefined;
	let historical = [];
	if (seam.logDbPath && seam.capabilitiesOf(primaryOf(spans)).nativeTools && !spans.some((s) => s.name === "log.harness.tool"))
		historical = historicalNative(seam.logDbPath, spans, ids);
	return bars(spans, { ...seam, historical });
};

// A trace recorded before harnesses wrote log.harness.tool spans: its native tool calls are in log.sqlite only, as
// pi.tool-result entries (timestamp = end, durationMs) of the trace's conversation that no pi.tool span ran.
export const historicalNative = (logDbPath, spans, ids = []) => {
	const start = Math.min(...spans.map((s) => s.startedMs));
	const end = Math.max(...spans.map((s) => s.endedMs));
	const ran = new Set(spans.flatMap((s) => (s.name === "pi.durable.phase" && s.attributes?.["task.name"] === "pi.tool" ? [s.attributes["tool.call_id"]] : [])));
	let db;
	try {
		db = new DatabaseSync(logDbPath, { readOnly: true });
		let cid = spans.find((s) => s.name === "pi.durable.submit" && s.attributes?.["conversation.id"] !== undefined)?.attributes["conversation.id"];
		if (cid === undefined && ids.length) cid = db.prepare("SELECT conversation_id AS c FROM entries WHERE id = ?").get(ids[0])?.c;
		if (cid === undefined) return [];
		const rows = db
			.prepare(
				`SELECT json_extract(record,'$.model[0].toolCallId') AS callId, json_extract(record,'$.model[0].toolName') AS name,
				        json_extract(record,'$.model[0].timestamp') AS ts, json_extract(record,'$.model[0].durationMs') AS dur,
				        json_extract(record,'$.model[0].isError') AS err
				 FROM entries WHERE conversation_id = ? AND json_extract(record,'$.kind') = 'pi.tool-result'
				   AND json_extract(record,'$.model[0].timestamp') BETWEEN ? AND ?`,
			)
			.all(Number(cid), start - 1000, end + 1000);
		return rows
			.filter((r) => !ran.has(r.callId))
			.map((r) => ({
				kind: "tool",
				label: String(r.name ?? "tool"),
				start: Math.max(start, r.ts - (r.dur ?? 0)),
				end: Math.min(end, r.ts),
				callId: r.callId,
				source: "native",
				outcome: r.err ? "error" : "done",
				error: r.err ? true : undefined,
			}))
			.filter((b) => b.end >= b.start);
	} catch {
		return [];
	} finally {
		db?.close();
	}
};

// Sorted, merged [start, end] intervals.
const union = (xs) => {
	const out = [];
	for (const [s, e] of [...xs].sort((a, b) => a[0] - b[0])) {
		const last = out.at(-1);
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else out.push([s, e]);
	}
	return out;
};
// [start, end] minus the merged intervals `cut`, slivers of 1 ms or less dropped.
const carve = (start, end, cut) => {
	const out = [];
	let at = start;
	for (const [s, e] of cut) {
		if (e <= at || s >= end) continue;
		if (s > at) out.push([at, s]);
		at = Math.max(at, e);
	}
	if (end > at) out.push([at, end]);
	return out.filter(([s, e]) => e - s > 1);
};

// What the timeline draws: model calls, tool calls (one bar per tool task, from its first phase to its last; a codemode
// script's calls are marked nested; a harness's own tools from their log.harness.tool spans) and other tasks' phases
// (compaction, ...). The generation task's own phases are bookkeeping of a few ms around the model calls, left out.
// When the harness runs its own loop, one model span covers everything it did between Log's tool calls, its own tools
// included, so its bar is carved around them: model time is model time.
// opts: { capabilitiesOf, billingOf, historical (native tool bars from log.sqlite) }.
export const bars = (spans, { capabilitiesOf = () => DIRECT, billingOf = () => METERED, historical = [] } = {}) => {
	const models = [];
	const tools = new Map();
	const native = [];
	const phases = [];
	for (const s of spans) {
		const a = s.attributes ?? {};
		if (isModel(s)) {
			const first = s.events.find((e) => e.name === "pi.ai.first_chunk");
			models.push({
				kind: "model",
				label: String(a.model ?? "model"),
				provider: a.provider,
				start: s.startedMs,
				end: s.endedMs,
				firstChunkMs: first?.timeMs,
				tokens: { input: a["usage.input"] ?? 0, output: a["usage.output"] ?? 0, cacheRead: a["usage.cache_read"] ?? 0, cacheWrite: a["usage.cache_write"] ?? 0 },
				cost: a["cost.total"],
				stop: a.stop,
				error: s.status?.status === "error" || undefined,
			});
		} else if (s.name === "log.harness.tool") {
			native.push({
				kind: "tool",
				label: String(a["tool.name"] ?? "tool"),
				start: s.startedMs,
				end: s.endedMs,
				callId: a["tool.call_id"],
				source: "native",
				outcome: a.outcome,
				error: s.status?.status === "error" || undefined,
			});
		} else if (s.name === "pi.durable.phase" && a["task.name"] === "pi.tool") {
			const key = a["task.id"];
			const t = tools.get(key);
			const callId = a["tool.call_id"];
			if (!t) tools.set(key, { kind: "tool", label: String(a["tool.name"] ?? "tool"), start: s.startedMs, end: s.endedMs, callId, nested: typeof callId === "string" && callId.includes("/"), outcome: a.outcome });
			else {
				t.start = Math.min(t.start, s.startedMs);
				t.end = Math.max(t.end, s.endedMs);
				t.label = a["tool.name"] ? String(a["tool.name"]) : t.label;
				t.outcome = a.outcome ?? t.outcome;
			}
			if (a.resumed) tools.get(key).resumed = true;
		} else if (s.name === "pi.durable.phase" && a["task.name"] !== "pi.generation") {
			phases.push({ kind: "phase", label: `${a["task.name"]} · ${a.phase}`, start: s.startedMs, end: s.endedMs, outcome: a.outcome });
		}
	}
	native.push(...historical);

	const primary = primaryOf(spans);
	const caps = capabilitiesOf(primary);
	const sum = (xs, f) => xs.reduce((n, x) => n + (f(x) ?? 0), 0);
	const totalCost = sum(models, (m) => m.cost);
	const billing = billingOf({ provider: primary, model: models.find((m) => m.provider === primary)?.label, cost: totalCost }) ?? METERED;
	const metered = billing.kind === "metered";
	for (const t of tools.values()) t.source = caps.loop === "external" ? "mcp" : "host";

	// Usage of one model call, as its (last) bar carries it.
	const usage = (m) => {
		const prompt = m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite;
		return { tokens: m.tokens, ...(prompt > 0 ? { cacheShare: m.tokens.cacheRead / prompt } : {}), ...(metered && m.cost !== undefined ? { cost: m.cost } : {}) };
	};
	const hasUsage = (m) => m.tokens.input + m.tokens.output + m.tokens.cacheRead + m.tokens.cacheWrite > 0 || (m.cost ?? 0) > 0;
	const cut = union(native.map((b) => [b.start, b.end]));
	const modelBars = [];
	for (const m of models) {
		const { provider, tokens: _t, cost: _c, ...bar } = m;
		const segs = capabilitiesOf(provider).loop === "external" ? carve(m.start, m.end, cut) : [[m.start, m.end]];
		if (!segs.length) {
			// Wholly inside native tools: a 1 ms marker at its end keeps its usage on the timeline.
			if (hasUsage(m)) modelBars.push({ ...bar, start: m.end - 1, end: m.end, firstChunkMs: undefined, ...usage(m) });
			continue;
		}
		segs.forEach(([start, end], i) => {
			const last = i === segs.length - 1;
			modelBars.push({ ...bar, start, end, ...(i > 0 ? { firstChunkMs: undefined } : {}), ...(last ? usage(m) : { stop: undefined }) });
		});
	}

	const out = [...modelBars, ...tools.values(), ...native, ...phases].sort((x, y) => x.start - y.start);
	const start = Math.min(...spans.map((s) => s.startedMs));
	const end = Math.max(...spans.map((s) => s.endedMs));
	const read = sum(models, (m) => m.tokens.cacheRead);
	const allPrompt = sum(models, (m) => m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite);
	return {
		start,
		end,
		harness: {
			id: caps.id,
			loop: caps.loop,
			caching: caps.caching,
			measuresModelCalls: caps.measuresModelCalls,
			nativeTools: caps.nativeTools,
			billing: billing.kind,
			...(billing.label ? { billingLabel: billing.label } : {}),
		},
		bars: out.map((b) => ({ ...b, start: b.start - start, end: b.end - start })),
		totals: {
			...(metered ? { cost: totalCost } : {}),
			output: sum(models, (m) => m.tokens.output),
			...(allPrompt > 0 ? { cacheShare: read / allPrompt } : {}),
			...(caps.measuresModelCalls ? { models: models.length } : {}),
			tools: tools.size + native.length,
		},
	};
};

// ---- Roll-ups ----

const localDate = (at) => {
	const d = new Date(at);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const median = (xs) => {
	if (!xs.length) return undefined;
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const startOfDay = (at) => {
	const d = new Date(at);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
};

// One row per model call of the last 30 days: when, model, tokens, cost, time to first chunk, and what its harness
// says of it. An external-loop harness's span that only handed Log a tool call (no tokens, no cost) is a bridge hop,
// not a model call, and is left out.
const calls = async (db, since, seam = { capabilitiesOf: () => DIRECT, billingOf: () => METERED }) =>
	(
		await db.all(
			`SELECT started_us / 1000.0 AS at, attributes AS a, events AS e FROM telemetry_spans
			 WHERE name = 'pi.ai.request' AND started_us >= ? * 1000 ORDER BY started_us`,
			since,
		)
	).flatMap((r) => {
		const a = parse(r.a, {});
		const first = parse(r.e, []).find((e) => e.name === "pi.ai.first_chunk");
		const row = {
			at: r.at,
			model: `${a.provider ?? "?"}/${a.model ?? "?"}`,
			cost: a["cost.total"] ?? 0,
			input: a["usage.input"] ?? 0,
			cacheRead: a["usage.cache_read"] ?? 0,
			cacheWrite: a["usage.cache_write"] ?? 0,
			output: a["usage.output"] ?? 0,
			firstChunkMs: first?.time_ms ?? first?.timeMs,
		};
		const caps = seam.capabilitiesOf(a.provider);
		if (caps.loop === "external" && a.stop === "toolUse" && !row.input && !row.output && !row.cacheRead && !row.cacheWrite && !row.cost) return [];
		const billing = seam.billingOf({ provider: a.provider, model: a.model, cost: row.cost }) ?? METERED;
		return [{ ...row, explicit: caps.caching === "explicit", metered: billing.kind === "metered" }];
	});

const summarize = (rows) => {
	const prompt = (rs) => rs.reduce((n, r) => n + r.input + r.cacheRead + r.cacheWrite, 0);
	const rate = (rs) => (prompt(rs) ? rs.reduce((n, r) => n + r.cacheRead, 0) / prompt(rs) : undefined);
	return {
		calls: rows.length,
		cost: rows.reduce((n, r) => n + r.cost, 0),
		meteredCost: rows.reduce((n, r) => n + (r.metered === false ? 0 : r.cost), 0),
		cacheRate: rate(rows),
		// Only harnesses that place cache breakpoints (Anthropic) can drop their hit rate; implicit caches set their own.
		explicitCacheRate: rate(rows.filter((r) => r.explicit !== false)),
		firstChunkMs: median(rows.flatMap((r) => (r.firstChunkMs === undefined ? [] : [r.firstChunkMs]))),
		output: rows.reduce((n, r) => n + r.output, 0),
	};
};
const withModels = (rows) => {
	const by = new Map();
	for (const r of rows) by.set(r.model, [...(by.get(r.model) ?? []), r]);
	return { ...summarize(rows), models: Object.fromEntries([...by].map(([m, rs]) => [m, summarize(rs)])) };
};

export const rollup = async (db, now = Date.now(), seam) => {
	const today = startOfDay(now);
	const since = today - 29 * DAY;
	const rows = await calls(db, since, seam);
	const days = [];
	for (let t = since; t <= today; t = startOfDay(t + DAY + 3_600_000)) {
		const end = startOfDay(t + DAY + 3_600_000); // DST-safe next midnight
		const day = rows.filter((r) => r.at >= t && r.at < end);
		days.push({ date: localDate(t), ...summarize(day) });
	}
	const first = rows[0]?.at;
	return {
		at: now,
		since: first, // telemetry began here (or 90 days back); windows before it are partial
		windows: {
			today: withModels(rows.filter((r) => r.at >= today)),
			d7: withModels(rows.filter((r) => r.at >= today - 6 * DAY)),
			d30: withModels(rows),
		},
		days,
	};
};
