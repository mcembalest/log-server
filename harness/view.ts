// What a thread's model reads on each call is a view of its record, not the record as it grew (docs/threads.md).
// pi-durable's beforeRequest hook replaces one request's messages and leaves the transcript as it is, so the record
// stays verbatim (log.sqlite) and only the view changes:
// - the newest material is sent whole: everything after a boundary at a user message, chosen so that at least KEEP
//   tokens follow it and moved only when the record grows past a multiple of STEP tokens (prefix stability, after
//   "Git, Nix, Bazel for prompts": the stubbed prefix changes once per STEP, not at every new message, steer or letter);
// - before it, the user's and other threads' messages and the thread's own replies stay verbatim; thinking is dropped;
//   a tool call keeps its name and short arguments (long strings are clipped); a tool result over STUB_MIN tokens
//   becomes a one-line stub naming the call and the entry that holds it, which tools.history({ id, full: true }) returns.
// Each request rebuilds it the same way from the same messages (stubs depend only on the record, never on the clock or
// on what is in memory), so the cached prefix survives turns, steers, letters and server restarts.
// On for the threads in VIEW_THREADS (the pilot), or every thread with LOG_VIEW=all.
import { GenerationTask, hook } from "@earendil-works/pi-durable";

export const VIEW_THREADS = new Set([16670, 25243]);
// Routine wakes without the transcript (MindRoom's history_limit 0 for scheduled runs; docs/threads.md): a turn started
// by a daily round or a job/event note reads the system prompt (rules, todos, standing asks, keys) and this turn only.
// 61% of such turns ended in "·" (Usage wake-cost-by-cause, 1-8 Dec), each having reloaded ~115-174k tokens. A lean
// turn that finds real work reads what it needs with tools.history. Pilot: LEAN_THREADS; LOG_LEAN=all|off.
export const LEAN_THREADS = new Set([16670, 25243, 16685, 17437, 16694]);
export const leanOn = (cid) => process.env.LOG_LEAN === "all" || (process.env.LOG_LEAN !== "off" && LEAN_THREADS.has(Number(cid)));
const ROUTINE = /^\[(event|job) · /;
const textOf = (c) => (typeof c === "string" ? c : (c ?? []).map((p) => (p.type === "text" ? p.text : "")).join(""));
const NOTE = "(Routine wake: your transcript is out of view to save cost; your rules, todos, standing asks and keys are above, and tools.history reads anything earlier. If this needs real work, read what you need first.)\n\n";
// The run's messages from its routine trigger on, or undefined when the run was not started by one (or the user or mail
// has since joined it: then the newest user message is theirs, and the full view applies).
export const leanView = (messages) => {
	let start = -1;
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { start = i; break; }
	if (start < 0 || !ROUTINE.test(textOf(messages[start].content).trimStart())) return undefined;
	// A note steered into a run already under way follows a tool result; only a note that starts the run goes lean, so a
	// working turn never loses its transcript mid-way.
	if (messages[start - 1]?.role === "toolResult") return undefined;
	const m = messages[start];
	const content = typeof m.content === "string" ? NOTE + m.content : [{ type: "text", text: NOTE }, ...(m.content ?? [])];
	return [...messages.filter((x, i) => i < start && x.role === "system"), { ...m, content }, ...messages.slice(start + 1)];
};
export const viewOn = (cid) => process.env.LOG_VIEW === "all" || (process.env.LOG_VIEW !== "off" && VIEW_THREADS.has(Number(cid)));

const tok = (s) => Math.round(String(s ?? "").length / 4);
export const STUB_MIN = 200; // tokens: a result this small stays verbatim
const ARG_MAX = 600; // characters: a longer string argument of an earlier call is clipped
export const KEEP = 40_000; // tokens: at least this much of the newest record stays whole
export const STEP = 40_000; // tokens: the boundary moves only when the record grows past a multiple of this

const sizeOf = (m) => tok(m.role === "toolResult" ? resultText(m.content) : typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
// The first message sent whole: the last user message at or before the quantized point KEEP tokens from the end.
export const boundary = (messages) => {
	const pos = [];
	let total = 0;
	for (const m of messages) pos.push(total), (total += sizeOf(m));
	const q = Math.floor((total - KEEP) / STEP) * STEP;
	if (q <= 0) return -1;
	let start = -1;
	for (let i = 0; i < messages.length && pos[i] <= q; i++) if (messages[i].role === "user") start = i;
	return start;
};

const resultText = (content) =>
	typeof content === "string" ? content : (content ?? []).map((c) => (c.type === "text" ? c.text : c.type === "image" ? "x".repeat(6000) : "")).join("\n");
const what = (a = {}) =>
	String(a.command ?? a.path ?? a.code ?? a.query ?? a.text ?? JSON.stringify(a))
		.split("\n")
		.find((l) => l.trim() && !/^\s*\/\//.test(l))
		?.slice(0, 120) ?? "";
const clipArgs = (v) =>
	typeof v === "string" ? (v.length > ARG_MAX ? `${v.slice(0, ARG_MAX / 2)}…[clipped from ${v.length} chars]` : v)
	: Array.isArray(v) ? v.map(clipArgs)
	: v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipArgs(x)]))
	: v;

// messages: pi-ai messages as pi-durable built them; entryOf(toolCallId) -> the result's entry id, if known.
export const buildView = (messages, entryOf = () => undefined) => {
	const start = boundary(messages);
	if (start <= 0) return messages;
	const calls = new Map(); // toolCallId -> "name: what"
	const out = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (i >= start || m.role === "system" || m.role === "user") { out.push(m); continue; }
		if (m.role === "assistant") {
			const content = [];
			for (const p of m.content ?? []) {
				if (p.type === "thinking" || p.type === "redactedThinking") continue;
				if (p.type === "toolCall") {
					calls.set(p.id, `${p.name}: ${what(p.arguments)}`);
					content.push({ ...p, arguments: clipArgs(p.arguments) });
				} else content.push(p);
			}
			if (content.length) out.push({ ...m, content });
			continue;
		}
		if (m.role === "toolResult") {
			const text = resultText(m.content);
			const t = tok(text);
			if (t <= STUB_MIN) { out.push(m); continue; }
			const id = entryOf(m.toolCallId);
			const where = id ? `tools.history({ id: ${id}, full: true }) returns it` : "it is verbatim in log.sqlite (tools.history)";
			out.push({ ...m, content: [{ type: "text", text: `[earlier result of ${calls.get(m.toolCallId) ?? m.toolName}, ~${t} tokens, left out of view; ${where}]` }] });
			continue;
		}
		out.push(m);
	}
	return out;
};

// toolCallId -> entry id, per conversation: the whole record is scanned once, then only entries newer than the last
// scan, so a stub's text is the same before and after a server restart.
const ids = new Map();
const entryIndex = async (api, context) => {
	const cid = Number(api.conversationId);
	let known = ids.get(cid);
	const fresh = !known;
	if (fresh) ids.set(cid, (known = new Map()));
	let cursor;
	for (let pages = 0; pages < (fresh ? 1000 : 1); pages++) {
		const page = await api.entries({ order: "descending" }, 500, cursor, context);
		let seen = false;
		for (const e of page.items ?? []) {
			const m = e.model?.[0];
			if (m?.role !== "toolResult" || !m.toolCallId) continue;
			if (known.has(m.toolCallId)) seen = true;
			else known.set(m.toolCallId, e.id);
		}
		if (!page.next || (!fresh && seen)) break;
		cursor = page.next;
	}
	return known;
};

export const viewHook = () =>
	hook(GenerationTask, {
		beforeRequest: async ({ messages }, api, context) => {
			const lean = leanOn(api.conversationId) && leanView(messages);
			if (lean) return { messages: lean };
			if (!viewOn(api.conversationId)) return undefined;
			try {
				const index = await entryIndex(api, context);
				return { messages: buildView(messages, (id) => index.get(id)) };
			} catch (e) {
				console.error(`log: view for ${api.conversationId} failed; sent the plain context:`, e?.message ?? e);
				return undefined;
			}
		},
	});
