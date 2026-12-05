// Check 1: pi-ai's price table vs Anthropic's published prices, and which cache-write multiplier pi-ai charges.
// node usage/audit/1-prices.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LONG_PRICES, PRICES, claudeCodeCalls } from "../claudecode.mjs";
import { NEON_KEY_PRICES } from "../../harness/agy.mjs";
import { assistants, isQuota, PUBLISHED, PRICING_URL, verdict } from "./lib.mjs";

const require = createRequire(import.meta.url);
const piDir = new URL(import.meta.resolve("@earendil-works/pi-ai/models")).pathname.replace(/dist\/.*$/, "");
const piVersion = JSON.parse(readFileSync(`${piDir}package.json`, "utf8")).version;
const table = JSON.parse(readFileSync(`${piDir}dist/providers/data/anthropic.json`, "utf8"))["anthropic-messages"];
const all = assistants();
const quotaModels = [...new Set(all.filter(isQuota).map((r) => r.model))];
// Neon on a paid key (responseModel ...@key) is priced at Gemini's published rates, not pi-ai's Anthropic table: checked
// below against agy.mjs NEON_KEY_PRICES.
const used = [...new Set(all.filter((r) => !isQuota(r) && r.model !== "gemini-4-neon").map((r) => r.model))];
const keyCalls = all.filter((r) => r.model === "gemini-4-neon" && !isQuota(r)).length;
// A quota model's responseModel carries an effort suffix (gemini-4-neon-<effort>): not a fallback.
const fallbacks = all.filter((r) => r.responseModel && r.responseModel !== r.model && !isQuota(r) && !r.responseModel.startsWith(`${r.model}-`)).length;

console.log(`pi-ai ${piVersion}; models in pi.assistant entries: ${used.join(", ")}; answers served by a fallback model: ${fallbacks}`);
console.log(`published: ${PRICING_URL} (fetched 2026-11-10)\n`);
console.log("model              | source    | input | output | cacheRead | write 5m | write 1h");
let bad = 0;
for (const m of quotaModels) console.log(`${m.padEnd(18)} | quota     | 0 | 0 | 0 | 0 | 0 (subscription quota)`);
for (const m of used) {
	const pi = table[`chat:${m}`]?.cost;
	const pub = PUBLISHED[m];
	if (!pi || !pub) {
		console.log(`${m.padEnd(18)} | missing   | pi-ai ${JSON.stringify(pi)} published ${JSON.stringify(pub)}`);
		bad++;
		continue;
	}
	// pi-ai's calculateCost (dist/models.js) charges 1h writes at rates.input * 2, 5m writes at rates.cacheWrite.
	const pi1h = pi.input * 2;
	console.log(`${m.padEnd(18)} | pi-ai     | ${pi.input} | ${pi.output} | ${pi.cacheRead} | ${pi.cacheWrite} | ${pi1h} (input x2)`);
	console.log(`${m.padEnd(18)} | published | ${pub.input} | ${pub.output} | ${pub.read} | ${pub.write5m} | ${pub.write1h}`);
	if (pi.tiers?.length) console.log(`  pi-ai has tiers: ${JSON.stringify(pi.tiers)}`);
	const same = pi.input === pub.input && pi.output === pub.output && pi.cacheRead === pub.read && pi.cacheWrite === pub.write5m && pi1h === pub.write1h && !pi.tiers?.length;
	if (!same) bad++;
}

// The multiplier pi-ai applies, read from its source rather than assumed.
const src = readFileSync(`${piDir}dist/models.js`, "utf8");
const line = src.split("\n").find((l) => l.includes("usage.cost.cacheWrite ="))?.trim();
console.log(`\npi-ai dist/models.js: ${line}`);
const rows = all.filter((r) => r.u && !isQuota(r));
const writes = rows.reduce((n, r) => n + (r.u.cacheWrite ?? 0), 0);
const w1h = rows.reduce((n, r) => n + Math.min(r.u.cacheWrite1h ?? 0, r.u.cacheWrite ?? 0), 0);
const noField = rows.filter((r) => (r.u.cacheWrite ?? 0) > 0 && r.u.cacheWrite1h === undefined).length;
console.log(`cache writes in entries: ${writes} tokens, of which the API reported ${w1h} as 1h (${writes ? ((100 * w1h) / writes).toFixed(1) : "0.0"}%); calls with writes but no cacheWrite1h field: ${noField}`);
// Neon "pro" is quota ($0); "key" (@key) is $3 / $15 / $0.15 per MTok, in agy.mjs and PUBLISHED alike.
const neon = PUBLISHED["gemini-4-neon"];
const neonSame = neon.input === NEON_KEY_PRICES.input && neon.output === NEON_KEY_PRICES.output && neon.read === NEON_KEY_PRICES.cacheRead && neon.write5m === NEON_KEY_PRICES.cacheWrite && neon.write1h === NEON_KEY_PRICES.cacheWrite;
console.log(`gemini-4-neon: pro = quota ($0); key = ${neon.input} / ${neon.output} / ${neon.read} (${keyCalls} paid-key calls in entries); agy.mjs ${neonSame ? "matches" : "DIFFERS from"} published`);
if (!neonSame) bad++;
verdict("prices", bad === 0, `${used.length} models, ${bad} differ from ${PRICING_URL}`);

// Claude Code's own table (claudecode.mjs PRICES, LONG_PRICES) against PUBLISHED, for every model in Claude Code's calls
// still on disk. A model with no row there, or a row that differs, fails.
const cc = [...new Set(claudeCodeCalls().map((c) => c.model))].sort();
const row = (p) => [p.input, p.write5m, p.write1h, p.read, p.output];
let ccBad = 0;
for (const m of cc) {
	const pub = PUBLISHED[m];
	const mine = PRICES[m];
	const ok = pub && mine && row(pub).every((v, i) => v === mine[i]) && (pub.long ? LONG_PRICES[m]?.every((v, i) => v === row(pub.long)[i]) : !LONG_PRICES[m]);
	if (!ok) {
		console.log(`claudecode.mjs ${m}: ${mine ? JSON.stringify(mine) : "no row"} vs published ${pub ? JSON.stringify(row(pub)) : "no row"}`);
		ccBad++;
	}
}
verdict("claudecode-prices", ccBad === 0, `${cc.length} models in Claude Code calls (${cc.join(", ")}), ${ccBad} missing or differing`);
