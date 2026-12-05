// Check 5: what costs money and isn't counted. log's own paths (compaction, threads, codemode models, night, events,
// updates) and the workers' Claude Code sessions (~/.claude/projects/**/*.jsonl, message.usage), priced with the same
// published table (lib.mjs). Read-only.
// node usage/audit/5-coverage.mjs [port]
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { abortedCalls, assistants, compactions, DAY, HOME, ledger, localMidnight, open, PATHS, price, PUBLISHED, REAL_HOME, usd, verdict } from "./lib.mjs";

const port = process.argv[2] ?? process.env.REXCEL_PORT ?? 4747;
const now = Date.now();
const today = localMidnight(now);
const week = today - 6 * DAY;
const findings = [];

// --- log's own paths ---
const rows = assistants().filter((r) => r.u);
const led = ledger();
const ledCost = (d, b) => Object.values(d[b] ?? {}).reduce((n, u) => n + (u.cost?.total ?? 0), 0);
const api = await (await fetch(`http://localhost:${port}/api/cost/daily`)).json();

// Compaction: pi-durable's compaction records its usage in pi.usage (harness/compaction.js recordUsage) but writes no
// pi.assistant entry; the API recovers it from telemetry (since 2026-11-03) and snapshot gaps (before).
const entryByThread = new Map();
for (const r of rows) entryByThread.set(r.thread, (entryByThread.get(r.thread) ?? 0) + r.u.cost.total);
const ledgerTotal = led.reduce((n, d) => n + ledCost(d, "models"), 0);
const entryTotal = [...entryByThread.values()].reduce((a, b) => a + b, 0);
console.log(`compaction: ${compactions().length} pi.compaction entries; ledger - entries = ${usd(ledgerTotal - entryTotal)}; API compactionCall cause ${usd(api.causes.compactionCall)}`);

// Threads: every conversation with a ledger cost must appear in the API's threads, at the ledger's amount give or take
// unattributed compaction calls ("?").
console.log(`threads: ledger has ${led.filter((d) => ledCost(d, "models") > 0).length} costed conversations, API lists ${Object.keys(api.threads).length} (incl. "?" ${usd(api.threads["?"] ?? 0)})`);
let threadGap = 0;
// A thread's pings (the removed keep-warm pinger) are in the API's thread total but never in pi.usage: left out here.
const pingsOf = (t) => api.warm?.threads?.[t] ?? 0;
console.log(`pings (keep-warm, removed): ${api.warm?.calls ?? 0}, ${usd(api.warm?.cost ?? 0)}, left out of the per-thread ledger comparison`);
// So are calls billed and then aborted before pi wrote their entry (telemetry, by the thread their trace names).
const abortedBy = {};
for (const c of abortedCalls(new Set(rows.map((r) => r.rid).filter(Boolean)))) abortedBy[c.thread ?? "?"] = (abortedBy[c.thread ?? "?"] ?? 0) + c.cost;
console.log(`aborted after billing, no entry: ${usd(Object.values(abortedBy).reduce((a, b) => a + b, 0))}, left out of the per-thread ledger comparison`);
const abortedOf = (t) => abortedBy[String(t)] ?? 0;
for (const d of led) {
	const l = ledCost(d, "models");
	const a = (api.threads[d.thread] ?? 0) - pingsOf(d.thread) - abortedOf(d.thread);
	if (Math.abs(l - a) > 0.01) console.log(`  thread ${d.thread}: ledger ${usd(l)} API ${usd(a)} (gap ${usd(l - a)})`);
	threadGap += l - a;
}
console.log(`  sum of per-thread gaps ${usd(threadGap)} vs API "?" ${usd(api.threads["?"] ?? 0)} less its aborted ${usd(abortedOf("?"))} and other non-ledger keys ${JSON.stringify(Object.keys(api.threads).filter((t) => t !== "?" && !led.some((d) => String(d.thread) === t)))}`);
if (Math.abs(threadGap - ((api.threads["?"] ?? 0) - abortedOf("?"))) > 0.01) findings.push("per-thread totals don't reconcile with the ledger");

// Codemode classify/generateImages: their usage goes to pi.usage's tools bucket (harness/tool.js recordUsage "tools").
const toolsCost = led.reduce((n, d) => n + ledCost(d, "tools"), 0);
const db = open(PATHS.log);
const classifyCalls = db.prepare(`SELECT count(*) AS n FROM entries WHERE record LIKE '%pi.codemode.models.%'`).get().n;
console.log(`codemode models: ledger tools bucket ${usd(toolsCost)} over ${led.length} conversations; entries naming pi.codemode.models.*: ${classifyCalls}`);
console.log(`  note: harness.usage().models (the usage snapshots) and the API both leave the tools bucket out; it is $0 today`);

// Night, events, gate sweep, updates: they submit notes into the main thread (log.mjs root.submit), so the turns they
// cause are ordinary pi.assistant entries. Their own code makes no model call.
const kinds = Object.fromEntries(db.prepare(`SELECT json_extract(record,'$.kind') AS k, count(*) AS n FROM entries WHERE json_extract(record,'$.kind') IN ('log.event','log.third') GROUP BY k`).all().map((r) => [r.k, r.n]));
const dir = new URL("../../", import.meta.url).pathname;
const modelCallsIn = (f) => {
	const s = readFileSync(join(dir, f), "utf8");
	return /streamSimple|completeSimple|\.complete\(|api\.anthropic|claude -p|"claude"/.test(s);
};
const docsSh = `${REAL_HOME}/Ref/software/rex/update.sh`;
const shCalls = existsSync(docsSh) && /claude|anthropic/i.test(readFileSync(docsSh, "utf8"));
console.log(`notes into log: ${JSON.stringify(kinds)}; model calls in code: night.mjs ${modelCallsIn("night.mjs")}, events.mjs ${modelCallsIn("workers/events.mjs")}, rex docs update.sh ${shCalls}`);
db.close();

// --- Workers: Claude Code sessions ---
const root = `${REAL_HOME}/.claude/projects`;
const files = [];
const walk = (d) => {
	for (const e of readdirSync(d, { withFileTypes: true })) {
		const p = join(d, e.name);
		if (e.isDirectory()) walk(p);
		else if (e.name.endsWith(".jsonl") && statSync(p).mtimeMs >= week) files.push(p);
	}
};
walk(root);
const calls = new Map(); // message.id -> { at, model, u, cwd, sub, session }
// A session's folder: the first cwd its main file records (a subagent file, at any depth under <session>/subagents/, belongs to <session>.jsonl).
const firstCwd = new Map();
const sessionOf = (f) => (f.includes("/subagents/") ? `${f.slice(0, f.indexOf("/subagents/"))}.jsonl` : f);
const cwdOf = async (f) => {
	if (firstCwd.has(f)) return firstCwd.get(f);
	let cwd = "?";
	try {
		const rl = createInterface({ input: createReadStream(f), crlfDelay: Infinity });
		for await (const line of rl) {
			const m = /"cwd":"([^"]+)"/.exec(line);
			if (m) {
				cwd = m[1];
				rl.close();
				break;
			}
		}
	} catch {}
	firstCwd.set(f, cwd);
	return cwd;
};
for (const f of files) {
	const session = sessionOf(f);
	const rl = createInterface({ input: createReadStream(f), crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line.includes('"usage"')) continue;
		let j;
		try {
			j = JSON.parse(line);
		} catch {
			continue;
		}
		const m = j.message;
		if (!m?.usage || !m.id || m.model === "<synthetic>") continue;
		const at = Date.parse(j.timestamp);
		if (!(at >= week)) continue;
		const prev = calls.get(m.id);
		// A message is written once per content block with the same usage; keep the largest output count.
		if (prev && (prev.u.output_tokens ?? 0) >= (m.usage.output_tokens ?? 0)) continue;
		calls.set(m.id, { at, model: m.model, u: m.usage, cwd: j.cwd, session, sub: f.includes("/subagents/"), fast: m.usage.speed && m.usage.speed !== "standard" });
	}
}
for (const c of calls.values()) c.home = await cwdOf(c.session);
// The API reads the same files a moment later: compare up to a common end, a minute ago.
const until = now - 60_000;
const agg = (lo, hi = Infinity) => {
	const out = { calls: 0, cost: 0, unpriced: {}, tokens: { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 }, byModel: {}, byCwd: {}, byHome: {} };
	for (const c of calls.values()) {
		if (c.at < lo || c.at >= hi) continue;
		const w = c.u.cache_creation_input_tokens ?? 0;
		const w1h = c.u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
		const u = { input: c.u.input_tokens ?? 0, output: c.u.output_tokens ?? 0, cacheRead: c.u.cache_read_input_tokens ?? 0, cacheWrite: w, cacheWrite1h: w1h };
		const p = price(c.model, u);
		out.calls++;
		out.tokens.input += u.input;
		out.tokens.output += u.output;
		out.tokens.cacheRead += u.cacheRead;
		out.tokens.write1h += w1h;
		out.tokens.write5m += w - w1h;
		if (p === undefined) {
			out.unpriced[c.model] = (out.unpriced[c.model] ?? 0) + 1;
			continue;
		}
		out.cost += p;
		out.byModel[c.model] = (out.byModel[c.model] ?? 0) + p;
		const k = (c.cwd ?? "?").replace(REAL_HOME, "~");
		out.byCwd[k] = (out.byCwd[k] ?? 0) + p;
		const h = c.home.replace(REAL_HOME, "~");
		out.byHome[h] = (out.byHome[h] ?? 0) + p;
	}
	return out;
};
const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${usd(v)}`).join("; ");
console.log(`\nClaude Code sessions: ${files.length} jsonl files touched since ${new Date(week).toISOString()}, ${calls.size} distinct API messages`);
for (const [name, lo] of [["today", today], ["last 7 days", week]]) {
	const a = agg(lo);
	console.log(`  ${name}: ${a.calls} calls, API-equivalent ${usd(a.cost)}; tokens ${JSON.stringify(a.tokens)}`);
	console.log(`    by model: ${top(a.byModel, 6)}; unpriced (no published row in lib.mjs): ${JSON.stringify(a.unpriced)}`);
	console.log(`    top cwds: ${top(a.byCwd, 6)}`);
}
const w = agg(week);
const fast = [...calls.values()].filter((c) => c.fast).length;
const sub = [...calls.values()].filter((c) => c.sub).length;
console.log(`  fast-mode calls (priced higher, not modelled here): ${fast}; subagent calls (included above): ${sub}`);
console.log(`  these are every Claude Code session on this machine (the user's own and workers'); workers.json keeps only live workers, so the split can't be made from logs`);
const logWeek = rows.filter((r) => r.at >= week).reduce((n, r) => n + r.u.cost.total, 0);
console.log(`  log's own transcript cost over the same 7 days: ${usd(logWeek)}; Claude Code / log = ${(w.cost / logWeek).toFixed(2)}x`);
// The Usage UI's Claude Code series (/api/cost/daily claudeCode, by the folder each session started in) against this
// recount, over the same windows.
for (const [name, lo] of [["today", today], ["last 7 days", week]]) {
	const a = agg(lo, until);
	const r = await (await fetch(`http://localhost:${port}/api/cost/daily?from=${lo}&to=${until}`)).json();
	const cc = r.claudeCode;
	if (!cc) {
		findings.push(`Claude Code sessions ${usd(a.cost)} (${name}) are not in the Usage UI`);
		continue;
	}
	const gap = cc.total - a.cost;
	console.log(`  Usage UI ${name} (to ${new Date(until).toISOString()}): API ${usd(cc.total)} vs recount ${usd(a.cost)} (gap ${usd(gap)}), ${cc.calls} vs ${a.calls} calls`);
	if (Math.abs(gap) > 0.01) findings.push(`Claude Code ${name}: API ${usd(cc.total)} vs recount ${usd(a.cost)}`);
	const folders = new Set([...Object.keys(a.byHome), ...Object.keys(cc.cwds)]);
	let off = 0;
	for (const k of folders) {
		const x = cc.cwds[k]?.cost ?? 0;
		const y = a.byHome[k] ?? 0;
		if (Math.abs(x - y) > 0.01) {
			off++;
			console.log(`    folder ${k}: API ${usd(x)} vs recount ${usd(y)}`);
		}
	}
	console.log(`    by folder (where each session started): ${folders.size} folders, ${off} off by more than $0.01; top: ${top(a.byHome, 4)}`);
	if (off) findings.push(`Claude Code ${name}: ${off} folders differ`);
}
verdict("coverage", findings.length === 0, findings.join("; ") || "everything that costs money is counted");
