// Quota state per provider, recorded as data only (briefs/BRIEF-usage-quota-record.md; the usage view comes later).
// - Anthropic: pi-ai's `onResponse` stream option gives each HTTP response's headers; the `anthropic-ratelimit-*` ones
//   (unified-* too, on subscription auth) become `quota.*` attributes on the request's telemetry span.
// - Gemini AI Pro (agy): an `Individual quota reached` / 429 answer, and each pro/key plan switch, is a row of
//   log_state "quota" (one record per line). agy.mjs parses the text; this file appends and reports.
// - quotaReport() is GET /api/usage/quota: the latest state, the last exhaustion, and turns/tokens since the reset.
import { TZ } from "./organs.mjs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { append, lines } from "./state.mjs";

const WEEK = 7 * 86_400_000;

// anthropic-ratelimit-tokens-remaining -> quota.tokens.remaining; unified-5h-utilization -> quota.unified.5h.utilization.
// quota.status and quota.reset are the unified ones when present, else the requests'.
export const quotaAttrs = (headers = {}) => {
	const a = {};
	for (const [k, v] of Object.entries(headers)) {
		const m = /^anthropic-ratelimit-(.+)$/i.exec(k);
		if (m) a[`quota.${m[1].toLowerCase().replaceAll("-", ".")}`] = v !== "" && Number.isFinite(Number(v)) ? Number(v) : String(v);
	}
	const pick = (name) => a[`quota.unified.${name}`] ?? a[`quota.requests.${name}`] ?? a[`quota.tokens.${name}`];
	for (const name of ["status", "reset"]) if (pick(name) !== undefined) a[`quota.${name}`] = pick(name);
	return a;
};

// Wrap models.streamSimple/stream so every Anthropic response's headers land on the request's span (options.telemetry).
// Installed before cuttable() so compaction's completeSimple goes through it too.
export const recordQuota = (models, { onAttrs } = {}) => {
	for (const fn of ["streamSimple", "stream"]) {
		if (typeof models[fn] !== "function") continue;
		const inner = models[fn].bind(models);
		models[fn] = (model, context, options = {}) => {
			if (model?.provider !== "anthropic") return inner(model, context, options);
			const prior = options.onResponse;
			const onResponse = async (res, m) => {
				try {
					const attrs = quotaAttrs(res?.headers);
					if (Object.keys(attrs).length) {
						options.telemetry?.setAttributes?.(attrs);
						onAttrs?.(attrs);
					}
				} catch {}
				return prior?.(res, m);
			};
			return inner(model, context, { ...options, onResponse });
		};
	}
	return models;
};

export const appendQuota = (home, row) => {
	append("quota", row, home, Number.isFinite(row.at) ? row.at : Date.now());
	return row;
};
export const readQuota = (home) => lines("quota", home);

// The known 29 Nov exhaustion (AI Pro 429 at about 11:03 EST, reset Fri 4 Dec about 05:17 EST), written once.
export const backfill = (home) => {
	if (readQuota(home).some((r) => r.backfill)) return;
	appendQuota(home, { at: Date.UTC(2026, 10, 29, 16, 3), provider: "agy", plan: "pro", kind: "exhausted", resetsAt: Date.UTC(2026, 11, 4, 10, 17), raw: "Individual quota reached (backfilled by hand: 429 at ~11:03 EST 29 Nov, reset ~Fri 4 Dec 05:17 EST)", backfill: true });
};

const SPANS = `SELECT started_us / 1000.0 AS at, attributes AS a FROM telemetry_spans WHERE name = 'pi.ai.request' AND started_us / 1000.0 >= ? ORDER BY started_us`;
// A turn is on the paid key by its own tag, not by the plan now: billed (cost > 0) or a model id ending "@key".
export const isKeyTurn = (a) => (a["cost.total"] ?? 0) > 0 || [a.model, a["response.model"], a.responseModel].some((m) => String(m ?? "").endsWith("@key"));
const sum = (acc, a) => {
	for (const [k, f] of [["input", "usage.input"], ["cacheRead", "usage.cache_read"], ["cacheWrite", "usage.cache_write"], ["output", "usage.output"]]) acc.tokens[k] += a[f] ?? 0;
	acc.usd += a["cost.total"] ?? 0;
	acc.turns++;
};

// The unified headers per window: utilization (0..1), status, reset (epoch s) for 5h, 7d and overage, the claim that
// decides the status, and whether overage is being used.
export const unifiedWindows = (q) => {
	const w = (k) => ({ utilization: q[`quota.unified.${k}.utilization`], status: q[`quota.unified.${k}.status`], resetsAt: q[`quota.unified.${k}.reset`] !== undefined ? q[`quota.unified.${k}.reset`] * 1000 : undefined });
	return { windows: { "5h": w("5h"), "7d": w("7d"), overage: w("overage") }, representativeClaim: q["quota.unified.representative.claim"], overageInUse: String(q["quota.unified.overage.in.use"]) === "true" };
};

// One short live-state string per plan id, for the model control (briefs/BRIEF-plan-state.md). Times are New York, "Fri 05:17".
const NY = (ms, withTime) => {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms).map((x) => [x.type, x.value]));
	return withTime ? `${p.weekday} ${p.hour}:${p.minute}` : p.weekday;
};
export const planStates = (report, now = Date.now()) => {
	const { windows, overageInUse } = report?.anthropic ?? {};
	let claude;
	if (windows) {
		const named = ["5h", "7d"].map((k) => ({ k, ...windows[k] })).filter((x) => x.utilization !== undefined || x.status);
		const pct = (x) => `${x.k} ${Math.round((x.utilization ?? (x.status === "rejected" ? 1 : 0)) * 100)}%`;
		const rejected = named.find((x) => x.status === "rejected");
		if (rejected && !overageInUse) claude = `capped until ${rejected.resetsAt ? NY(rejected.resetsAt, true) : "reset"}`;
		else if (named.length) {
			const top = rejected ?? named.reduce((a, b) => ((b.utilization ?? 0) > (a.utilization ?? 0) ? b : a));
			claude = pct(top) + (rejected ? " · overage on" : "");
			if ((top.utilization ?? 0) > 0.8 && top.resetsAt) claude += ` · resets ${NY(top.resetsAt)}`;
		}
	}
	const ex = report?.agy?.lastExhaustion;
	return {
		...(claude && { claude }),
		"ai-pro": ex?.resetsAt > now ? `capped until ${NY(ex.resetsAt, true)}` : "weekly cap",
		"api-key": "billed per token",
	};
};

// opts: { home, telemetryPath?, now?, prices, since? (ms: local midnight, for `today`), claudeCode? (claudecode.mjs calls since then) } (prices: agy.mjs's NEON_KEY_PRICES, $ per million tokens).
export const quotaReport = ({ home, telemetryPath = join(home, "telemetry.sqlite"), now = Date.now(), prices, since, claudeCode }) => {
	const rows = readQuota(home);
	const exhausted = rows.filter((r) => r.kind === "exhausted").sort((a, b) => a.at - b.at);
	const last = exhausted.at(-1);
	const planRows = rows.filter((r) => r.kind === "plan").sort((a, b) => a.at - b.at);
	// The plan in force at a time: the latest switch before it ("pro" before any).
	const planNow = (at) => planRows.findLast((r) => r.at <= at)?.to ?? planRows[0]?.from ?? "pro";
	const anchor = last?.resetsAt ? last.resetsAt - WEEK : now - WEEK;
	const fresh = () => ({ turns: 0, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, usd: 0 });
	const agy = { pro: fresh(), key: fresh() };
	const anthropic = fresh();
	const today = { anthropic: fresh(), claudeCode: fresh(), agyPro: fresh(), agyKey: fresh() };
	let latest;
	try {
		const db = new DatabaseSync(telemetryPath, { readOnly: true });
		try {
			for (const r of db.prepare(SPANS).all(Math.min(anchor, now - WEEK, since ?? Infinity))) {
				const a = JSON.parse(r.a ?? "{}");
				const key = isKeyTurn(a);
				if (a.provider === "agy") {
					if (r.at >= anchor) sum(agy[key ? "key" : "pro"], a);
					if (since !== undefined && r.at >= since) sum(today[key ? "agyKey" : "agyPro"], a);
				} else if (a.provider === "anthropic") {
					if (r.at >= now - WEEK) sum(anthropic, a);
					if (since !== undefined && r.at >= since) sum(today.anthropic, a);
				}
			}
			// The headers sit on the span the request was made under (options.telemetry), whatever its name.
			const q = db.prepare(`SELECT started_us / 1000.0 AS at, attributes AS a FROM telemetry_spans WHERE attributes LIKE '%"quota.%' ORDER BY started_us DESC LIMIT 1`).get();
			if (q) latest = { at: q.at, ...Object.fromEntries(Object.entries(JSON.parse(q.a)).filter(([k]) => k.startsWith("quota."))) };
		} finally {
			db.close();
		}
	} catch {}
	for (const c of claudeCode ?? []) sum(today.claudeCode, { "usage.input": (c.tokens?.input ?? 0) + (c.tokens?.cacheWrite ?? 0), "usage.cache_read": c.tokens?.cacheRead, "usage.output": c.tokens?.output, "cost.total": c.cost });
	const windows = latest && unifiedWindows(latest);
	const equiv = (t) => (t.input * prices.input + t.output * prices.output + t.cacheRead * prices.cacheRead + t.cacheWrite * prices.cacheWrite) / 1e6;
	const lastExhaustion = last && { at: last.at, plan: last.plan, resetsAt: last.resetsAt, resetsInMs: last.resetsAt ? last.resetsAt - now : undefined, raw: last.raw, backfill: last.backfill };
	const report = {
		at: now,
		...(since !== undefined && { today: { since, ...today, agyPro: { ...today.agyPro, usd: 0, paidKeyEquivalentUsd: equiv(today.agyPro.tokens) } } }),
		anthropic: { latest, ...windows, last7d: anthropic },
		agy: {
			plan: planNow(now),
			latest: rows.at(-1),
			lastExhaustion,
			since: anchor,
			plans: { pro: { ...agy.pro, usd: 0, paidKeyEquivalentUsd: equiv(agy.pro.tokens) }, key: { ...agy.key, paidKeyEquivalentUsd: equiv(agy.key.tokens), billedUsd: agy.key.usd } },
		},
	};
	return { ...report, plans: planStates(report, now) };
};
