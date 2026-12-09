// Reactions: each rule reads a Usage view over the last 7 days, and a thread past the rule's line gets the rule's
// reaction as mail from "Usage (reactions)" (its owner acts; no engine). Each firing is a log_state "reaction" record
// {rule, thread, at, value, line, reaction}; 7 days on, the same measure is taken again as `after`, so we learn which
// reactions work (view: reactions). A rule fires for a thread at most once a week.
//   node usage/reactions.ts [--dry]   print what would fire (and the afters due); --dry writes and sends nothing
// flow.ts --daily runs it once a day, after the flow triggers.
import { run as runView } from "./view.ts";
import { entries, set } from "../server/state.ts";
import { post } from "../harness/mail.ts";
import { thirdInput } from "../artifacts/docs.ts";

const DAY = 86_400_000, WEEK = 7 * DAY;
const LOG_ROOM = 16670;
// Each view runs once per window (three rules read turn-shape).
const memo = new Map();
const run = (name, o) => {
	const k = `${name} ${JSON.stringify(o.params)}`;
	if (!memo.has(k)) memo.set(k, runView(name, { params: o.params, ...(o.home && { home: o.home }) }));
	return memo.get(k);
};
const usd = (x) => `$${x.toFixed(2)}`;
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) ?? 0), 0);
const byThread = (rows) => {
	const m = new Map();
	for (const r of rows) if (r.thread != null) (m.get(r.thread) ?? m.set(r.thread, []).get(r.thread)).push(r);
	return m;
};

// Each rule: measure(window) -> Map(thread -> { value, say }) for threads past the line; value is what `after` re-measures.
const RULES = [
	{
		id: "mail-empty",
		line: "talk-woken spend over $8 in 7 days, 60% or more of it in turns that ended '·'",
		reaction: "Your mail-woken turns are mostly empty. Ask the senders to mail you (not `now`) unless the user is waiting, and read your mail in your daily round instead of waking for it.",
		measure: (w) => {
			const out = new Map();
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const talk = rs.filter((r) => r.cause === "talk"), all = sum(talk, (r) => r.cost), dot = sum(talk.filter((r) => r.dot), (r) => r.cost);
				if (all > 8 && dot / all >= 0.6) out.set(t, { value: dot, say: `${usd(dot)} of ${usd(all)} talk-woken spend went to turns that ended '·' (${Math.round((100 * dot) / all)}%)` });
			}
			return out;
		},
	},
	{
		id: "cold-reload",
		line: "over $10 in 7 days rewriting the cache after more than an hour of quiet",
		owner: LOG_ROOM,
		reaction: "Cold reloads cost these threads more than the line. The levers are thread design (yours): compact before idle, a smaller context at wake, or a warm ping; each thread can also shrink what it carries (stale keys, long tool output).",
		measure: (w) => {
			const out = new Map();
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const cold = sum(rs, (r) => r.cold);
				if (cold > 10) out.set(t, { value: cold, say: `${usd(cold)} in ${rs.filter((r) => r.cold > 0).length} cold calls` });
			}
			return out;
		},
	},
	{
		id: "max-repeat",
		line: "two or more of the user's messages in 7 days that repeat a correction ('still', 'i repeat', 'i said', ...)",
		reaction: "The user may be correcting the same thing twice. Read their messages below; if one is a rule, record it in your standing ledger (tools.standing) and follow it.",
		measure: (w) => {
			const out = new Map();
			for (const [t, rs] of byThread(run("max-corrections", w))) if (rs.length >= 2) out.set(t, { value: rs.length, say: `${rs.length} messages:\n${rs.slice(0, 4).map((r) => `- e${r.e} ${r.at}: "${r.text.replace(/\s+/g, " ").slice(0, 140)}"`).join("\n")}` });
			return out;
		},
	},
	{
		id: "max-wait",
		line: "one of the user's messages waited over 2 minutes before the thread started on it",
		since: 1796615962000, // the user's messages go in as steers
		reaction: "The user waited on you. Find what held the thread (a long tool call, a sleep or poll, a queued turn) and stop it blocking: background it, or shorten it.",
		measure: (w) => {
			const out = new Map();
			for (const [t, rs] of byThread(run("max-waits", w))) {
				const slow = rs.filter((r) => r.start_s > 120);
				if (slow.length) out.set(t, { value: Math.max(...slow.map((r) => r.start_s)), say: slow.slice(0, 3).map((r) => `- e${r.e} ${r.at}: ${r.start_s} s to start ("${(r.text ?? "").replace(/\s+/g, " ").slice(0, 80)}")`).join("\n") + "\nThe longest tool calls: /api/q/tool-waits?thread=<id>." });
			}
			return out;
		},
	},
	{
		id: "answer-cost",
		line: "over $5 of thread spend per message from the user over 7 days (3 messages or more)",
		reaction: "Each answer to the user costs more than the line. See where the spend went (turn-shape?thread=<id>): mail, machine notes, cold reloads or empty turns, and cut the biggest.",
		measure: (w) => {
			const out = new Map();
			const msgs = byThread(run("max-waits", w));
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const n = msgs.get(t)?.length ?? 0, spend = sum(rs, (r) => r.cost);
				if (n >= 3 && spend / n > 5) out.set(t, { value: spend / n, say: `${usd(spend)} over ${n} messages from the user, ${usd(spend / n)} each` });
			}
			return out;
		},
	},
	{
		id: "mail-late",
		line: "a letter delivered more than 12 h after it was sent (mail wakes a thread at 6 h since 7d5dd17)",
		since: 1796647029000, // The 6 h sweep
		owner: LOG_ROOM,
		reaction: "Mail is reaching these threads late despite the 6 h sweep; the mail design is yours.",
		measure: (w) => {
			const out = new Map();
			for (const [t, rs] of byThread(run("mail-age", w))) {
				const late = rs.filter((r) => r.age_h > 12 && r.sent_ms >= (w.since ?? 0));
				if (late.length) out.set(t, { value: Math.max(...late.map((r) => r.age_h)), say: `${late.length} letters arrived over 12 h old, the oldest ${Math.max(...late.map((r) => r.age_h))} h` });
			}
			return out;
		},
	},
];

export const react = ({ now = Date.now(), dry = false, home } = {}) => {
	const win = (since = 0) => ({ since, params: { from: Math.max(now - WEEK, since), to: now }, ...(home && { home }) });
	const past = entries("reaction", home);
	const fired = [], afters = [];
	// Afters: a firing 7+ days old with no after gets the same measure now (0 when the thread is under the line).
	for (const [k, r] of past) {
		if (r.after !== undefined || now - r.at < WEEK) continue;
		const rule = RULES.find((x) => x.id === r.rule);
		if (!rule) continue;
		const after = rule.measure(win(rule.since)).get(r.thread)?.value ?? 0;
		afters.push({ k, ...r, after });
		if (!dry) set("reaction", k, { ...r, after, afterAt: now }, home);
	}
	const send = (to, text) => {
		if (dry) return;
		const d = thirdInput(text, "Usage (reactions)", now);
		post(to, { text: d.content, by: d.entry.data.by, at: now, data: d.entry.data }, home);
	};
	const tail = "Usage re-measures this in 7 days to see whether the reaction worked (view: reactions).";
	for (const rule of RULES) {
		// A rule with an owner sends it one letter for all the threads past the line; otherwise each thread hears its own.
		const hits = [...rule.measure(win(rule.since))].filter(([thread]) => !past.some(([, r]) => r.rule === rule.id && r.thread === thread && now - r.at < WEEK));
		if (!hits.length) continue;
		for (const [thread, { value }] of hits) {
			const rec = { rule: rule.id, thread, to: rule.owner ?? thread, at: now, value, line: rule.line, reaction: rule.reaction };
			fired.push(rec);
			if (!dry) set("reaction", `${rule.id}:${thread}:${new Date(now).toISOString().slice(0, 10)}`, rec, home);
		}
		if (rule.owner) send(rule.owner, `(report) Usage reaction "${rule.id}": ${hits.length} thread${hits.length === 1 ? "" : "s"} past the line (${rule.line}):\n${hits.map(([t, h]) => `- ${t}: ${h.say}`).join("\n")}\n\n${rule.reaction}\n${tail}`);
		else for (const [thread, { say }] of hits) send(thread, `(report) Usage reaction "${rule.id}" for this thread: past the line (${rule.line}).\n${say}\n\n${rule.reaction}\n${tail}`);
	}
	return { fired, afters };
};

if (import.meta.url === `file://${process.argv[1]}`) {
	const { fired, afters } = react({ dry: process.argv.includes("--dry") });
	for (const f of fired) console.log(`fire ${f.rule} thread ${f.thread} -> ${f.to}: ${typeof f.value === "number" ? f.value.toFixed(2) : f.value}`);
	for (const a of afters) console.log(`after ${a.rule} thread ${a.thread}: ${a.value} -> ${a.after}`);
	if (!fired.length && !afters.length) console.log("nothing fired");
}
