// Check 4: lifetime, last 7 days and today, from independent sums vs GET /api/cost/daily and the usage snapshots.
// Independent sums: pi.assistant entries recomputed at published prices (lib.mjs) + telemetry spans that match no entry
// (compaction calls and aborted requests, since 2026-11-03). Lifetime also from pi-durable's own ledger (pi.usage docs),
// which counts compaction calls from day one.
// node usage/audit/4-totals.mjs [port]
import { abortedCalls, assistants, DAY, isQuota, ledger, localMidnight, price, requests, snapshots, usd, verdict } from "./lib.mjs";

const port = process.argv[2] ?? process.env.REXCEL_PORT ?? 4747;
const now = Date.now();
const entries = assistants().filter((r) => r.u);
// A subscription-quota call (Neon) costs $0 and has no published row; any other unpriced model stays NaN so a missing
// Anthropic model still fails. Never sum quota totalTokens (see lib.mjs NEON_STEP_USAGE_AT): only dollars are summed here.
const priced = (r) => (isQuota(r) ? 0 : price(r.model, r.u));
const rids = new Set(entries.map((r) => r.rid).filter(Boolean));
const spans = requests();
const extra = spans.filter((s) => !rids.has(s.a["response.id"]) && (s.a["cost.total"] ?? 0) > 0);
// Cache-warming pings (the removed keep-warm pinger) are in the API and in telemetry but not in pi-durable's ledger (pi.usage), which never
// sees them: every comparison with the ledger leaves them out explicitly (ledgerSide); the API's windows include them.
const pings = extra.filter((s) => s.warm !== undefined);
const pingCost = (lo, hi) => pings.filter((s) => s.e >= lo && s.e < hi).reduce((n, s) => n + s.a["cost.total"], 0);
const ledgerRows = ledger();
const sumLedger = (bucket) => ledgerRows.reduce((n, d) => n + Object.values(d[bucket] ?? {}).reduce((m, u) => m + (u.cost?.total ?? 0), 0), 0);
const entryCost = (lo, hi) => entries.filter((r) => r.at >= lo && r.at < hi).reduce((n, r) => n + priced(r), 0);
// Against a snapshot, a call counts when it ended (its span's end; the entry's own time is when it started): a call
// running across a snapshot is in the ledger only after it.
const endOf = new Map(spans.map((s) => [s.a["response.id"], s.e]));
const doneAt = (r) => endOf.get(r.rid) ?? r.at;
// An entry with no span ended at a restart (aborted, or < 60 s before it; check 3), and the snapshot that start wrote may
// have been taken before or after its commit: the data can't say which. Such entries around a snapshot (within 60 s
// before it) are named, and a gap of exactly their cost is explained.
const unsure = (at) => entries.filter((r) => !endOf.has(r.rid) && r.at <= at && at - r.at < 60_000).reduce((n, r) => n + priced(r), 0);
const doneCost = (lo, hi) =>
	entries.filter((r) => doneAt(r) >= lo && doneAt(r) < hi).reduce((n, r) => n + priced(r), 0) +
	extra.filter((s) => s.e >= lo && s.e < hi).reduce((n, s) => n + s.a["cost.total"], 0);
const extraCost = (lo, hi) => extra.filter((s) => s.s >= lo && s.s < hi).reduce((n, s) => n + s.a["cost.total"], 0);
const get = async (q) => (await fetch(`http://localhost:${port}/api/cost/daily${q}`)).json();

let fails = 0;
// around: a snapshot's time, when the comparison rests on one (see unsure).
const cmp = (label, a, b, why, around) => {
	const gap = a - b;
	const u = around === undefined ? 0 : unsure(around);
	const ok = Math.abs(gap) <= 0.01;
	const explained = !ok && u > 0 && Math.abs(Math.abs(gap) - u) <= 0.01;
	if (!ok && !explained) fails++;
	const note = explained ? ` - explained: ${usd(u)} of calls that ended at the restart that wrote the snapshot, committed on its other side` : !ok && why ? ` - ${why}` : "";
	console.log(`  ${ok ? "ok  " : explained ? "ok* " : "GAP "} ${label}: ${usd(a)} vs ${usd(b)} (gap ${usd(gap)})${note}`);
	return gap;
};

// Lifetime.
const api = await get("");
const led = sumLedger("models");
const tools = sumLedger("tools");
const ent = entryCost(-Infinity, Infinity);
const ext = extraCost(-Infinity, Infinity);
console.log(`lifetime (now ${new Date(now).toISOString()})`);
console.log(`  ledger (pi.usage, ${ledgerRows.length} threads): models ${usd(led)}, tools ${usd(tools)}`);
console.log(`  entries ${usd(ent)} + telemetry-only calls ${usd(ext)} = ${usd(ent + ext)}; ledger - entries = ${usd(led - ent)} (calls outside the transcript)`);
console.log(`  /api/cost/daily: total ${usd(api.total)}, reconciled (pre-telemetry gap) ${usd(api.reconciled)}`);
const apiWarm = api.causes?.warm ?? 0;
console.log(`  pings (the removed keep-warm pinger): API ${usd(apiWarm)}, telemetry ${usd(pingCost(-Infinity, Infinity))}; left out of the ledger comparisons`);
const apiAborted = api.causes?.aborted ?? 0;
const abortedList = abortedCalls(rids, spans);
const abortedCost = (lo, hi) => abortedList.filter((c) => c.e >= lo && c.e < hi).reduce((n, c) => n + c.cost, 0);
const aborted = abortedCost(-Infinity, Infinity);
console.log(`  aborted after billing, no entry: API ${usd(apiAborted)}, telemetry ${usd(aborted)}; left out of the ledger comparisons`);
cmp("API total - pings - aborted vs ledger", api.total - apiWarm - apiAborted, led, "see report");
// The API's own ledger check (costhistory.mjs): ledger - total, and the flag over $0.01.
if (api.ledger) {
	console.log(`  /api/cost/daily ledger: ${usd(api.ledger.total)}, gap ${usd(api.ledger.gap)}, placed ${usd(api.ledger.placed)}, flag ${api.ledger.flag}; threads off: ${JSON.stringify(api.ledger.threads)}`);
	cmp("API's ledger vs the ledger read here", api.ledger.total, led + tools, "the API reads pi.usage differently");
	if (api.ledger.flag) fails++, console.log("  GAP  the API flags its ledger gap");
} else console.log("  /api/cost/daily reports no ledger (older server)");
// The latest snapshot vs the ledger rolled back to the snapshot's time.
const snaps = snapshots().sort((a, b) => a.at - b.at);
const last = snaps.at(-1);
const snapTotal = (s) => Object.values(s.models).reduce((n, u) => n + (u.cost?.total ?? 0), 0);
const sinceSnap = doneCost(last.at, Infinity);
console.log(`  usage latest snapshot ${new Date(last.at).toISOString()}: ${usd(snapTotal(last))}; cost since then (independent) ${usd(sinceSnap)}`);
cmp("snapshot + since - pings vs ledger", snapTotal(last) + sinceSnap - pingCost(last.at, Infinity), led, "calls straddling the snapshot, or calls in neither entries nor telemetry", last.at);

// Windows.
for (const [name, lo] of [
	["today", localMidnight(now)],
	["last 7 days", localMidnight(now) - 6 * DAY],
]) {
	const w = await get(`?from=${lo}&to=${now + 1}&calls=1`);
	const mine = entryCost(lo, now + 1) + extraCost(lo, now + 1);
	console.log(`${name} (from ${new Date(lo).toISOString()})`);
	console.log(`  independent: entries ${usd(entryCost(lo, now + 1))} + telemetry-only ${usd(extraCost(lo, now + 1))}`);
	cmp("API window total vs independent", w.total, mine, "pre-telemetry snapshot reconciliation inside the window, or a call between the two reads");
	// From snapshots: ledger now minus the last snapshot before lo, minus independent cost between that snapshot and lo.
	const before = snaps.filter((s) => s.at <= lo).at(-1);
	if (before) {
		// Snapshots are pi's ledger, so pings and aborted calls (no entry) are on the independent side only: take both out.
		const viaSnap = led - snapTotal(before) - (doneCost(before.at, lo) - pingCost(before.at, lo) - abortedCost(before.at, lo));
		const doneMine = doneCost(lo, now + 1);
		console.log(`  via snapshots: ledger now - snapshot ${new Date(before.at).toISOString()} - cost from it to the window start = ${usd(viaSnap)}`);
		cmp("snapshots vs independent - pings - aborted (calls by end time)", viaSnap, doneMine - pingCost(lo, now + 1) - abortedCost(lo, now + 1), "pre-telemetry compaction calls are invisible to the independent sum", before.at);
	}
}
verdict("totals", fails === 0, `${fails} gaps over $0.01`);
