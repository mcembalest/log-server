// Check 2: every pi.assistant entry's recorded usage.cost.total vs tokens x published price (lib.mjs), recomputed here.
// Also checks that the recorded parts add up to the recorded total.
// node usage/audit/2-per-call.mjs
import { assistants, isQuota, price, usd, verdict } from "./lib.mjs";

const rows = assistants();
const noUsage = rows.filter((r) => !r.u).length;
let n = 0, recorded = 0, mine = 0, partsOff = 0, unpriced = 0, quota = 0;
const diffs = [];
for (const r of rows) {
	if (!r.u) continue;
	// Subscription quota: must be recorded at $0; a non-zero cost counts as off.
	const p = isQuota(r) ? 0 : price(r.responseModel ?? r.model, r.u);
	if (isQuota(r)) quota++;
	if (p === undefined) {
		unpriced++;
		continue;
	}
	n++;
	const c = r.u.cost ?? {};
	recorded += c.total ?? 0;
	mine += p;
	const parts = (c.input ?? 0) + (c.output ?? 0) + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0);
	if (Math.abs(parts - (c.total ?? 0)) > 1e-9) partsOff++;
	diffs.push({ id: r.id, thread: r.thread, at: new Date(r.at).toISOString(), model: r.model, recorded: c.total ?? 0, mine: p, d: (c.total ?? 0) - p, u: r.u });
}
diffs.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
const off = diffs.filter((x) => Math.abs(x.d) > 1e-6);
console.log(`pi.assistant entries: ${rows.length} (${noUsage} without usage, ${unpriced} with no published price, ${quota} subscription-quota calls checked at $0)`);
console.log(`priced: ${n}; recorded total ${usd(recorded)}, recomputed ${usd(mine)}, difference ${usd(recorded - mine)}`);
console.log(`calls off by more than $0.000001: ${off.length}; calls whose cost parts don't sum to cost.total: ${partsOff}`);
console.log("worst 5:");
for (const x of diffs.slice(0, 5))
	console.log(`  entry ${x.id} thread ${x.thread} ${x.at} ${x.model} recorded ${usd(x.recorded)} recomputed ${usd(x.mine)} diff ${x.d.toExponential(2)} tokens in ${x.u.input} out ${x.u.output} read ${x.u.cacheRead} write ${x.u.cacheWrite} (1h ${x.u.cacheWrite1h ?? "-"})`);
verdict("per-call arithmetic", off.length === 0 && partsOff === 0 && unpriced === 0, `${n} calls, total diff ${usd(recorded - mine)}, ${off.length} off`);
