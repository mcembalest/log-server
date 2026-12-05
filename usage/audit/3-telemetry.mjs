// Check 3: telemetry's pi.ai.request spans vs pi.assistant usages, call for call, matched by response id.
// Spans carry usage.input/output/cache_read/cache_write and cost.total (no 1h split). Only the time both exist counts.
// node usage/audit/3-telemetry.mjs
import { assistants, compactions, isKey, isQuota, NEON_STEP_USAGE_AT, price, requests, snapshots, usd, verdict } from "./lib.mjs";

const spans = requests();
const since = spans[0]?.s ?? Infinity;
const until = spans.at(-1)?.e ?? -Infinity;
const entries = assistants().filter((r) => r.u);
// Calls of the last minute may not have their span or entry flushed yet (the audit itself, run from a log thread),
// so both sides skip calls that started after the cutoff (an entry's at and a span's start are both the request start).
const cutoff = Date.now() - 60_000;
const inSpan = entries.filter((r) => r.at >= since && r.at <= until + 60_000 && r.at < cutoff);
// Entries by non-empty response id, as arrays: several turns of one agy conversation share its UUID as responseId, and
// tool-call responses before the conversation is set (and one-shot Neon compaction summaries) have none at all.
const byRid = new Map();
for (const r of inSpan) if (r.rid) (byRid.get(r.rid) ?? byRid.set(r.rid, []).get(r.rid)).push(r);
const consumed = new Set(); // each entry matches at most one span
// Quota entries before NEON_STEP_USAGE_AT carry agy's cumulative conversation usage, not the call's own: only their cost
// (always 0) is comparable there.
const sameUsage = (e, s) =>
	(isQuota(e) && e.at < NEON_STEP_USAGE_AT ? true : e.u.input === (s.a["usage.input"] ?? 0) &&
	e.u.output === (s.a["usage.output"] ?? 0) &&
	e.u.cacheRead === (s.a["usage.cache_read"] ?? 0) &&
	e.u.cacheWrite === (s.a["usage.cache_write"] ?? 0)) &&
	Math.abs((e.u.cost?.total ?? 0) - (s.a["cost.total"] ?? 0)) < 1e-9;
let match = 0, mismatch = 0, quotaSpans = 0;
const quotaBad = []; // quota entries/spans with a non-zero cost
const mismatches = [];
const unmatchedSpans = [];
const live = spans.filter((s) => s.s < cutoff);
const entryOf = new Map(); // span -> its entry
const nearest = (cands, s) => cands.sort((a, b) => Math.abs(a.at - s.s) - Math.abs(b.at - s.s))[0];
const free = (s) => (byRid.get(s.a["response.id"]) ?? []).filter((e) => !consumed.has(e));
// Pass 1, over every span before any other: the entry with the same tokens and cost among those sharing the response id
// (closest in time if several). A 0/0/0 toolUse span that comes first in time must not take the entry of the stop span
// that follows it (one agy conversation UUID is the responseId of both).
for (const s of live) {
	if (!s.a["response.id"]) continue;
	const e = nearest(free(s).filter((x) => sameUsage(x, s)), s);
	if (e) consumed.add(e), entryOf.set(s, e);
}
// Pass 2: a span still without an entry takes the closest unconsumed entry of its response id (a real mismatch).
for (const s of live) {
	if (entryOf.has(s) || !s.a["response.id"]) continue;
	const e = nearest(free(s), s);
	if (e) consumed.add(e), entryOf.set(s, e);
}
const neonPrice = (s) => price("gemini-4-neon", { input: s.a["usage.input"] ?? 0, output: s.a["usage.output"] ?? 0, cacheRead: s.a["usage.cache_read"] ?? 0, cacheWrite: 0 });
for (const s of live) {
	if (isQuota({ provider: s.a.provider, model: s.a.model })) {
		quotaSpans++;
		// A paid-key (@key) Neon call has a cost: its matched entry says @key, or (a one-shot compaction with no entry) the
		// cost is exactly the published price of its tokens. Anything else costing money is wrong.
		const cost = s.a["cost.total"] ?? 0;
		const paid = isKey(entryOf.get(s)) || (!entryOf.has(s) && cost > 0 && Math.abs(cost - neonPrice(s)) < 1e-6);
		if (cost !== 0 && !paid) quotaBad.push(`span ${new Date(s.s).toISOString()} ${cost}`);
	}
	const e = entryOf.get(s);
	if (!e) {
		unmatchedSpans.push(s);
		continue;
	}
	sameUsage(e, s) ? match++ : (mismatch++, mismatches.push({ e, s }));
}
for (const r of inSpan) if (isQuota(r) && (r.u.cost?.total ?? 0) !== 0) quotaBad.push(`entry ${r.id} ${(r.u.cost?.total ?? 0)}`);
// Quota entries with no response id (first tool-call response of a turn, one-shot compaction summaries) have no span to
// match: they only have to cost $0.
const missingFromTelemetry = inSpan.filter((r) => !consumed.has(r));
// Unmatched spans: compaction calls (a pi.compaction entry within 5 s of the span's end, or a parent phase of task
// pi.compaction: a failed attempt that was retried, e.g. 12 Nov 18:21, two "terminated" streams before the summary
// that landed at 18:24), or something else.
const comps = compactions();
const near = (s) => s.task === "pi.compaction" || comps.some((c) => Math.abs(c.at - s.e) <= 5_000);
const withCost = unmatchedSpans.filter((s) => (s.a["cost.total"] ?? 0) > 0);
// Cache-warming pings (the removed keep-warm pinger) write no entry by design; they are explained by their log.warm parent.
const pings = withCost.filter((s) => s.warm !== undefined);
const comp = withCost.filter((s) => s.warm === undefined && near(s));
const other = withCost.filter((s) => s.warm === undefined && !near(s));
const sum = (xs) => xs.reduce((n, s) => n + (s.a["cost.total"] ?? 0), 0);
// Recompute unmatched spans' cost at published prices, as all-5m and as all-1h writes (the span has no split).
const at = (s, h) => price(s.a.model, { input: s.a["usage.input"], output: s.a["usage.output"], cacheRead: s.a["usage.cache_read"], cacheWrite: s.a["usage.cache_write"], cacheWrite1h: h ? s.a["usage.cache_write"] : 0 }) ?? 0;

console.log(`spans: ${spans.length} from ${new Date(since).toISOString()} to ${new Date(until).toISOString()}`);
console.log(`pi.assistant entries in that time: ${inSpan.length}`);
console.log(`matched by response.id: ${match + mismatch}; tokens and cost identical: ${match}; differing: ${mismatch}`);
for (const { e, s } of mismatches.slice(0, 5)) console.log(`  entry ${e.id}: entry ${JSON.stringify([e.u.input, e.u.output, e.u.cacheRead, e.u.cacheWrite, (e.u.cost?.total ?? 0)])} span ${JSON.stringify([s.a["usage.input"], s.a["usage.output"], s.a["usage.cache_read"], s.a["usage.cache_write"], s.a["cost.total"]])}`);
console.log(`subscription-quota spans: ${quotaSpans}; quota calls recorded with a cost: ${quotaBad.length}${quotaBad.length ? ` (${quotaBad.slice(0, 5).join("; ")})` : ""}`);
console.log(`entries with no span: ${missingFromTelemetry.length}, ${usd(missingFromTelemetry.reduce((n, r) => n + (r.u.cost?.total ?? 0), 0))}`);
for (const r of missingFromTelemetry.slice(0, 5)) console.log(`  entry ${r.id} thread ${r.thread} ${new Date(r.at).toISOString()} ${usd((r.u.cost?.total ?? 0))}`);
console.log(`spans with no entry: ${unmatchedSpans.length} (${unmatchedSpans.length - withCost.length} with no cost, e.g. errors)`);
console.log(`  near a pi.compaction (compaction calls): ${comp.length}, recorded ${usd(sum(comp))}, recomputed ${usd(comp.reduce((n, s) => n + at(s, false), 0))} (5m) .. ${usd(comp.reduce((n, s) => n + at(s, true), 0))} (1h)`);
console.log(`  cache-warming pings (log.warm): ${pings.length}, recorded ${usd(sum(pings))}`);
console.log(`  not near a compaction: ${other.length}, recorded ${usd(sum(other))}`);
for (const s of other.slice(0, 8)) console.log(`    ${new Date(s.s).toISOString()} ${s.a.model} stop ${s.a.stop} ${usd(s.a["cost.total"])} in ${s.a["usage.input"]} read ${s.a["usage.cache_read"]} write ${s.a["usage.cache_write"]} out ${s.a["usage.output"]}`);
// Explain the gaps. An entry without a span: no cost (an error before any response), aborted, or a call that ended
// within 60 s before a restart (log appends a usage snapshot at startup; spans not yet flushed are lost). A costed span
// without an entry: a compaction call, an aborted request, or a call started with a compaction call (same ms) whose
// summary was not kept.
const restarts = snapshots().map((s) => s.at);
const nearRestart = (t) => restarts.some((x) => x >= t && x - t <= 60_000);
const missCosted = missingFromTelemetry.filter((r) => (r.u.cost?.total ?? 0) > 0);
const missUnexplained = missCosted.filter((r) => r.stop !== "aborted" && !nearRestart(r.at));
for (const r of missUnexplained) console.log(`  unexplained: entry ${r.id} thread ${r.thread} ${new Date(r.at).toISOString()} stop ${r.stop} ${usd((r.u.cost?.total ?? 0))}`);
console.log(`entries with no span, explained: ${missingFromTelemetry.length - missCosted.length} cost nothing, ${missCosted.filter((r) => r.stop === "aborted").length} aborted, ${missCosted.filter((r) => r.stop !== "aborted" && nearRestart(r.at)).length} ended < 60 s before a restart; unexplained ${missUnexplained.length}`);
const compStarts = comp.map((s) => s.s);
const siblings = other.filter((s) => s.a.stop !== "aborted" && s.outcome !== "aborted" && compStarts.some((t) => Math.abs(t - s.s) < 1_000));
// A generation aborted after its response arrived (Steer, a restart, server-heal's brake) keeps the request's own stop
// reason but writes no entry; its phase says "aborted" (2 by 18 Nov: AAF 17 Nov 19:10:53Z, Workers 18 Nov 15:36:15Z).
const aborted = (s) => s.a.stop === "aborted" || s.outcome === "aborted";
// A request that ended within 60 s before a restart lost its entry the same way (the entry and the spans around it were
// not flushed: 22 Nov 02:40Z, a $0.0078 request with no parent span, 17 s before a restart).
const lostToRestart = other.filter((s) => !aborted(s) && !siblings.includes(s) && nearRestart(s.e));
const otherUnexplained = other.filter((s) => !aborted(s) && !siblings.includes(s) && !lostToRestart.includes(s));
console.log(`costed spans with no entry, explained: ${pings.length} pings ${usd(sum(pings))}, ${comp.length} compaction calls ${usd(sum(comp))}, ${other.filter(aborted).length} aborted ${usd(sum(other.filter(aborted)))}, ${siblings.length} parallel compaction calls whose summary was dropped ${usd(sum(siblings))}, ${lostToRestart.length} ended < 60 s before a restart ${usd(sum(lostToRestart))}; unexplained ${otherUnexplained.length}`);
verdict("telemetry vs transcript", mismatch === 0 && quotaBad.length === 0 && missUnexplained.length === 0 && otherUnexplained.length === 0, `${match} identical, ${mismatch} differ; ${missingFromTelemetry.length} entries without a span (${usd(missingFromTelemetry.reduce((n, r) => n + (r.u.cost?.total ?? 0), 0))}, ${missUnexplained.length} unexplained); ${withCost.length} costed spans without an entry (${usd(sum(withCost))}, ${otherUnexplained.length} unexplained)`);
