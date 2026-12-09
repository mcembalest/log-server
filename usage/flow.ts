// Log's daily flow, as code: messages between its organs, model cost, jobs; the diagram; and the
// triggers that wake the Usage thread (the Usage thread) only when something trips. No model calls. Reads log.sqlite and
// $LOG_HOME/jobs read-only; writes only through state.mjs (log_state store "flow", key = the day) and the PNG.
// Usage: node usage/flow.mjs [--days N, default 30] [--json] [--svg [file]] [--png [file]]
//                            [--triggers [--dry]]   print the tripped notes (--dry: write nothing)
//                            [--daily]              the 06:00 run: store the 30 days, redraw the PNG, print {notes} as JSON
// log.mjs runs --daily once a day (which also runs usage/reactions.ts) and posts each note to the Usage thread (by: "Usage (flow)"), as backup.mjs is run.
import { react } from "./reactions.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAIN, ORGAN_NAMES, ORGAN_THREADS as ORGAN_SET, dayStartMs, localDay } from "../server/organs.ts";
import { logHome } from "../server/places.ts";
import { set } from "../server/state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000; // days are the instance's local days (organs.mjs TZ)
const ORG = ORGAN_NAMES; // organs.mjs: this instance's organ threads, by id
const node = (cid) => ORG[cid] ?? "work threads";
const ymd = (t) => localDay(t);
const hr = (t) => new Date(t).getHours();
const dayStart = (t) => dayStartMs(localDay(t));
const fromBy = (by) => {
	if (!by) return "other";
	if (by.startsWith("log (main")) return "main";
	const m = by.match(/^(?:artifact|room) (\d+)/);
	if (m) return node(+m[1]);
	if (/Rexcel jobs/.test(by)) return "jobs";
	return "clocks"; // Something's wrong, cost alert, shared page feedback: machine-sent
};
const TURN_END = ["stop", "end_turn", "endTurn"];
const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};

// Everything in [from, to), as plain lists the summaries below cut by window.
export const read = (home, from, to) => {
	const db = new DatabaseSync(`${home}/log.sqlite`, { readOnly: true });
	const msgs = []; // { t, c, kind: user|third|event, src }
	const turns = []; // { t, c, cost, folded, cls, src }  a turn's cost, kept to where it ended; cls max|talk|machine by its trigger
	const last = {}, cur = {}; // per conversation: the latest trigger entry, and the trigger of the turn under way
	const calls = []; // { t, c, cost }          each model call
	const acc = {};
	for (const { c, r } of db.prepare("SELECT conversation_id c, record r FROM entries WHERE id > 2700 ORDER BY id").all()) {
		const e = JSON.parse(r);
		const k = e.kind;
		if (k === "log.user" || k === "log.third" || k === "log.event") {
			const t = e.data?.at;
			last[c] = k === "log.user" ? { cls: "max", src: "User" }
				: k === "log.event" ? { cls: "machine", src: "clocks", wake: /^\[event · daily round\]/.test(e.data?.text ?? "") }
				: ((s) => ({ cls: ["jobs", "clocks", "other"].includes(s) ? "machine" : "talk", src: s }))(fromBy(e.data?.by));
			if (!(t >= from && t < to)) continue;
			if (k === "log.user") msgs.push({ t, c, kind: "user", src: "User" });
			else if (k === "log.third") msgs.push({ t, c, kind: "third", src: fromBy(e.data.by) });
			else msgs.push({ t, c, kind: "event", src: /^\[(job|event) · \d\d:\d\d(:\d\d)? · cel|cel\(/.test(e.data?.text ?? "") ? "jobs" : "clocks" });
		} else if (k === "pi.assistant") {
			const m = e.model?.[0];
			const t = m?.timestamp;
			if (!(t >= from && t < to)) continue;
			const cost = m.usage?.cost?.total ?? 0;
			cur[c] ??= last[c] ?? { cls: "machine", src: "clocks" };
			calls.push({ t, c, cost });
			acc[c] = (acc[c] ?? 0) + cost;
			if (TURN_END.includes(m.stopReason)) {
				const txt = (m.content ?? []).filter((x) => x.type === "text").map((x) => x.text).join("").trim();
				turns.push({ t, c, cost: acc[c], folded: txt === "·" || txt === "", ...cur[c] });
				acc[c] = 0;
				delete cur[c];
			}
		}
	}
	db.close();
	const jobs = [];
	for (const f of readdirSync(`${home}/jobs`)) {
		if (!f.endsWith(".json")) continue;
		let j;
		try { j = JSON.parse(readFileSync(`${home}/jobs/${f}`, "utf8")); } catch { continue; }
		const t = +j.set;
		if (!(t >= from && t < to)) continue;
		jobs.push({ t, from: j.from ? node(+j.from) : "unknown", cost: j.usage?.cost ?? j.cost ?? 0, outcome: String(j.outcome ?? "?").split(/[ :]/)[0], landed: (j.events ?? []).some((e) => e.kind === "landed"), brief: j.name ?? j.brief ?? j.id, id: j.id });
	}
	return { msgs, turns, calls, jobs };
};

// The reading over [from, to): the edges, perNode, daily counts and the hours the diagram draws.
export const summarize = (data, from, to, days) => {
	const edges = new Map();
	const add = (a, b) => { if (a !== b) edges.set(`${a}>${b}`, (edges.get(`${a}>${b}`) ?? 0) + 1); };
	const hourUser = new Array(24).fill(0), hourAll = new Array(24).fill(0);
	const perNode = {}, daily = {};
	const P = (n) => (perNode[n] ??= { inn: 0, visible: 0, quiet: 0, cost: 0, user: 0, third: 0, events: 0 });
	const D = (t) => (daily[ymd(t)] ??= { user: 0, third: 0, events: 0, visible: 0, quiet: 0, jobs: 0, cost: 0, foldedCost: 0, byTrigger: { max: { cost: 0, turns: 0 }, talk: { cost: 0, turns: 0 }, machine: { cost: 0, turns: 0 } }, talkFolded: 0, talkShown: 0 });
	const inn = (t) => t >= from && t < to;
	for (const m of data.msgs.filter((m) => inn(m.t))) {
		const n = node(m.c);
		add(m.src, n);
		const key = { user: "user", third: "third", event: "events" }[m.kind];
		P(n)[key]++;
		D(m.t)[key]++;
		if (m.kind === "user") hourUser[hr(m.t)]++;
		hourAll[hr(m.t)]++;
	}
	for (const x of data.calls.filter((x) => inn(x.t))) { P(node(x.c)).cost += x.cost; D(x.t).cost += x.cost; }
	const quietCost = {}, visibleCost = {};
	for (const x of data.turns.filter((x) => inn(x.t))) {
		const n = node(x.c);
		const dd = D(x.t), bt = dd.byTrigger[x.cls];
		bt.cost += x.cost; bt.turns++;
		if (x.folded) dd.foldedCost += x.cost;
		if (x.cls === "talk") dd[x.folded ? "talkFolded" : "talkShown"]++;
		if (x.folded) { P(n).quiet++; D(x.t).quiet++; quietCost[n] = (quietCost[n] ?? 0) + x.cost; }
		else { P(n).visible++; D(x.t).visible++; if (x.c === 1) add(n, "User"); visibleCost[n] = (visibleCost[n] ?? 0) + x.cost; }
	}
	let jobCost = 0, jobs = 0;
	const outcomes = {};
	for (const j of data.jobs.filter((j) => inn(j.t))) {
		add(j.from, "jobs"); jobs++; D(j.t).jobs++; jobCost += j.cost;
		outcomes[j.outcome] = (outcomes[j.outcome] ?? 0) + 1;
	}
	return { days, edges: Object.fromEntries([...edges].sort((a, b) => b[1] - a[1])), perNode, daily, hourUser, hourAll, jobs, jobCost, quietCost, visibleCost, outcomes };
};

// ---- Triggers ----
const ORGAN_THREADS = [MAIN, ...ORGAN_SET];
const usd = (n) => `$${n >= 100 ? Math.round(n) : n.toFixed(2)}`;
const nameOf = (c) => ORG[c] ?? `thread ${c}`;
const top = (map) => [...map].sort((a, b) => b[1] - a[1])[0];
const sumBy = (xs, key, val) => { const m = new Map(); for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + val(x)); return m; };

export const triggers = (data, now, png) => {
	const today = dayStart(now), yday = today - DAY, w0 = today - 7 * DAY;
	const win = (xs, a, b) => xs.filter((x) => x.t >= a && x.t < b);
	const notes = [];
	const tail = ` The diagram is ${png}.`;
	// 1. Yesterday's cost against the median of the 14 days before it.
	{
		const th = (a, b) => win(data.calls, a, b).reduce((s, x) => s + x.cost, 0);
		const jb = (a, b) => win(data.jobs, a, b).reduce((s, x) => s + x.cost, 0);
		const per = (a, b) => th(a, b) + jb(a, b);
		const prior = Array.from({ length: 14 }, (_, i) => per(yday - (i + 1) * DAY, yday - i * DAY));
		const med = median(prior), y = per(yday, today);
		if (med > 0 && y >= 2 * med) {
			const [tc, tv] = top(sumBy(win(data.calls, yday, today), (x) => x.c, (x) => x.cost));
			const jobs = win(data.jobs, yday, today).sort((a, b) => b.cost - a.cost)[0];
			notes.push(`Flow trigger: yesterday (${ymd(yday)}) cost ${usd(y)} (${usd(th(yday, today))} threads, ${usd(jb(yday, today))} jobs), ${(y / med).toFixed(1)}× the 14-day median of ${usd(med)}. Top thread: ${nameOf(tc)} at ${usd(tv)}. Top job: ${jobs ? `${jobs.brief} at ${usd(jobs.cost)}` : "none set"}.` + tail);
		}
	}
	// 2. Retired: folded turn cost over 35% of thread spend (it overlapped trigger 6 and fired daily on old data).
	// Its number stays in the record: daily.foldedCost against daily.byTrigger.
	// 3. Organ threads under 1 message a day (user, third and event messages), last 7 days.
	{
		const ms = win(data.msgs, w0, today);
		const low = ORGAN_THREADS.map((c) => [c, ms.filter((m) => m.c === c).length / 7]).filter(([, r]) => r < 1);
		if (low.length) notes.push(`Flow trigger: organ threads under 1 message a day over the last 7 days: ${low.map(([c, r]) => `${nameOf(c)} ${r.toFixed(1)}/day`).join(", ")}.` + tail);
	}
	// 4. Jobs FAILED, stopped, removed or lease-expired without landing, over 25% of jobs (replaced ones left out of both counts).
	{
		const js = win(data.jobs, w0, today).filter((j) => j.outcome !== "replaced");
		const bad = js.filter((j) => ["FAILED", "stopped", "removed", "lease"].includes(j.outcome) && !j.landed); // a job removed after its work landed did not fail
		if (js.length && bad.length / js.length > 0.25) {
			const [b, n] = top(sumBy(bad, (j) => j.brief, () => 1));
			notes.push(`Flow trigger: ${bad.length} of ${js.length} jobs set in the last 7 days ended FAILED, stopped, removed or lease-expired without landing (${Math.round((100 * bad.length) / js.length)}%, trigger 25%; replaced jobs not counted). Top brief by repeats: ${b}, ${n}.` + tail);
		}
	}
	// 5. Folded turns per user message, this week against the week before.
	{
		const rate = (a, b) => {
			const u = win(data.msgs, a, b).filter((m) => m.kind === "user").length;
			return u ? win(data.turns, a, b).filter((x) => x.folded).length / u : undefined;
		};
		const now7 = rate(w0, today), prev7 = rate(w0 - 7 * DAY, w0);
		if (now7 !== undefined && prev7 && now7 / prev7 > 1.5) notes.push(`Flow trigger: folded turns per user message rose from ${prev7.toFixed(1)} to ${now7.toFixed(1)} week over week (+${Math.round((100 * (now7 / prev7 - 1)))}%, trigger 50%).` + tail);
	}
	// 6. Talk-triggered cost over $60 a day, or over 1.5× the 7 days before, last 7 days (share of spend is the baseline, not a trigger).
	{
		const ts = win(data.turns, w0, today), all = ts.reduce((s, x) => s + x.cost, 0);
		const tk = ts.filter((x) => x.cls === "talk"), tc = tk.reduce((s, x) => s + x.cost, 0);
		const pc = win(data.turns, w0 - 7 * DAY, w0).filter((x) => x.cls === "talk").reduce((s, x) => s + x.cost, 0);
		if (all > 0 && tk.length && (tc / 7 > 60 || (pc > 0 && tc > 1.5 * pc))) {
			const [pair, pv] = top(sumBy(tk, (x) => `${x.src}→${nameOf(x.c)}`, (x) => x.cost));
			const fo = tk.filter((x) => x.folded).length;
			notes.push(`Flow trigger: talk-triggered turns cost ${usd(tc)} of ${usd(all)} thread spend over the last 7 days (${Math.round((100 * tc) / all)}%, ${usd(tc / 7)} a day; trigger over $60 a day, or over 1.5× the ${usd(pc)} (${usd(pc / 7)} a day) of the 7 days before). ${tk.length} turns, ${fo} folded. Top pair: ${pair}, ${usd(pv)}.` + tail);
		}
	}
	// 7. Daily-round wakes (watched, not capped): a thread whose wakes over the last 7 days cost over $2 and all ended
	// folded ("·"), i.e. it keeps paying to find nothing to do. The note also gives all wakes' cost.
	{
		const ws = win(data.turns, w0, today).filter((x) => x.wake);
		const per = {};
		for (const x of ws) { const p = (per[x.c] ??= { n: 0, cost: 0, shown: 0 }); p.n++; p.cost += x.cost; if (!x.folded) p.shown++; }
		const idle = Object.entries(per).filter(([, p]) => p.n >= 3 && p.shown === 0 && p.cost > 2).sort((a, b) => b[1].cost - a[1].cost);
		if (idle.length) notes.push(`Flow trigger: daily wakes that cost money and found nothing over the last 7 days (every one ended "·"): ${idle.map(([c, p]) => `${nameOf(+c)} ${usd(p.cost)} in ${p.n}`).join(", ")}. All wakes: ${usd(ws.reduce((a, x) => a + x.cost, 0))} in ${ws.length} turns.` + tail);
	}
	return notes;
};

// ---- The diagram ----
export const drawSvg = async (F) => {
	const require = createRequire(import.meta.url);
	// web/node_modules of this checkout (a fresh worktree has none: the main checkout's then).
	const elk = [join(here, "../web/node_modules"), `${process.env.HOME}/Code/log/web/node_modules`].map((d) => `${d}/elkjs/lib/elk.bundled.js`).find(existsSync);
	const ELK = require(elk);
	const MIN = 2; // per day
	const E = Object.entries(F.edges).map(([k, n]) => { const [a, b] = k.split(">"); return { a, b, d: n / F.days }; });
	const keep = E.filter((e) => e.d >= MIN && e.a !== "unknown");
	const NAMES = ["User", "main", "Todos", "Workers", "work threads", "UI", "Log", "Usage", "Log room", "Artifacts", "Ref", "Memory", "jobs", "clocks"];
	const cost = (n) => (F.perNode[n] ? `$${Math.round(F.perNode[n].cost / F.days)}/day` : n === "jobs" ? `$${Math.round(F.jobCost / F.days)}/day` : "");
	const inflow = (n) => E.filter((e) => e.b === n).reduce((s, e) => s + e.d, 0);
	const fs = 20, cw = 11;
	const PART = { User: 0, main: 1, "work threads": 1, Todos: 2, clocks: 2, Workers: 3, jobs: 4, UI: 4, Log: 4, Usage: 5, "Log room": 5, Artifacts: 6, Ref: 6, Memory: 6 };
	const shows = (n) => (n !== "main" && F.perNode[n] ? Math.round(F.perNode[n].visible / F.days) : 0);
	const label = (n) => [n, [cost(n), shows(n) >= 2 ? `shows ${shows(n)}` : ""].filter(Boolean).join(" · ")].filter(Boolean);
	const graph = {
		id: "root",
		layoutOptions: { "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.layered.spacing.nodeNodeBetweenLayers": "60", "elk.spacing.nodeNode": "14", "elk.spacing.edgeEdge": "6", "elk.spacing.edgeNode": "8", "elk.edgeRouting": "SPLINES", "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX", "elk.spacing.edgeLabel": "2", "elk.edgeLabels.inline": "true", "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES", "elk.partitioning.activate": "true", "elk.separateConnectedComponents": "false" },
		children: NAMES.map((n) => { const L = label(n); return { id: n, width: Math.max(L[0].length * cw, (L[1] ?? "").length * cw * 0.75) + 6, height: L.length * (fs + 2) + 4, L, layoutOptions: { "elk.partitioning.partition": String(PART[n]) } }; }),
		edges: keep.map((e, i) => ({ id: `e${i}`, sources: [e.a], targets: [e.b], labels: [{ text: String(Math.round(e.d)), width: String(Math.round(e.d)).length * 9.5 + 2, height: 15 }] })),
	};
	const g = await new ELK().layout(graph);
	const kind = (e) => ((e.a === "User" || e.a === "main" || e.b === "jobs") && e.b !== "User" ? "out" : e.b === "User" || e.b === "main" ? "back" : "across");
	const COL = { out: "#111", back: "#b4462f", across: "#999" };
	let svg = "";
	g.edges.forEach((ge, i) => {
		const e = keep[i];
		const w = Math.max(0.6, Math.sqrt(e.d) * 0.9);
		for (const s of ge.sections ?? []) {
			const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
			let d = `M${pts[0].x},${pts[0].y}`;
			if (pts.length === 2) d += ` L${pts[1].x},${pts[1].y}`;
			else for (let k = 1; k < pts.length - 1; k += 2) { const p = pts[k], q = pts[k + 1] ?? pts[k]; d += ` Q${p.x},${p.y} ${q.x},${q.y}`; }
			if (pts.length > 2 && pts.length % 2 === 0) d += ` L${pts.at(-1).x},${pts.at(-1).y}`;
			svg += `<path d="${d}" fill="none" stroke="${COL[kind(e)]}" stroke-width="${w.toFixed(2)}" stroke-opacity="0.75" marker-end="url(#a-${kind(e)})"/>`;
		}
		for (const l of ge.labels ?? []) svg += `<text x="${l.x + l.width / 2}" y="${l.y + 13}" font-size="15" text-anchor="middle" fill="${COL[kind(e)]}" paint-order="stroke" stroke="#fff" stroke-width="3">${l.text}</text>`;
	});
	for (const n of g.children) {
		n.L.forEach((s, k) => (svg += `<text x="${n.x + n.width / 2}" y="${n.y + fs + k * (fs + 2)}" font-size="${k ? 15 : fs}" font-weight="${k ? 400 : 600}" fill="${k ? "#666" : "#111"}" text-anchor="middle">${s}</text>`));
		if (inflow(n.id) < MIN && n.id !== "User" && n.id !== "clocks") svg += `<text x="${n.x + n.width / 2}" y="${n.y + n.height + 10}" font-size="15" fill="#b4462f" text-anchor="middle">${inflow(n.id).toFixed(1)} in/day</text>`;
	}
	const marker = (k) => `<marker id="a-${k}" viewBox="0 0 6 6" refX="5" refY="3" markerWidth="4" markerHeight="4" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="${COL[k]}"/></marker>`;
	const CAP = [`Log's daily flow, last ${F.days} days to ${F.to}: messages per day`, "black: out from the user or main, or a job set", "red: back to main or the user · grey: organ to organ", "shows N: replies a day the user can read there", "$: model cost a day · under 2/day not drawn"];
	const W = Math.ceil(g.width + 20), Hh = Math.ceil(g.height + 20 + CAP.length * 20 + 10);
	CAP.forEach((c, k) => (svg += `<text x="0" y="${g.height + 26 + k * 20}" font-size="${k ? 15 : 16}" font-weight="${k ? 400 : 600}" fill="${k ? "#555" : "#111"}">${c}</text>`));
	return { W, H: Hh, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 ${W} ${Hh}" width="${W}" height="${Hh}" font-family="-apple-system, Helvetica, sans-serif"><defs>${["out", "back", "across"].map(marker).join("")}</defs><rect x="-10" y="-10" width="${W}" height="${Hh}" fill="#fff"/>${svg}</svg>` };
};

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const drawPng = (s, file) => {
	const dir = mkdtempSync(join(tmpdir(), "flow-"));
	if (!dir.startsWith(tmpdir())) throw new Error("no temp dir");
	try {
		writeFileSync(join(dir, "flow.svg"), s.svg);
		execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--user-data-dir=${join(dir, "profile")}`, "--force-device-scale-factor=2", `--window-size=${s.W},${s.H}`, `--screenshot=${file}`, `file://${join(dir, "flow.svg")}`], { stdio: "ignore", timeout: 60_000 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (!existsSync(file)) throw new Error("chrome wrote no PNG");
};

// ---- Command line ----
if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	const has = (k) => args.includes(k);
	const opt = (k) => { const i = args.indexOf(k); const v = args[i + 1]; return i >= 0 && v && !v.startsWith("--") ? v : undefined; };
	const home = logHome();
	const now = Date.now();
	const days = Number(opt("--days") ?? 30);
	const daily = has("--daily");
	const to = dayStart(now) + DAY;
	const span = Math.max(days, daily ? 30 : 0, has("--triggers") || daily ? 21 : 0);
	const data = read(home, to - span * DAY, to);
	const F = { ...summarize(data, to - days * DAY, to, days), to: ymd(to - DAY) };
	const pngDefault = `${home}/media/log-flow-30d.png`;
	const doDraw = has("--svg") || has("--png") || daily;
	let s;
	if (doDraw) {
		const F30 = days === 30 ? F : { ...summarize(data, to - 30 * DAY, to, 30), to: ymd(to - DAY) };
		s = await drawSvg(daily ? F30 : F);
		if (has("--svg") && !daily) writeFileSync(opt("--svg") ?? `${here}/flow.svg`, s.svg);
		if (has("--png") && !daily) { const f = opt("--png") ?? `${here}/flow.png`; drawPng(s, f); console.log(`png ${f} ${s.W * 2}x${s.H * 2}`); }
		if (daily) { mkdirSync(`${home}/media`, { recursive: true }); drawPng(s, pngDefault); }
	}
	if (daily) {
		const d30 = days === 30 ? F : { ...summarize(data, to - 30 * DAY, to, 30), to: ymd(to - DAY) };
		set("flow", ymd(now), d30, home);
		// Reactions (usage/reactions.ts): owners get their mail directly; this thread hears only how many fired.
		const notes = triggers(data, now, pngDefault);
		try {
			const { fired, afters } = react({ now, home });
			if (fired.length || afters.length) notes.push(`Reactions: ${fired.length} fired (${[...new Set(fired.map((f) => f.rule))].join(", ") || "none"}), ${afters.length} re-measured. View: reactions.`);
		} catch (e) { notes.push(`Reactions failed: ${e.message}`); }
		console.log(JSON.stringify({ notes, png: pngDefault }));
	} else if (has("--triggers")) {
		const notes = triggers(data, now, pngDefault);
		console.log(notes.length ? notes.join("\n") : "nothing tripped");
		const t0 = dayStart(now) - 7 * DAY, sp = { max: [0, 0], talk: [0, 0], machine: [0, 0] };
		for (const x of data.turns.filter((x) => x.t >= t0 && x.t < dayStart(now))) { sp[x.cls][0] += x.cost; sp[x.cls][1]++; }
		const tot = sp.max[0] + sp.talk[0] + sp.machine[0];
		console.log(`7-day split of ${usd(tot)} thread spend: ${Object.entries(sp).map(([k, [c, n]]) => `${k} ${usd(c)} (${Math.round((100 * c) / tot)}%, ${n} turns)`).join(", ")}`);
	} else if (has("--json")) console.log(JSON.stringify(F));
}
