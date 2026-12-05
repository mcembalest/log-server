// What system-prompt changes cost: for each pi.system entry (a section or the tool list changed in one thread), the
// calls after it in that thread until one reads its cache again, and what they paid above reading the same tokens.
// Grouped by the changed sections and by ISO week. Also: fx's two headline metrics per day, the cache-read share of
// later input (calls after a thread's first) and prefix breaks (calls whose cache read fell below 90% of the previous
// call's cached prefix, within the 1h cache life and without a compaction in between).
// node usage/sysbreaks.mjs [days=14]
import { assistants, compactions, isQuota, open, PATHS, PUBLISHED } from "./audit/lib.mjs";

const days = Number(process.argv[2] ?? 14);
const since = Date.now() - days * 86_400_000;
// Explicit 1h prompt caching only (Anthropic): quota and implicit-cache models (write1h === 0, e.g. Gemini) have no cache writes.
const all = assistants().filter((r) => r.u && !isQuota(r) && (PUBLISHED[r.model]?.write1h ?? 0) > 0);
const comps = compactions();
const db = open(PATHS.log);
const systems = db
	.prepare(
		`SELECT id, conversation_id AS thread, (SELECT group_concat(key) FROM json_each(record,'$.model[0].sections')) AS keys,
		        json_array_length(record,'$.model[0].toolsAdded') AS added
		 FROM entries WHERE json_extract(record,'$.kind') = 'pi.system' ORDER BY id`,
	)
	.all();
db.close();
const usd = (n) => `$${n.toFixed(2)}`;
const day = (t) => new Date(t).toLocaleDateString("sv-SE");
const byThread = new Map();
for (const r of all) (byThread.get(r.thread) ?? byThread.set(r.thread, []).get(r.thread)).push(r);

// Extra over a cache read: uncached input at (input - read), cache writes of the old prefix at (write - read).
const extraOf = (r, lost) => {
	const p = PUBLISHED[r.model];
	const unc = Math.min(r.u.input, lost);
	const wr = Math.min(r.u.cacheWrite, Math.max(0, lost - unc));
	return (unc * (p.input - p.read) + wr * (p.write1h - p.read)) / 1e6;
};
const events = [];
for (const s of systems) {
	const calls = byThread.get(s.thread) ?? [];
	const i = calls.findIndex((r) => r.id > s.id);
	if (i < 1) continue;
	const prev = calls[i - 1];
	if (prev.at < since - 86_400_000) continue;
	// A full re-render right after a compaction is the compaction's cost, not a change's; a gap past the 1h cache is expiry.
	if (comps.some((c) => c.thread === s.thread && c.id > prev.id && c.id < s.id)) continue;
	if (calls[i].at - prev.at >= 3_600_000) continue;
	const prefix = prev.u.cacheRead + prev.u.cacheWrite;
	let extra = 0, n = 0;
	for (let j = i; j < calls.length && n < 20; j++) {
		const r = calls[j];
		if (comps.some((c) => c.thread === r.thread && c.id < r.id && c.id > s.id)) break;
		if (r.u.cacheRead >= 0.9 * prefix) break;
		extra += extraOf(r, prefix - r.u.cacheRead);
		n++;
	}
	const keys = [s.keys, s.added ? "tools" : null].filter(Boolean).join(",") || "(empty)";
	events.push({ s, at: calls[i].at, keys, extra, n });
}
const inWin = events.filter((e) => e.at >= since);
const group = (f) => {
	const g = {};
	for (const e of inWin) {
		const k = f(e);
		const x = (g[k] ??= { n: 0, hit: 0, extra: 0 });
		x.n++;
		if (e.n) x.hit++;
		x.extra += e.extra;
	}
	return Object.entries(g).sort((a, b) => b[1].extra - a[1].extra);
};
console.log(`# System-prompt changes, last ${days} days: ${inWin.length} thread-changes, ${usd(inWin.reduce((n, e) => n + e.extra, 0))} above cache-read price`);
console.log("\n## By section changed (one change can name several)");
const per = {};
for (const e of inWin) for (const k of e.keys.split(",")) { const x = (per[k] ??= { n: 0, extra: 0 }); x.n++; x.extra += e.extra; }
for (const [k, x] of Object.entries(per).sort((a, b) => b[1].extra - a[1].extra)) console.log(`${k.padEnd(12)} in ${String(x.n).padStart(4)} changes, ${usd(x.extra)} (shared when named together)`);
console.log("\n## By exact set");
for (const [k, x] of group((e) => e.keys)) console.log(`${k.padEnd(52)} ${String(x.n).padStart(4)} changes, ${String(x.hit).padStart(4)} broke the cache, ${usd(x.extra)}`);
console.log("\n## By day");
for (const [k, x] of group((e) => day(e.at)).sort()) console.log(`${k} ${String(x.n).padStart(4)} changes, ${usd(x.extra)}`);

// fx's headline metrics per day.
console.log("\n## Headline metrics per day (fx): cache-read share of later input; prefix breaks");
const d = {};
for (const [, calls] of byThread) {
	for (let i = 1; i < calls.length; i++) {
		const r = calls[i], p = calls[i - 1];
		if (r.at < since) continue;
		const x = (d[day(r.at)] ??= { read: 0, ctx: 0, breaks: 0, sysBreaks: 0, calls: 0 });
		x.calls++;
		x.read += r.u.cacheRead;
		x.ctx += r.u.input + r.u.cacheRead + r.u.cacheWrite;
		const prefix = p.u.cacheRead + p.u.cacheWrite;
		const compacted = comps.some((c) => c.thread === r.thread && c.id > p.id && c.id < r.id);
		if (!compacted && r.at - p.at < 3_600_000 && prefix > 10_000 && r.u.cacheRead < 0.9 * prefix) {
			x.breaks++;
			if (systems.some((s) => s.thread === r.thread && s.id > p.id && s.id < r.id)) x.sysBreaks++;
		}
	}
}
for (const [k, x] of Object.entries(d).sort()) console.log(`${k} ${String(x.calls).padStart(5)} later calls, read share ${((100 * x.read) / x.ctx).toFixed(1)}%, prefix breaks ${x.breaks} (${x.sysBreaks} right after a system change)`);
