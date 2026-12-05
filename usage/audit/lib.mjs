// Shared raw readers and the published price table for the cost audit (analysis/cost-audit.md).
// Independent by design: no import of costhistory.mjs, telemetry.mjs or cost.mjs, and no use of pi-ai's price table
// (1-prices.mjs reads that one only to compare it). Every database is opened read-only.
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { DatabaseSync } from "node:sqlite";

export const HOME = process.env.REXCEL_HOME ?? `${process.env.HOME}/.rexcel`;
// Where ~/.claude/projects lives. An agy shell sets HOME to ~/.agy-personal or ~/.agy-key, which has no .claude, so fall
// back to the account's real home (as places.mjs does); an explicit HOME that has one, or a fixture's REXCEL_HOME with
// its own HOME, is respected.
export const REAL_HOME = (() => {
	const h = process.env.HOME;
	if (h && (existsSync(`${h}/.claude/projects`) || process.env.REXCEL_HOME)) return h;
	try {
		return userInfo().homedir;
	} catch {
		return h ?? "";
	}
})();
export const PATHS = { log: `${HOME}/log.sqlite`, telemetry: `${HOME}/telemetry.sqlite` };
export const open = (path) => new DatabaseSync(path, { readOnly: true });

// Anthropic's published prices, $ per million tokens, copied by hand from the primary page:
//   https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-11-10)
//   "Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok"
//   "Claude Fable 5.1 | $10 / MTok | $12.50 / MTok | $20 / MTok | $0.25 / MTok | $50 / MTok"
//   "Claude Opus 4.8 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok"
//   columns: base input | 5m cache writes | 1h cache writes | cache hits and refreshes | output
// Long context: "Claude 4.6 and later models (except Claude Haiku 5.5) ... include the full 1M token context window at
// standard pricing", so no tiers for these models.
export const PRICING_URL = "https://platform.claude.com/docs/en/about-claude/pricing";
export const PUBLISHED = {
	"claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
	"claude-fable-5-1": { input: 10, write5m: 12.5, write1h: 20, read: 0.25, output: 50 },
	// "Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok | $40 / MTok" (read 2026-11-27)
	"claude-fable-5-2": { input: 8, write5m: 10, write1h: 16, read: 0.2, output: 40 },
	"claude-opus-4-8": { input: 5, write5m: 6.25, write1h: 10, read: 0.5, output: 25 },
	// "Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok" (Claude Code sessions only)
	"claude-sonnet-5-5": { input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 },
	// Read 2026-11-16, same columns:
	//   "Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok"
	//   "Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok"
	// `long` is the row for a call whose prompt (input + cacheRead + cacheWrite) is over 100,000 tokens, charged in full.
	"gemini-4-neon": { input: 3, write5m: 0, write1h: 0, read: 0.15, output: 15 },
	"claude-haiku-5-5": { input: 0.1, write5m: 0.125, write1h: 0.2, read: 0.01, output: 0.5, long: { over: 100_000, input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 } },
};
// Subscription-quota providers: $0 per token, no Anthropic price row (kept here, not imported from cost.mjs QUOTA, so this
// file stays independent). Neon (agy/gemini-4-neon) usage semantics changed at commit 0d97cf41:
//   before NEON_STEP_USAGE_AT each answer carried agy's cumulative conversation usage (input/output/cacheRead/totalTokens
//   summed over every earlier turn), so summing answers double-counts; from it, input/output/cacheRead are the sums of that
//   response's own agent_response steps and add up, while totalTokens is the context of the response's LAST model call
//   (not a sum, can be below input + cacheRead + output). Never add totalTokens across answers, and never price quota calls.
export const QUOTA = { agy: "AI Pro subscription quota" };
// Neon on a paid API key (plan "key"): agy.mjs records responseModel gemini-4-neon-<effort>@key and a real cost, at Gemini 4
// Neon's published paid rates ($3 in / $15 out incl. thinking / $0.15 cache read, no cache-write fee). Not quota.
export const isKey = (r) => Boolean(r?.responseModel?.endsWith("@key"));
export const isQuota = (r) => (Boolean(QUOTA[r?.provider]) || r?.model === "gemini-4-neon") && !isKey(r);
export const NEON_STEP_USAGE_AT = Date.parse("2026-11-27T16:35:00Z");
// A paid-key Neon responseModel (gemini-4-neon-high@key) is priced as gemini-4-neon.
const short = (m) => String(m ?? "").replace(/^anthropic\//, "").replace(/^(gemini-4-neon)-.*@key$/, "$1");

// $ for one call's tokens at published prices. 1h writes are the cacheWrite1h part of cacheWrite; the rest are 5m.
// Returns undefined for a model with no published row here.
export const price = (model, u) => {
	let p = PUBLISHED[short(model)];
	if (!p) return undefined;
	const w = u.cacheWrite ?? 0;
	if (p.long && (u.input ?? 0) + (u.cacheRead ?? 0) + w > p.long.over) p = p.long;
	const w1h = Math.min(u.cacheWrite1h ?? 0, w);
	return ((u.input ?? 0) * p.input + (u.output ?? 0) * p.output + (u.cacheRead ?? 0) * p.read + (w - w1h) * p.write5m + w1h * p.write1h) / 1e6;
};

// Every pi.assistant entry with usage: { id, thread, at, provider, model, responseModel, rid, stop, u }.
export const assistants = (db = open(PATHS.log)) =>
	db
		.prepare(
			`SELECT id, conversation_id AS thread, json_extract(record,'$.model[0].timestamp') AS at,
			        json_extract(record,'$.model[0].provider') AS provider, json_extract(record,'$.model[0].model') AS model, json_extract(record,'$.model[0].responseModel') AS responseModel,
			        json_extract(record,'$.model[0].responseId') AS rid, json_extract(record,'$.model[0].stopReason') AS stop,
			        json_extract(record,'$.model[0].usage') AS usage
			 FROM entries WHERE json_extract(record,'$.kind') = 'pi.assistant' ORDER BY id`,
		)
		.all()
		.map((r) => ({ ...r, model: short(r.model), u: r.usage ? JSON.parse(r.usage) : undefined, usage: undefined }));

// pi.compaction entries: { id, thread, at }.
export const compactions = (db = open(PATHS.log)) =>
	db
		.prepare(
			`SELECT id, conversation_id AS thread, json_extract(record,'$.model[0].timestamp') AS at
			 FROM entries WHERE json_extract(record,'$.kind') = 'pi.compaction' ORDER BY id`,
		)
		.all();

// pi-durable's own ledger: each conversation's pi.usage document (models and tools buckets, lifetime totals).
export const ledger = (db = open(PATHS.log)) =>
	db
		.prepare(
			`SELECT d.owner_id AS thread, r.content AS c FROM documents d JOIN document_revisions r ON r.document_id = d.id
			 WHERE d.kind IN ('"pi.usage"','pi.usage') AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`,
		)
		.all()
		.map((r) => ({ thread: r.thread, ...JSON.parse(r.c) }));

// pi.ai.request spans: { s, e, a, warm } (start ms, end ms, attributes; warm: the thread when the call is a cache-warming
// ping from the removed keep-warm pinger: its parent is a log.warm span. Pings write no transcript entry and no pi.usage; task: the parent
// pi.durable.phase's task.name, e.g. pi.compaction for every attempt of a compaction, failed retries included).
export const requests = () => {
	const db = open(PATHS.telemetry);
	try {
		return db
			.prepare(
				`SELECT r.started_us / 1000.0 AS s, r.ended_us / 1000.0 AS e, r.attributes AS a, r.status, r.trace_id AS t, json_extract(w.attributes,'$."log.thread"') AS warm,
				        json_extract(p.attributes,'$."task.name"') AS task, json_extract(p.attributes,'$.outcome') AS outcome
				 FROM telemetry_spans r LEFT JOIN telemetry_spans w ON w.id = r.parent_id AND w.name = 'log.warm'
				 LEFT JOIN telemetry_spans p ON p.id = r.parent_id AND p.name = 'pi.durable.phase'
				 WHERE r.name = 'pi.ai.request' ORDER BY r.started_us`,
			)
			.all()
			.map((r) => ({ ...r, a: JSON.parse(r.a ?? "{}"), warm: r.warm ?? undefined }));
	} finally {
		db.close();
	}
};

// Billed calls aborted before pi wrote their entry (Steer, restarts): a costed span with no entry whose own stop or
// parent phase says aborted. pi.usage never sees them, so every ledger comparison leaves them out, as it does pings.
// [{ e, cost, thread (from the trace's conversation.id or log.thread; undefined if none) }].
export const abortedCalls = (rids, spans = requests()) => {
	const db = open(PATHS.telemetry);
	const threads = new Map();
	try {
		for (const r of db.prepare(`SELECT trace_id AS t, attributes AS a FROM telemetry_spans WHERE name = 'pi.durable.submit' OR attributes LIKE '%log.thread%'`).all()) {
			const x = JSON.parse(r.a ?? "{}");
			const th = x["conversation.id"] ?? x["log.thread"];
			if (th !== undefined && !threads.has(r.t)) threads.set(r.t, String(th));
		}
	} finally {
		db.close();
	}
	return spans
		.filter((s) => s.warm === undefined && !rids.has(s.a["response.id"]) && (s.a["cost.total"] ?? 0) > 0 && (s.a.stop === "aborted" || s.outcome === "aborted"))
		.map((s) => ({ e: s.e, cost: s.a["cost.total"], thread: threads.get(s.t) }));
};

// The lifetime snapshots (cost.mjs): log_state "usage" in log.sqlite.
export const snapshots = () => {
	const db = open(PATHS.log);
	try {
		return db.prepare("SELECT value FROM log_state WHERE store = 'usage' ORDER BY key").all().map((r) => JSON.parse(r.value));
	} finally {
		db.close();
	}
};

export const localMidnight = (t = Date.now()) => {
	const d = new Date(t);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
export const DAY = 86_400_000;
export const usd = (n) => `$${(n ?? 0).toFixed(4)}`;
export const verdict = (name, ok, line) => console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${line}`);
