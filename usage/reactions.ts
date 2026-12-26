// Reactions: each rule reads a Usage view over the last 7 days, and a thread past the rule's line gets the rule's
// reaction as mail from "Usage (reactions)" (its owner acts; no engine). Each firing is a log_state "reaction" record
// {rule, thread, at, value, line, reaction}; 7 days on, the same measure is taken again as `after`, so we learn which
// reactions work (view: reactions). A rule fires for a thread at most once a week.
//   node usage/reactions.ts [--dry]   print what would fire (and the afters due); --dry writes and sends nothing
// flow.ts --daily runs it once a day, after the flow triggers.
import { run as runView } from "./view.ts";
import { conf } from "../server/config.ts";
import { MAIN } from "../server/organs.ts";
import { entries, set } from "../server/state.ts";
import { post } from "../harness/mail.ts";
import { thirdInput } from "../artifacts/docs.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

export const usageOwner = (home?: string): number => {
	const id = conf("organs.usage", home);
	return Number.isInteger(id) && id > 0 ? id : MAIN;
};

type ViewWindow = { since?: number; params: { from: number; to: number }; home?: string; rows?: boolean };
type ViewRow = {
	thread?: number | null;
	cause?: string;
	cost?: number;
	dot?: boolean;
	worked?: boolean;
	cold?: number;
	e?: number;
	at?: string;
	text?: string;
	start_s?: number;
	allowed_h?: number | null;
	age_h?: number;
	sent_ms?: number;
	third_turns?: number;
	third_share_pct?: number;
	copy_turns?: number;
	copy_quiet_pct?: number;
	copy_usd?: number;
	quiet_waste_usd?: number;
	avg_first_ctx?: number;
};
type ReactionHit = { value: number; say: string };
type ReactionRule = {
	id: string;
	line: string;
	since?: number;
	owner?: "usage" | number;
	reaction: string;
	measure: (w: ViewWindow) => Map<number, ReactionHit>;
};
type ReactionRecord = {
	rule: string;
	thread: number;
	to: number;
	at: number;
	value: number;
	line: string;
	reaction: string;
	after?: number;
	afterAt?: number;
};

// Each view runs once per window + home (multiple rules share turn-shape and bottleneck-balance).
const memo = new Map<string, ViewRow[]>();
const run = (name: string, o: ViewWindow): ViewRow[] => {
	const k = `${o.home ?? ""} ${name} ${JSON.stringify(o.params)}`;
	if (!memo.has(k)) memo.set(k, runView(name, { params: o.params, ...(o.home ? { home: o.home, jobsHome: o.home } : {}) }) as ViewRow[]);
	return memo.get(k) ?? [];
};
const usd = (x: number): string => `$${x.toFixed(2)}`;
const sum = <T>(xs: T[], f: (x: T) => number | undefined): number => xs.reduce((a, x) => a + (f(x) ?? 0), 0);
const byThread = (rows: ViewRow[]): Map<number, ViewRow[]> => {
	const m = new Map<number, ViewRow[]>();
	for (const r of rows) {
		if (r.thread == null) continue;
		let list = m.get(r.thread);
		if (!list) {
			list = [];
			m.set(r.thread, list);
		}
		list.push(r);
	}
	return m;
};

// Each rule: measure(window) -> Map(thread -> { value, say }) for threads past the line; value is what `after` re-measures.
export const RULES: ReactionRule[] = [
	{
		id: "mail-empty",
		line: "talk-woken spend over $8 in 7 days, 60% or more of it in turns that ended '·' without edits, commits or tells",
		reaction: "Your mail-woken turns are mostly empty. Ask the senders to mail you (not `now`) unless the user is waiting, and read your mail in your daily round instead of waking for it.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const talk = rs.filter((r) => r.cause === "talk");
				const all = sum(talk, (r) => r.cost);
				const dot = sum(talk.filter((r) => r.dot && !r.worked), (r) => r.cost);
				if (all > 8 && dot / all >= 0.6) out.set(t, { value: dot, say: `${usd(dot)} of ${usd(all)} talk-woken spend went to empty '·' turns (${Math.round((100 * dot) / all)}%)` });
			}
			return out;
		},
	},
	{
		id: "cold-reload",
		line: "over $10 in 7 days rewriting the cache after more than an hour of quiet",
		owner: "usage",
		reaction: "Cold reloads cost these threads more than the line. Usage owns investigating and opening refactoring PRs (lean wakes, view trimming, or context pruning) rather than forwarding alerts to the coordinating room.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const cold = sum(rs, (r) => r.cold);
				if (cold > 10) out.set(t, { value: cold, say: `${usd(cold)} in ${rs.filter((r) => (r.cold ?? 0) > 0).length} cold calls` });
			}
			return out;
		},
	},
	{
		id: "max-repeat",
		line: "two or more of the user's messages in 7 days that repeat a correction ('still', 'i repeat', 'i said', ...)",
		reaction: "The user may be correcting the same thing twice. Read their messages below; if one is a rule, record it in your standing ledger (tools.standing) and follow it.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const [t, rs] of byThread(run("max-corrections", w))) {
				if (rs.length >= 2) {
					out.set(t, {
						value: rs.length,
						say: `${rs.length} messages:\n${rs.slice(0, 4).map((r) => `- e${r.e} ${r.at}: "${(r.text ?? "").replace(/\s+/g, " ").slice(0, 140)}"`).join("\n")}`,
					});
				}
			}
			return out;
		},
	},
	{
		id: "max-wait",
		line: "one of the user's messages waited over 2 minutes before the thread started on it",
		since: 1796615962000, // the user's messages go in as steers
		reaction: "The user waited on you. Find what held the thread (a long tool call, a sleep or poll, a queued turn) and stop it blocking: background it, or shorten it.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const [t, rs] of byThread(run("max-waits", w))) {
				const slow = rs.filter((r) => (r.start_s ?? 0) > 120);
				if (slow.length) {
					out.set(t, {
						value: Math.max(...slow.map((r) => r.start_s ?? 0)),
						say:
							slow.slice(0, 3).map((r) => `- e${r.e} ${r.at}: ${r.start_s} s to start ("${(r.text ?? "").replace(/\s+/g, " ").slice(0, 80)}")`).join("\n") +
							"\nThe longest tool calls: /api/q/tool-waits?thread=<id>.",
					});
				}
			}
			return out;
		},
	},
	{
		id: "answer-cost",
		line: "over $5 of thread spend per message from the user over 7 days (3 messages or more)",
		reaction: "Each answer to the user costs more than the line. See where the spend went (turn-shape?thread=<id>): mail, machine notes, cold reloads or empty turns, and cut the biggest.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			const msgs = byThread(run("max-waits", w));
			for (const [t, rs] of byThread(run("turn-shape", { ...w, rows: false }))) {
				const n = msgs.get(t)?.length ?? 0;
				const spend = sum(rs, (r) => r.cost);
				if (n >= 3 && spend / n > 5) out.set(t, { value: spend / n, say: `${usd(spend)} over ${n} messages from the user, ${usd(spend / n)} each` });
			}
			return out;
		},
	},
	{
		id: "mail-late",
		line: "an ask delivered later than the sweep allows: 6 h plus the 10-min sweep (harness/mail.ts)",
		since: 1796647029000, // The 6 h sweep
		owner: "usage",
		reaction: "Asks reached these threads past the 6 h sweep allowance. Usage owns diagnosing muted-room/sweep bottlenecks and landing a fix or routing directly to Core.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const [t, rs] of byThread(run("mail-age", w))) {
				const late = rs.filter((r) => r.allowed_h != null && (r.age_h ?? 0) > r.allowed_h && (r.sent_ms ?? 0) >= (w.since ?? 0));
				if (late.length) {
					const over = Math.max(...late.map((r) => (r.age_h ?? 0) - (r.allowed_h ?? 0)));
					out.set(t, { value: over, say: `${late.length} asks arrived past the 6 h sweep, the worst ${over.toFixed(2)} h over` });
				}
			}
			return out;
		},
	},
	{
		id: "hub-concentration",
		line: "a non-main thread absorbed 35% or more of fleet third-person wakes (at least 10 wakes) over 7 days",
		owner: "usage",
		reaction: "One hub is absorbing too much cross-thread traffic. Inspect traffic-turns?thread=<id>, downgrade informational CCs to queued or lean wakes, and rebalance routing via a direct PR to the owning organ.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const r of run("bottleneck-balance", { ...w, rows: false })) {
				if (r.thread == null || r.thread === MAIN) continue;
				const turns = r.third_turns ?? 0;
				const share = r.third_share_pct ?? 0;
				if (turns >= 10 && share >= 35) {
					const ctxK = Math.round((r.avg_first_ctx ?? 0) / 1000);
					out.set(r.thread, {
						value: share,
						say: `${turns} third-person wakes (${share}% of fleet), ${usd(r.quiet_waste_usd ?? 0)} quiet waste, ${ctxK}k avg ctx`,
					});
				}
			}
			return out;
		},
	},
	{
		id: "copy-waste",
		line: "5 or more Copy: feedback-copy wakes in 7 days with 70% or more ending quietly ('·')",
		owner: "usage",
		reaction: "Copy: feedback-copy wakes are mostly quiet no-ops. Keep Copy: wakes lean in harness/view.ts or switch threads.feedbackIndex to passive so screen feedback indexes without waking the room.",
		measure: (w) => {
			const out = new Map<number, ReactionHit>();
			for (const r of run("bottleneck-balance", { ...w, rows: false })) {
				if (r.thread == null) continue;
				const copies = r.copy_turns ?? 0;
				const qPct = r.copy_quiet_pct ?? 0;
				if (copies >= 5 && qPct >= 70) {
					out.set(r.thread, {
						value: copies,
						say: `${copies} Copy: wakes (${qPct}% quiet '·', ${usd(r.copy_usd ?? 0)})`,
					});
				}
			}
			return out;
		},
	},
];

export const react = ({ now = Date.now(), dry = false, home }: { now?: number; dry?: boolean; home?: string } = {}) => {
	const win = (since = 0): ViewWindow => ({ since, params: { from: Math.max(now - WEEK, since), to: now }, ...(home ? { home } : {}) });
	const ownerOf = (rule: ReactionRule): number | undefined => (rule.owner === "usage" ? usageOwner(home) : rule.owner);
	const past = entries("reaction", home) as Array<[string, ReactionRecord]>;
	const fired: ReactionRecord[] = [];
	const afters: Array<ReactionRecord & { k: string; after: number }> = [];
	// Afters: a firing 7+ days old with no after gets the same measure now (0 when the thread is under the line).
	for (const [k, r] of past) {
		if (r.after !== undefined || now - r.at < WEEK) continue;
		const rule = RULES.find((x) => x.id === r.rule);
		if (!rule) continue;
		const after = rule.measure(win(rule.since)).get(r.thread)?.value ?? 0;
		afters.push({ k, ...r, after });
		if (!dry) set("reaction", k, { ...r, after, afterAt: now }, home);
	}
	const send = (to: number, text: string): void => {
		if (dry) return;
		const d = thirdInput(text, "Usage (reactions)", now);
		post(to, { text: d.content, by: d.entry.data.by, at: now, data: d.entry.data }, home);
	};
	const tail = "Usage re-measures this in 7 days to see whether the reaction worked (view: reactions).";
	for (const rule of RULES) {
		// A rule with an owner sends it one letter for all the threads past the line; otherwise each thread hears its own.
		const hits = [...rule.measure(win(rule.since))].filter(([thread]) => !past.some(([, r]) => r.rule === rule.id && r.thread === thread && now - r.at < WEEK));
		if (!hits.length) continue;
		const owner = ownerOf(rule);
		for (const [thread, { value }] of hits) {
			const rec: ReactionRecord = { rule: rule.id, thread, to: owner ?? thread, at: now, value, line: rule.line, reaction: rule.reaction };
			fired.push(rec);
			if (!dry) set("reaction", `${rule.id}:${thread}:${new Date(now).toISOString().slice(0, 10)}`, rec, home);
		}
		if (owner !== undefined) {
			send(
				owner,
				`(report) Usage reaction "${rule.id}": ${hits.length} thread${hits.length === 1 ? "" : "s"} past the line (${rule.line}):\n${hits.map(([t, h]) => `- ${t}: ${h.say}`).join("\n")}\n\n${rule.reaction}\n${tail}`,
			);
		} else {
			for (const [thread, { say }] of hits) {
				send(thread, `(report) Usage reaction "${rule.id}" for this thread: past the line (${rule.line}).\n${say}\n\n${rule.reaction}\n${tail}`);
			}
		}
	}
	return { fired, afters };
};

if (import.meta.url === `file://${process.argv[1]}`) {
	const { fired, afters } = react({ dry: process.argv.includes("--dry") });
	for (const f of fired) console.log(`fire ${f.rule} thread ${f.thread} -> ${f.to}: ${typeof f.value === "number" ? f.value.toFixed(2) : f.value}`);
	for (const a of afters) console.log(`after ${a.rule} thread ${a.thread}: ${a.value} -> ${a.after}`);
	if (!fired.length && !afters.length) console.log("nothing fired");
}
