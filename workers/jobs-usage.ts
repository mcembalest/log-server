// A job's tokens and cost, and its result, from the Claude Code session it ran in (see the head of jobs-store.mjs).
import { readFileSync } from "node:fs";
import { price, readSession, sessionsSince } from "../usage/claudecode.ts";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export { PRICES, price } from "../usage/claudecode.ts";

// The words of a job's message that identify it among a session's prompts: its brief's file name, else its first 40
// characters (after a "/clear |").
const marker = (job) => {
	if (job.brief) return basename(job.brief);
	const msg = job.formula.replace(/^>\s*/, "").replace(/^\/clear\s*\|\s*/, "");
	return msg.slice(0, 40);
};

// The usage of one job, joined from Claude Code's sessions. Only agent jobs that have started.
export const joinUsage = (job, { root = join(homedir(), ".claude", "projects"), now = Date.now(), slack = 5_000 } = {}) => {
	if (job.kind !== "agent" || !job.start) return undefined;
	const from = job.start - slack;
	const to = (job.end ?? now) + slack;
	const mark = marker(job);
	const cands = [];
	for (const f of sessionsSince(root, from)) {
		const s = readSession(f.path);
		if (!s || s.last < from || s.first > to) continue;
		const byBlock = !!job.block && s.blocks.has(job.block);
		const byMessage = s.prompts.some((p) => p.at >= from - 60_000 && p.at <= to && p.text.includes(mark));
		const byFolder = !!job.cwd && s.cwd === job.cwd;
		if (!byBlock && !byMessage && !byFolder) continue;
		cands.push({ f, s, byBlock, byMessage, byFolder });
	}
	// The strongest evidence present decides which sessions count; time and folder alone only when nothing else matched,
	// and then only if exactly one session fits (several would be a guess).
	const score = (c) => (c.byBlock ? 2 : 0) + (c.byMessage ? 1 : 0);
	const best = Math.max(0, ...cands.map(score));
	let chosen = cands.filter((c) => score(c) === best);
	if (best === 0 && chosen.length !== 1) chosen = [];
	if (!chosen.length) return { confidence: "none", why: "no Claude Code session matched the cel, the message or the folder", at: now };
	const confidence = best === 3 ? "high" : best >= 1 ? "medium" : "low";
	const why =
		best === 3
			? "the cel's block and the job's message in the session"
			: best === 2
				? "the cel's block (the message not among its prompts)"
				: best === 1
					? "the job's message in the session (not the cel's block)"
					: "time and folder only";
	const u = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, tokens: 0, cost: 0, unpriced: 0, models: {}, sessions: [] };
	const seen = new Set();
	for (const c of chosen) {
		u.sessions.push(basename(c.f.path, ".jsonl"));
		for (const path of [c.f.path, ...c.f.sub]) {
			const s = path === c.f.path ? c.s : readSession(path);
			for (const [id, call] of s?.calls ?? []) {
				if (seen.has(id) || call.at < job.start - slack || call.at > to) continue;
				seen.add(id);
				const x = call.u;
				const one = {
					input: x.input_tokens ?? 0,
					output: x.output_tokens ?? 0,
					cacheRead: x.cache_read_input_tokens ?? 0,
					cacheWrite: x.cache_creation_input_tokens ?? 0,
					cacheWrite1h: x.cache_creation?.ephemeral_1h_input_tokens ?? 0,
				};
				for (const k of Object.keys(one)) u[k] += one[k];
				u.tokens += one.input + one.output + one.cacheRead + one.cacheWrite;
				u.calls++;
				u.models[call.model] = (u.models[call.model] ?? 0) + 1;
				const p = price(call.model, one);
				if (p === undefined) u.unpriced++;
				else u.cost += p;
			}
		}
	}
	u.cost = Math.round(u.cost * 10_000) / 10_000;
	return { ...u, confidence, why, at: now };
};
// The model a job mostly used, from its usage.
export const modelOf = (usage) => Object.entries(usage?.models ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0];
// A job's model as lists show it: "haiku", or "opus (asked haiku)" when it ran on another than --model asked for.
export const modelShown = (j) => (j.model ? (j.modelWanted && j.modelWanted !== j.model ? `${j.model} (asked ${j.modelWanted})` : j.model) : "");

// ---- A job's result from its Claude Code transcript ----
// Claude Code's last redraw can break (a frozen spinner, the final message never drawn, its DONE:
// line wrapped or missing), so the screen can lose a result its transcript has. events.mjs reads an agent job's result
// here first and falls back to the screen only when this finds no transcript.
//
// The session is the one whose transcript holds the cel's block id (REX_BLOCK, from Rex's SessionStart hook) and, among
// its typed prompts, the job's message, sent no earlier than the job was set (resultFrom). Both are required: a
// result taken from the wrong session would be worse than the screen. Of several, the newest such prompt wins (a /clear
// starts a new session file; a message sent again in the same session is the later one). Only what follows that
// prompt is the job's: a mark quoted earlier, or an earlier job's in the same session, never counts. The result is the
// last assistant text after it (at or before `until`, for a re-read of an old record), and the mark is that text's last
// line if it starts with DONE:, FAILED: or VERIFIED:. The job's text ends at the next job's message (`others`: the
// formulas of the block's other jobs); other prompts typed into the cel (an answer from log, a background task's news)
// don't end it: the job's run goes on across them.
//   transcriptResult(job, { root, until, others }) -> undefined (no transcript) |
//     { session, path (its .jsonl), text, mark, ended (a turn_duration entry follows the last text: Claude Code finished writing the turn),
//       textAt, endedAt (the times of that text and that turn end) }
// Claude Code records a long typed message wrapped in <pasted_content id="N"> tags (unread, the
// formula would never match and its result go unheard); the words inside are the message.
const collapse = (s) =>
	String(s ?? "")
		.replace(/<\/?pasted_content(?:\s[^>]*)?>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
const messageWords = (formula) =>
	collapse(
		String(formula ?? "")
			.replace(/^>\s*/, "")
			.replace(/^\/clear\s*\|\s*/, ""),
	).slice(0, 60);
const textOf = (content) =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.filter((b) => b?.type === "text" && typeof b.text === "string")
					.map((b) => b.text)
					.join("\n")
			: "";
const MARK_LINE = /^(?:DONE|VERIFIED|FAILED):/;
// A verdict opening the final text instead, bold or not, "**FAILED.** PLAN.md . has 9 factual errors." (
// the PLAN-check: its verdict led its reply, which ended on a remark): read as "FAILED: PLAN.md ... errors.".
const LEAD_MARK = /^\**(DONE|VERIFIED|FAILED)\**[.:]\**\s*(.*)$/;
export const markOf = (text) => {
	const lines = String(text ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const last = lines.at(-1);
	if (last && MARK_LINE.test(last) && !/^VERIFIED: or FAILED:/.test(last)) return last.slice(0, 400);
	const lead = lines[0]?.match(LEAD_MARK);
	if (lead && !/^or FAILED/.test(lead[2])) return `${lead[1]}: ${lead[2]}`.trim().slice(0, 400);
	// Else a mark line of its own amid the text, the last one (vet-memos 12-08: a lead sentence, DONE:, then its checks).
	return lines.findLast((l) => MARK_LINE.test(l) && !/^(?:VERIFIED|DONE): or FAILED:/.test(l))?.slice(0, 400);
};
// One session file, read whole: what follows the last typed prompt starting with `words` sent in [from, until].
const turnAfter = (path, words, from, until, others) => {
	let lines;
	try {
		lines = readFileSync(path, "utf8").split("\n");
	} catch {
		return undefined;
	}
	let found = false;
	let text;
	let textAt;
	let ended = false;
	let endedAt;
	for (const line of lines) {
		const user = line.includes('"type":"user"');
		const assistant = line.includes('"type":"assistant"');
		const turnEnd = line.includes('"turn_duration"');
		if (!user && !assistant && !turnEnd) continue;
		let j;
		try {
			j = JSON.parse(line);
		} catch {
			continue;
		}
		const at = Date.parse(j.timestamp);
		if (at > until) break;
		if (j.type === "user" && !j.isMeta && typeof j.message?.content === "string" && at >= from && collapse(j.message.content).startsWith(words)) {
			found = true;
			text = undefined;
			textAt = undefined;
			ended = false;
			endedAt = undefined;
			continue;
		}
		if (!found) continue;
		if (j.type === "user" && !j.isMeta && typeof j.message?.content === "string" && others.some((w) => collapse(j.message.content).startsWith(w))) break;
		if (j.type === "assistant") {
			const t = textOf(j.message?.content);
			if (t.trim()) {
				text = t;
				textAt = at;
				ended = false;
				endedAt = undefined;
			}
		} else if (j.type === "system" && j.subtype === "turn_duration" && text !== undefined) {
			ended = true;
			endedAt = at;
		}
	}
	return found ? { text, mark: markOf(text), ended, textAt, endedAt } : undefined;
};
// The oldest moment a job's result can come from: its set
// time. `rexcel set` writes the record before the formula, and the engine delivers the message only after reading the
// formula (its "cwds" record's at, in whole seconds, is never before set), so nothing of the job's own is older than set. A
// job the watcher opened itself (setBy "macros": a formula typed in the macro bar or by hand) has the time the watcher
// noticed it, a poll or more after the engine may have delivered it: a minute's slack before that. A job with no set
// time (adopted at the watcher's first read) keeps the old minute before its start.
export const SET_SLACK = 60_000;
export const resultFrom = (job) => {
	if (job.set) return job.setBy === "macros" ? job.set - SET_SLACK : job.set;
	return job.start ? job.start - SET_SLACK : undefined;
};
export const transcriptResult = (job, { root = join(homedir(), ".claude", "projects"), until = Infinity, others = [] } = {}) => {
	const from = resultFrom(job);
	if (job.kind !== "agent" || !job.block || !from) return undefined;
	const words = messageWords(job.formula);
	if (!words) return undefined;
	let best;
	for (const f of sessionsSince(root, from)) {
		const s = readSession(f.path);
		if (!s?.blocks.has(job.block)) continue;
		const p = s.prompts.findLast((q) => q.at >= from && q.at <= until && collapse(q.text).startsWith(words));
		if (p && (!best || p.at > best.at)) best = { path: f.path, at: p.at };
	}
	if (!best) return undefined;
	const theirs = others.map(messageWords).filter((w) => w && w !== words);
	const turn = turnAfter(best.path, words, best.at, until, theirs);
	return turn && { session: basename(best.path, ".jsonl"), path: best.path, ...turn };
};

// ---- What a list shows ----
// engine.lua's "waits" records (log_state; address -> { formula, on, since }) is the truth about waiting; a record's
// outcome follows it within a couple of seconds (events.mjs), or not at all for a record events.mjs never matched.
