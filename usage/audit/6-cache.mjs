// Check 6: cache health over the last 7 days. Cache-read share per call; calls writing > 20k cache tokens and why;
// their write cost; what pi-ai sends for cacheRetention "long"; whether system-prompt changes break the prefix.
// node usage/audit/6-cache.mjs
import { readFileSync } from "node:fs";
import { assistants, compactions, DAY, isQuota, localMidnight, open, PATHS, PUBLISHED, snapshots, usd, verdict } from "./lib.mjs";

const now = Date.now();
const week = localMidnight(now) - 6 * DAY;
const BIG = 20_000;
const HOUR = 3_600_000;
// Explicit 1h prompt caching only (Anthropic): quota and implicit-cache models (write1h === 0, e.g. Gemini) have no cache writes.
const all = assistants().filter((r) => r.u && !isQuota(r) && (PUBLISHED[r.model]?.write1h ?? 0) > 0);
const comps = compactions();
// Restarts: log appends a usage snapshot at every startup (cost.mjs recordUsageDaily), and once on a date change.
const snaps = snapshots().map((s) => s.at);
const db = open(PATHS.log);
const systems = db
	.prepare(
		`SELECT id, conversation_id AS thread, json_extract(record,'$.model[0].timestamp') AS at,
		        (SELECT group_concat(key) FROM json_each(record,'$.model[0].sections')) AS keys
		 FROM entries WHERE json_extract(record,'$.kind') = 'pi.system' ORDER BY id`,
	)
	.all();
db.close();

// Walk each thread in id order, remembering the previous call.
const prev = new Map();
const prev2 = new Map(); // the call before the previous one
const big = [];
const shares = [];
const uncached = []; // calls that sent > 5k input tokens uncached
const sysOf = new Map(); // entry id -> the system changes an uncached call followed
let w = { read: 0, ctx: 0 };
for (const r of all) {
	const u = r.u;
	const ctx = u.input + u.cacheRead + u.cacheWrite;
	const p = prev.get(r.thread);
	const pp = prev2.get(r.thread);
	if (p) prev2.set(r.thread, p);
	prev.set(r.thread, r);
	if (r.at < week) continue;
	if (ctx > 0) {
		shares.push(u.cacheRead / ctx);
		w.read += u.cacheRead;
		w.ctx += ctx;
	}
	// A system change since the previous call; or, when the previous call also sent its history uncached, the change
	// that call followed (the run goes on sending it uncached, e.g. thread 17437, 13 Nov 10:35:36 then 10:35:58).
	const sys = p ? systems.filter((s) => s.thread === r.thread && s.id > p.id && s.id < r.id) : [];
	if (!sys.length && p && sysOf.has(p.id)) sys.push(...sysOf.get(p.id));
	if (u.input > 5_000 && sys.length) sysOf.set(r.id, sys);
	const compacted = p && comps.some((c) => c.thread === r.thread && c.id > p.id && c.id < r.id);
	// The second call after a compaction (the first wrote the new prefix).
	const second = p && comps.some((c) => c.thread === r.thread && c.id < p.id && c.id > (pp?.id ?? 0));
	// A big write in the first 3 calls after a compaction whose read covers no more than the system prompt's cached part
	// (what the first call after the compaction read) is the new prefix being written: "after compaction".
	const sinceComp = comps.filter((c) => c.thread === r.thread && c.id < r.id).at(-1);
	const early = sinceComp && u.cacheWrite > BIG ? all.filter((x) => x.thread === r.thread && x.id > sinceComp.id && x.id <= r.id) : [];
	const afterComp = early.length >= 1 && early.length <= 3 && early.length > 1 && u.cacheRead <= early[0].u.cacheRead * 1.05 + 1000;
	// A new turn (the previous call ended with stop "stop") after a compaction that landed mid-turn (the call before it
	// ended with toolUse, and the turn went on to its end after it): the first call reads under 35% of the prefix the
	// previous call left (its cacheRead + cacheWrite) and rewrites the rest. Usage memo, "Not yet known"; 75843
	// (thread 16685) and 88130 (thread 60958).
	let midTurnComp = false;
	if (p && p.stop === "stop" && sinceComp && sinceComp.id < p.id && u.cacheWrite > BIG) {
		const before = all.findLast((x) => x.thread === r.thread && x.id < sinceComp.id);
		midTurnComp = before?.stop === "toolUse" && u.cacheRead < 0.35 * (p.u.cacheRead + p.u.cacheWrite);
	}
	const restarted = p && snaps.some((t) => t > p.at && t < r.at);
	const gap = p ? r.at - p.at : Infinity;
	const pcached = p ? p.u.cacheRead + p.u.cacheWrite : 0;
	const pr = PUBLISHED[r.model];
	// Input sent uncached (neither read nor written): what it cost above a cache read.
	if (u.input > 5_000) uncached.push({ r, sys: sys.map((s) => s.keys).join("+") || "-", restarted, extra: (u.input * (pr.input - pr.read)) / 1e6 });
	if (u.cacheWrite <= BIG) continue;
	const cause = !p
		? "first call"
		: p.model !== r.model
			? "model switch"
			: compacted || afterComp
				? "after compaction"
				: gap > HOUR
					? "idle > 1h"
					: restarted
						? "after restart"
						: midTurnComp
							? "new turn after a mid-turn compaction"
							: u.cacheRead >= 0.9 * pcached
								? "large new turn (prefix read)"
							: sys.length
								? "after system change"
								: second
									? "2nd call after compaction"
									: p.stop === "aborted"
										? "after an aborted call"
										: "unexplained";
	big.push({ r, cause, gap, pcached, writeCost: u.cost.cacheWrite, asRead: (u.cacheWrite * pr.read) / 1e6 });
}
shares.sort((a, b) => a - b);
const pc = (x) => (x === undefined ? "-" : `${(100 * x).toFixed(1)}%`);
const q = (f) => shares[Math.floor(f * (shares.length - 1))];
console.log(`last 7 days (from ${new Date(week).toISOString()}): ${shares.length} calls`);
console.log(`cache-read share of input-side tokens: weighted ${w.ctx ? ((100 * w.read) / w.ctx).toFixed(1) : "-"}%; per call p10 ${pc(q(0.1))} median ${pc(q(0.5))} p90 ${pc(q(0.9))}`);
const by = {};
for (const b of big) {
	const x = (by[b.cause] ??= { n: 0, tokens: 0, cost: 0, avoid: 0 });
	x.n++;
	x.tokens += b.r.u.cacheWrite;
	x.cost += b.writeCost;
	x.avoid += b.writeCost - b.asRead;
}
console.log(`calls writing > ${BIG} cache tokens: ${big.length}, write cost ${usd(big.reduce((n, b) => n + b.writeCost, 0))}`);
for (const [k, x] of Object.entries(by).sort((a, b) => b[1].cost - a[1].cost)) console.log(`  ${k.padEnd(28)} ${String(x.n).padStart(4)} calls ${String(x.tokens).padStart(9)} tokens write ${usd(x.cost)} (vs reading the same tokens: +${usd(x.avoid)})`);
const odd = big.filter((b) => b.cause === "unexplained" || b.cause === "after system change" || b.cause === "2nd call after compaction" || b.cause === "after an aborted call");
for (const b of odd)
	console.log(`    entry ${b.r.id} thread ${b.r.thread} ${new Date(b.r.at).toISOString()} ${b.cause}: gap ${(b.gap / 60000).toFixed(1)} min, read ${b.r.u.cacheRead} write ${b.r.u.cacheWrite}, previous call's cached prefix ${b.pcached}`);
const idle = big.filter((b) => b.cause === "idle > 1h").map((b) => b.gap / HOUR).sort((a, b) => a - b);
if (idle.length) console.log(`  idle gaps: min ${idle[0].toFixed(2)}h median ${idle[idle.length >> 1].toFixed(1)}h`);

// Calls that sent most of their context as plain input: the cache neither read nor written past the system prompt.
const afterSys = uncached.filter((x) => x.sys !== "-");
console.log(`calls sending > 5k input tokens uncached: ${uncached.length}, ${afterSys.length} of them right after a pi.system change; extra over cache-read price ${usd(uncached.reduce((n, x) => n + x.extra, 0))}`);
for (const x of uncached) console.log(`  entry ${x.r.id} thread ${x.r.thread} ${new Date(x.r.at).toISOString()} input ${x.r.u.input} read ${x.r.u.cacheRead} write ${x.r.u.cacheWrite} after system change: ${x.sys}${x.restarted ? ", after a log restart" : ""} (+${usd(x.extra)})`);

// What pi-ai sends: cache_control for cacheRetention "long".
const dir = new URL(import.meta.resolve("@earendil-works/pi-ai/models")).pathname.replace(/dist\/.*$/, "");
const src = readFileSync(`${dir}dist/api/anthropic-messages.js`, "utf8").split("\n");
const show = (re) => src.map((l, i) => [i + 1, l]).filter(([, l]) => re.test(l)).map(([i, l]) => `  anthropic-messages.js:${i}: ${l.trim()}`);
console.log("pi-ai request code:");
console.log([...show(/const ttl = retention === "long"/), ...show(/cacheControl: \{ type: "ephemeral"/), ...show(/cache_control: cacheControl/), ...show(/lastBlock.cache_control = cacheControl/)].join("\n"));
const after = all.filter((r) => r.at >= week && r.u.cacheWrite > 0);
const all1h = after.every((r) => r.u.cacheWrite1h === r.u.cacheWrite);
console.log(`API-reported 1h share of cache writes in the window: ${after.filter((r) => r.u.cacheWrite1h === r.u.cacheWrite).length}/${after.length} calls wholly 1h`);
// Second calls after a compaction that read only the system prefix: 4 of 125 since 1 Nov (8250 idle 82 min; 14175
// 45 min, 22454 7.8 min, 29501 27 min). Each read about the system prompt's size (7k, 19k, 24k at the time) and rewrote
// the summary + first reply that the first call had just written with a 1h ttl. Request bodies are not stored, so a
// lost cache entry and a differing request cannot be told apart; at ~$0.3-0.7 each they are counted and listed, not
// failed on (Usage thread, 14 Nov). A new pattern (cause "unexplained") still fails.
const KNOWN = {};
const second = big.filter((b) => b.cause === "2nd call after compaction");
if (second.length) console.log(`  2nd call after compaction, prefix lost: ${second.length}, ${usd(second.reduce((n, b) => n + b.writeCost, 0))} (${second.map((b) => b.r.id).join(", ")})`);
for (const b of odd.filter((b) => KNOWN[b.r.id])) console.log(`  known: entry ${b.r.id}: ${KNOWN[b.r.id]}`);
// A call right after an aborted one read only part of the prefix the aborted call had written (main, 18 Nov 17:41:52Z
// and 17:41:58Z: read 29,973 of 109,836, both after aborted calls during the server-heal restarts; the call after that
// read it all). Counted and listed as their own cause, not failed on; why the write didn't hold is unknown.
const abortedPrev = big.filter((b) => b.cause === "after an aborted call");
if (abortedPrev.length) console.log(`  after an aborted call, prefix lost: ${abortedPrev.length}, ${usd(abortedPrev.reduce((n, b) => n + b.writeCost, 0))} (${abortedPrev.map((b) => b.r.id).join(", ")})`);
// Counted and listed like the others: the turn's first call after a compaction that landed mid-turn, 3 of 15 since 15 Nov
// (0 of 59 compactions between turns); its cause is unknown, the request body isn't stored.
const midTurn = big.filter((b) => b.cause === "new turn after a mid-turn compaction");
if (midTurn.length) console.log(`  new turn after a mid-turn compaction, prefix lost: ${midTurn.length}, ${usd(midTurn.reduce((n, b) => n + b.writeCost, 0))} (${midTurn.map((b) => b.r.id).join(", ")})`);
const broke = odd.filter((b) => !KNOWN[b.r.id] && b.cause !== "2nd call after compaction" && b.cause !== "after an aborted call").length;
// Uncached sends after a system change are accepted: counted and priced, not failed on.
// So is one right after a log restart, as for big writes (entry 53117, Todos, 16 Nov 16:33:48Z: the call 21 s after the
// home re-layout's restart sent 77k uncached; the next call read its cache again).
const afterRestart = uncached.filter((x) => x.sys === "-" && x.restarted).length;
const strayUncached = uncached.filter((x) => x.sys === "-" && !x.restarted).length;
verdict("cache health", all1h && broke === 0 && strayUncached === 0, `${w.ctx ? ((100 * w.read) / w.ctx).toFixed(1) : "-"}% read share, ${big.length} big writes (${broke} broke the prefix without idle/compaction/restart/model switch; ${second.length} 2nd calls after compaction lost it, ${abortedPrev.length} calls after an aborted call, ${midTurn.length} new turns after a mid-turn compaction, counted), ${uncached.length} calls sent their history uncached (${uncached.length - strayUncached - afterRestart} after a system change, ${afterRestart} after a restart, accepted; ${strayUncached} other), 1h ttl on every write: ${all1h}`);
