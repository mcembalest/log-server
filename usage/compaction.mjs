// What each compaction cost and bought, per thread. For every pi.compaction since `from`:
//   before   context of the thread's last call before it (input + cache read + cache write, tokens)
//   after    context of the first call after it; summary = the summary's own size (chars / 3.6)
//   write    the summary call(s): telemetry pi.ai.request spans of task pi.compaction ending within 5 s before the entry
//   rebuild  what the calls after it paid above reading the same tokens from cache, until one reads >= 90% of the context
//            the call before it left (the re-read the compaction forces; usually one call, sometimes two)
//   gapBefore  minutes from the later of the thread's last call (pi.assistant) and its last keep-warm ping (a log.warm
//            span, log.purpose "warm", log.thread; pings are not entries) to the compaction itself. > 60: the summary was
//            written on an expired cache (real waste: "landed on an expired cache").
//   gapAfter   minutes from the compaction to the first call after it. A compaction with gapBefore <= 60 and gapAfter > 60
//            is "compacted before going cold": it ran on a warm cache and the thread then went idle, whatever its reason
//            (log's manual compaction, pi's threshold or overflow). Its rebuild is avoided, not a miss.
//   saved    (before - after) x read price x the calls made before the thread's next compaction: what the smaller
//            context saved on reads. net = saved - write - rebuild. A rough counterfactual: without the compaction the
//            context would have kept growing, so saved is a floor.
//   lookups  the thread's tool calls that read its own history (log.sqlite) in the 24 h after vs the 24 h before.
//   kept     the user's messages (40+ chars) since the thread's previous compaction and before its first kept entry (the ones
//            the summary replaces) that leave any 6-word run verbatim in the summary: how much of their own wording survives
//            into context (the rest stays in log.sqlite, off context). Messages at or after the first kept entry stay
//            verbatim in the kept tail, so they are counted apart as tailKept, not as misses.
//   reasks   the user's messages in the 24 h after that say they already said it ("told you", "already", "again", "forgot",
//            "wrong", "remember", "propagate"), against the 24 h before: a rough loss signal, read the rows by hand.
//   tail     tokens of the user's messages since the previous compaction (chars / 3.6, all lengths): what the verbatim tail
//            (the user's "Both", 14 Nov 19:26) adds to the summary; once it ships, kept should be 100%.
//   history  calls of the script-only `history` tool per day (nested tool entries named history).
//   growth   tokens the context grows per call between compactions; span* = sqrt(2 x cost x growth / read price), the
//            span (cap - context after) that minimises reads + compaction cost per call.
// node usage/compaction.mjs [days=14] [--rows]
import { assistants, compactions, isQuota, open, PATHS, PUBLISHED, price, requests } from "./audit/lib.mjs";

const days = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 14);
const rows = process.argv.includes("--rows");
const from = Date.now() - days * 86_400_000;
const H = 3_600_000;
const db = open(PATHS.log);
const titles = new Map(db.prepare(`SELECT id, json_extract(record,'$.data.title') AS t FROM entries WHERE json_extract(record,'$.kind')='log.artifact'`).all().map((r) => [r.id, r.t]));
const meta = new Map(
	db
		.prepare(`SELECT id, json_extract(record,'$.data.reason') AS reason, json_extract(record,'$.head') AS head, length(json_extract(record,'$.model[0].content[0].text')) AS chars FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'`)
		.all()
		.map((r) => [r.id, r]),
);
const said = db
	.prepare(`SELECT id, conversation_id AS thread, json_extract(record,'$.data.at') AS at, json_extract(record,'$.data.text') AS text FROM entries WHERE json_extract(record,'$.kind')='log.user'`)
	.all()
	.filter((m) => m.text);
const summaries = new Map(db.prepare(`SELECT id, json_extract(record,'$.model[0].content[0].text') AS t FROM entries WHERE json_extract(record,'$.kind')='pi.compaction'`).all().map((r) => [r.id, r.t ?? ""]));
const REASK = /\b(told you|already (said|told|asked)|i said|again\?|forgot|forget|wrong|remember|propagat)/i;
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const historyCalls = db
	.prepare(`SELECT json_extract(record,'$.model[0].timestamp') AS at FROM entries WHERE json_extract(record,'$.model[0].role')='toolResult' AND json_extract(record,'$.model[0].toolName')='history'`)
	.all();
const lookups = db
	.prepare(
		`SELECT conversation_id AS thread, json_extract(record,'$.model[0].timestamp') AS at FROM entries
		 WHERE json_extract(record,'$.kind')='pi.assistant' AND json_extract(record,'$.model[0].content') LIKE '%"toolCall"%' AND json_extract(record,'$.model[0].content') LIKE '%log.sqlite%'`,
	)
	.all();
db.close();
const calls = assistants().filter((r) => r.u);
const comps = compactions();
const spans = requests().filter((r) => r.task === "pi.compaction" && r.a["cost.total"]);
// Keep-warm pings per thread: the end of each log.warm span, read like requests() reads telemetry.
const pingEnds = new Map();
{
	const tdb = open(PATHS.telemetry);
	try {
		for (const w of tdb.prepare(`SELECT json_extract(attributes,'$."log.thread"') AS thread, ended_us / 1000.0 AS e FROM telemetry_spans WHERE name = 'log.warm' AND json_extract(attributes,'$."log.purpose"') = 'warm'`).all()) {
			const key = String(w.thread);
			(pingEnds.get(key) ?? pingEnds.set(key, []).get(key)).push(w.e);
		}
	} finally {
		tdb.close();
	}
}
const lastPing = (thread, at) => (pingEnds.get(String(thread)) ?? []).filter((e) => e <= at).reduce((m, e) => (m === undefined || e > m ? e : m), undefined);
const ctx = (u) => u.input + u.cacheRead + u.cacheWrite;
const cost = (r) => price(r.model, r.u) ?? r.u.cost?.total ?? 0;
const asRead = (r) => (ctx(r.u) * (PUBLISHED[r.model]?.read ?? 0.2) + r.u.output * (PUBLISHED[r.model]?.output ?? 20)) / 1e6;
const byThread = new Map();
for (const c of calls) (byThread.get(c.thread) ?? byThread.set(c.thread, []).get(c.thread)).push(c);
const name = (t) => (t === 1 ? "main" : (titles.get(t) ?? String(t)).replace(/^AP memo: /, "").slice(0, 22));

const out = [];
let quotaSkipped = 0;
for (const c of comps) {
	if (c.at < from) continue;
	const cs = byThread.get(c.thread) ?? [];
	const i = cs.findIndex((r) => r.id > c.id);
	if (i < 1) continue;
	const prev = cs[i - 1];
	// Subscription-quota (Neon) compactions cost $0 and their tokens are not Anthropic context: counted apart, never priced.
	// (Neon summaries run as one-shot agy calls with no thread and an empty response.id.)
	if (isQuota(prev) || isQuota(cs[i])) {
		quotaSkipped++;
		continue;
	}
	const next = comps.find((d) => d.thread === c.thread && d.id > c.id);
	const later = cs.slice(i).filter((r) => !isQuota(r) && (!next || r.id < next.id));
	let rebuild = 0;
	let k = i;
	const left = ctx(prev.u);
	for (; k < cs.length && k < i + 3; k++) {
		const r = cs[k];
		if (isQuota(r)) break;
		rebuild += cost(r) - asRead(r);
		if (k > i && r.u.cacheRead >= 0.9 * ctx(cs[k - 1].u)) break;
		if (k === i && cs[k + 1] && cs[k + 1].u.cacheRead >= 0.9 * ctx(r.u)) break;
	}
	const write = spans.filter((s) => s.e <= c.at + 1000 && c.at - s.e < 5_000).reduce((n, s) => n + s.a["cost.total"], 0)
		|| spans.filter((s) => s.e <= c.at + 1000 && c.at - s.e < 120_000).slice(-1).reduce((n, s) => n + s.a["cost.total"], 0);
	const after = ctx(cs[i].u);
	const readP = PUBLISHED[cs[i].model]?.read ?? 0.2;
	const saved = (Math.max(0, left - after) * readP * Math.max(0, later.length - 1)) / 1e6;
	const before10 = cs.slice(Math.max(0, i - 10), i).filter((r) => !isQuota(r));
	const after10 = cs.slice(k + 1, k + 11).filter((r) => !isQuota(r));
	const mean = (a) => (a.length ? a.reduce((n, r) => n + cost(r), 0) / a.length : NaN);
	const prevC = [...comps].reverse().find((d) => d.thread === c.thread && d.id < c.id);
	const S = norm(summaries.get(c.id) ?? "");
	// The summary replaces everything up to and including the summary's `head` (pi-durable: "a summary's `head` says where the entries it summarizes end"); messages with id > head stay verbatim in the tail. A compaction without head counts every message as summarised, as before.
	const cut = meta.get(c.id)?.head ?? Infinity;
	const since = said.filter((m) => m.thread === c.thread && m.id < c.id && (!prevC || m.id > prevC.id) && m.text.length >= 40);
	const his = since.filter((m) => m.id <= cut);
	const tailKept = since.length - his.length;
	const kept = his.filter((m) => { const w = norm(m.text).split(" "); for (let j = 0; j + 6 <= w.length; j++) if (S.includes(w.slice(j, j + 6).join(" "))) return true; return false; }).length;
	const reask = (a, b) => said.filter((m) => m.thread === c.thread && m.at >= a && m.at < b && REASK.test(m.text)).length;
	const look = (a, b) => lookups.filter((l) => l.thread === c.thread && l.at >= a && l.at < b).length;
	const ping = lastPing(c.thread, c.at);
	const lastWarm = Math.max(prev.at, ping ?? -Infinity);
	out.push({
		thread: c.thread, at: c.at, reason: meta.get(c.id)?.reason, model: cs[i].model, before: left, after, summary: Math.round((meta.get(c.id)?.chars ?? 0) / 3.6),
		gapBefore: (c.at - lastWarm) / 60_000, lastPing: ping, gapAfter: (cs[i].at - c.at) / 60_000, write, rebuild, saved, calls: later.length,
		perBefore: mean(before10), perAfter: mean(after10),
		lookBefore: look(c.at - 24 * H, c.at), lookAfter: look(c.at, c.at + 24 * H),
		his: his.length, kept, tailKept, noCut: cut === Infinity, tail: Math.round(said.filter((m) => m.thread === c.thread && m.id < c.id && (!prevC || m.id > prevC.id)).reduce((n, m) => n + m.text.length, 0) / 3.6), reaskBefore: reask(c.at - 24 * H, c.at), reaskAfter: reask(c.at, c.at + 24 * H),
		growth: next && later.length > 1 ? (ctx(later.at(-1).u) - after) / (later.length - 1) : NaN, cost: 0,
	});
}

const usd = (n) => `$${n.toFixed(2)}`;
const k = (n) => (Number.isFinite(n) ? `${Math.round(n / 1000)}k` : "-");
const fix = (n, d = 0) => (Number.isFinite(n) ? n.toFixed(d) : "-");
const sum = (a, f) => a.reduce((n, x) => n + f(x), 0);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
console.log(`# Compactions, last ${days} days: ${out.length} (${out.filter((o) => o.reason === "manual").length} manual, ${out.filter((o) => o.reason === "threshold").length} threshold = pi's threshold with log's summary, ${out.filter((o) => o.reason === "overflow").length} overflow)`);
const W = sum(out, (o) => o.write), R = sum(out, (o) => o.rebuild), S = sum(out, (o) => o.saved);
console.log(`write ${usd(W)}, rebuild ${usd(R)}, together ${usd(W + R)} (${usd(out.length ? (W + R) / out.length : 0)} each); reads saved after (floor) ${usd(S)}`);
// Classified by time, not by reason. gapBefore > 60: the summary was written on an expired cache. gapBefore <= 60 and
// gapAfter > 60: compacted before going cold (any reason); the thread went idle after it, so the next call is hours later
// by design and the rebuild it avoids is counted below. The two sets are disjoint; the rest had a warm cache on both sides.
const isExpired = (o) => o.gapBefore > 60;
const isCold = (o) => !isExpired(o) && o.gapAfter > 60;
console.log(`median context before ${k(median(out.map((o) => o.before)))}, after ${k(median(out.map((o) => o.after)))}, summary ${k(median(out.map((o) => o.summary)))}; median gap before ${fix(median(out.map((o) => o.gapBefore)))} min; ${out.filter(isExpired).length} landed on an expired cache`);
// Rebuild avoided: the tokens the compaction removed from context, re-written at the 1h cache-write price of the
// thread's model (the long-context row when the context before was over its threshold), minus the summary's own write.
const cold = out.filter(isCold);
const write1h = (o) => {
	const p = PUBLISHED[String(o.model ?? "").replace(/^anthropic\//, "")];
	const row = p?.long && o.before > p.long.over ? p.long : p;
	return row?.write1h ?? 0;
};
const avoidedOf = (o) => (Math.max(0, o.before - o.after) * write1h(o)) / 1e6 - o.write;
const avoided = sum(cold, avoidedOf);
console.log(`${cold.length} compacted before going cold (next call after ${cold.length ? (median(cold.map((o) => o.gapAfter)) / 60).toFixed(1) : "-"} h median), rebuild avoided ${usd(avoided)}`);
const pb = out.filter((o) => o.perBefore > 0 && o.perAfter > 0);
console.log(`mean cost per call, 10 before -> 10 after (rebuild excluded): ${usd(pb.length ? sum(pb, (o) => o.perBefore) / pb.length : 0)} -> ${usd(pb.length ? sum(pb, (o) => o.perAfter) / pb.length : 0)}`);
console.log(`history lookups (log.sqlite tool calls) 24 h before -> 24 h after: ${sum(out, (o) => o.lookBefore)} -> ${sum(out, (o) => o.lookAfter)}`);
console.log(`The user's words: ${sum(out, (o) => o.kept)} of ${sum(out, (o) => o.their)} summarised messages (40+ chars) leave a 6-word run in the next summary; ${sum(out, (o) => o.tailKept)} more are still in the kept tail${out.some((o) => o.noCut) ? ` (${out.filter((o) => o.noCut).length} compaction(s) without head counted as all summarised)` : ""}; "already said it" messages 24 h before -> after: ${sum(out, (o) => o.reaskBefore)} -> ${sum(out, (o) => o.reaskAfter)}`);
console.log(`verbatim tail of the user's messages: median ${fix(median(out.map((o) => o.tail)))} tokens per compaction (main ${fix(median(out.filter((o) => o.thread === 1).map((o) => o.tail)))}, max ${out.length ? Math.max(...out.map((o) => o.tail)) : "-"}); history tool calls in the window: ${historyCalls.filter((h) => h.at >= from).length}`);
const short = out.filter((o) => o.calls < 20);
if (quotaSkipped) console.log(`${quotaSkipped} subscription-quota (Neon) compaction(s) skipped: $0, no Anthropic context to price; their summaries run as one-shot agy calls with no thread`);
console.log(`${short.length} were followed by fewer than 20 calls before the next compaction or now`);

console.log("\n## By thread");
const g = new Map();
for (const o of out) (g.get(o.thread) ?? g.set(o.thread, []).get(o.thread)).push(o);
for (const [t, a] of [...g].sort((x, y) => sum(y[1], (o) => o.write + o.rebuild) - sum(x[1], (o) => o.write + o.rebuild)))
{
	const each = sum(a, (o) => o.write + o.rebuild) / a.length;
	const g = median(a.map((o) => o.growth).filter((x) => x > 0));
	const span = Math.sqrt((2 * each * g) / 0.2e-6);
	console.log(`${name(t).padEnd(24)} ${String(a.length).padStart(3)} x  every ${(days * 24 / a.length).toFixed(0).padStart(3)} h  cost ${usd(sum(a, (o) => o.write + o.rebuild)).padStart(7)}  saved ${usd(sum(a, (o) => o.saved)).padStart(7)}  calls between ${String(Math.round(median(a.map((o) => o.calls)))).padStart(4)}  before ${k(median(a.map((o) => o.before)))} after ${k(median(a.map((o) => o.after)))}  growth ${Number.isFinite(g) ? `${(g / 1000).toFixed(1)}k/call  span* ${k(span)}` : "-"}`);
}

console.log("\n## By day");
const d = new Map();
for (const o of out) { const key = new Date(o.at).toLocaleDateString("sv-SE"); (d.get(key) ?? d.set(key, []).get(key)).push(o); }
for (const [key, a] of [...d].sort()) {
	const hist = historyCalls.filter((h) => new Date(h.at).toLocaleDateString("sv-SE") === key).length;
	console.log(`${key} ${String(a.length).padStart(3)} compactions, write ${usd(sum(a, (o) => o.write))}, rebuild ${usd(sum(a, (o) => o.rebuild))}, the user's tail ${sum(a, (o) => o.tail)} tok, history calls ${hist}`);
}

if (rows) {
	console.log("\n## Each");
	for (const o of out)
		console.log(`${new Date(o.at).toLocaleString("sv-SE").slice(5, 16)} ${name(o.thread).padEnd(22)} ${o.reason?.padEnd(9)} ${k(o.before)}->${k(o.after)} (sum ${k(o.summary)}) ${isCold(o) ? `cold, next call after ${o.gapAfter.toFixed(0)}m, avoided ${usd(avoidedOf(o))}` : isExpired(o) ? `expired, gap before ${o.gapBefore.toFixed(0)}m, last ping ${o.lastPing === undefined ? "none" : new Date(o.lastPing).toLocaleString("sv-SE").slice(5, 16)}` : `gap ${o.gapBefore.toFixed(0)}m before, ${o.gapAfter.toFixed(0)}m after`} write ${usd(o.write)} rebuild ${usd(o.rebuild)} saved ${usd(o.saved)} calls ${o.calls} look ${o.lookBefore}->${o.lookAfter}`);
}
