// How log's context compacts (BRIEF-lossless-switch.md): losslessly, with no model call. pi chooses the cut and keeps a
// verbatim recent tail (everything from `firstKept` on); the hook replaces the range before it with a short fixed text
// that this code builds (compactionText): the thread's open todos, the user's own messages from the replaced range verbatim,
// and one line pointing at log.sqlite, where every entry stays verbatim and tools.history (history.mjs) searches it.
// Pinned files, the standing-asks ledger (standing.mjs) and the keys (keys.mjs) already reach every request as system
// sections, so the text does not copy them. When it compacts (the 45k-150k band) is cost.mjs.
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionTask, hook } from "@earendil-works/pi-durable";

// The hook returns pi-durable's finished-compaction shape, { kind: "summary", summary: text } (pi wraps the text in its
// own SUMMARY_PREFIX and places it with `head` = pi's firstKept), for every compaction in every thread: threshold,
// manual and overflow alike. `text(compaction, api, context)` builds it (compactionText over the thread's open todos).
//
// `midTurn(conversationId)`: a turn of a harness that owns its session (harness.mjs: Neon's agy) is running in that
// thread. A threshold compaction is declined then: the harness holds the turn's context itself, so the entry cannot
// shrink it before the turn ends, and pi would ask again after every tool round (Workers, 11-27 12:03: three
// compactions inside one Neon turn). The next turn's own check compacts, and that turn starts a new session from the
// compaction text and the kept messages (acp.mjs).
//
// A compaction admitted while the conversation is busy is placed at its next boundary, a tool round inside that turn
// (then the next turn, still over the line on the CLI's own usage, compacts again). So a finished entry is held while a
// harness turn is live and returned once none is: it lands at that run's final boundary (or at once when idle), between
// turns. Not an overflow compaction: that one is blocking, owned by the very generation inside the turn, and holding it
// would wait on itself. `holdMs`: how often the hold looks again.
//
// The hook never throws and never returns nothing: pi-durable's hooks.each (scheduler.js ~2582) catches a throwing hook,
// reports it, and with no decision falls through to its own model summarizer (compaction.js select -> summarize), which
// would quietly bring back the model-written summary the user removed. So a text that fails to build becomes the bare
// history line (the verbatim tail is still pi's), and the error is logged once per process.
export const HOLD_POLL_MS = 1_000;
let textFailed = false;
const safeText = async (text, c, api, context) => {
	try {
		return await text(c, api, context);
	} catch (e) {
		if (!textFailed) console.error(`log: compaction text failed (${api.conversationId}); placed the history line alone:`, e);
		textFailed = true;
		return HISTORY_LINE;
	}
};
export const compactionHook = ({ text, midTurn, holdMs = HOLD_POLL_MS }) =>
	hook(CompactionTask, {
		beforeCompact: async (c, api, context) => {
			let busy = false;
			try {
				busy = !!midTurn?.(api.conversationId);
			} catch {}
			if (c.reason === "threshold" && busy) return { kind: "decline" };
			const decision = { kind: "summary", summary: await safeText(text, c, api, context) };
			if (c.reason !== "overflow" && busy) {
				console.log(`log: compaction of ${api.conversationId} (${c.reason}) is ready mid-turn; held until the turn ends`);
				while ((() => { try { return midTurn(api.conversationId); } catch { return false; } })()) {
					if (api.signal?.aborted) return { kind: "decline" };
					await new Promise((r) => setTimeout(r, holdMs));
				}
			}
			return decision;
		},
	});

// ---- The compaction text ----

export const HISTORY_LINE = "Earlier history is verbatim in log.sqlite; search it with tools.history.";
export const TODOS_HEADING = "Open todos owned by this thread:";

// One line per open todo: "- [active] id: text · next: … · gate: …".
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
export const todoBrief = (t) =>
	`- [${t.status ?? "pending"}] ${t.id}: ${oneLine(t.text)}${t.next ? ` · next: ${oneLine(t.next)}` : ""}${t.gate ? ` · gate: ${oneLine(t.gate)}` : ""}`;

// The thread's open todos (owner = this thread, todos.mjs ownerOf): on the user's one list (`main`, the root conversation's
// Todos doc), those whose owner is `cid` ("main" for the root); for a thread other than the root, also its own plan's
// (`own`, its Todos doc) items owned by it or by no one. Deduplicated by id, in list order.
export const threadTodos = ({ cid, rootId, main = [], own = [] }) => {
	const id = Number(cid);
	const owner = (t) => (t.owner === "main" ? Number(rootId) : t.owner == null || t.owner === "" ? undefined : Number(t.owner));
	const mine = [...main.filter((t) => owner(t) === id), ...(id === Number(rootId) ? [] : own.filter((t) => owner(t) === undefined || owner(t) === id))];
	const seen = new Set();
	return mine.filter((t) => t && t.status !== "done" && !seen.has(t.id) && seen.add(t.id));
};

// todos: the thread's open todos; entries: the compaction's entries (the replaced range). Returns the text.
export const compactionText = ({ todos = [], entries = [] } = {}) => {
	const open = todos.filter((t) => t && t.status !== "done");
	const parts = [open.length ? `${TODOS_HEADING}\n${open.map(todoBrief).join("\n")}` : `${TODOS_HEADING} none.`];
	const verbatim = verbatimBlock(entries);
	if (verbatim.text) parts.push(verbatim.text);
	parts.push(HISTORY_LINE);
	return parts.join("\n\n");
};

// ---- the user's words, verbatim (BRIEF-compaction-memory.md) ----
//
// His messages from the range the compaction replaces, exactly as he wrote them, each under its local send time and
// device. "His messages" are log.user entries only: no third-person drop-ins (log.third), events, wake-ups or job
// notes. The range is the compaction's own `entries`: everything since the previous compaction's first kept entry, up
// to this cut. Messages after the cut stay verbatim in the context anyway and are not repeated; the next compaction's
// range starts at them, so each message lands in exactly one block. The block is capped at VERBATIM_MAX_TOKENS (pi-ai's
// estimate): past it the newest are kept, with one line counting the older ones left out, which tools.history finds.
export const VERBATIM_HEADING = "The user's messages since the last compaction (verbatim):";
export const VERBATIM_MAX_TOKENS = 4_000;
const USER = "log.user";

// "Sat 2026-11-14 19:26 EST", local time, as log.mjs stamps inputs.
export const stamp = (at) => {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
		})
			.formatToParts(new Date(at))
			.map((x) => [x.type, x.value]),
	);
	return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
};

// entries: the compaction's entries. Returns { text ("" when he said nothing), messages, kept, omitted, tokens }.
export const verbatimBlock = (entries, max = VERBATIM_MAX_TOKENS) => {
	const said = entries.filter((e) => e.kind === USER && typeof e.data?.text === "string" && e.data.text.trim());
	const shown = [];
	let tokens = estimateTextTokens(VERBATIM_HEADING) + 40; // the heading and an omitted line
	for (let i = said.length - 1; i >= 0; i--) {
		// via "card": a live block's log.send after his click (log.mjs userInput): the card's words, marked as such.
		const { text, at, from, via } = said[i].data;
		const one = `[${Number.isFinite(at) ? stamp(at) : "time unknown"}${from ? ` · ${from}` : ""}${via ? ` · via a ${via}, not typed` : ""}]\n${text}`;
		const t = estimateTextTokens(one) + 1;
		if (tokens + t > max) break;
		shown.unshift(one);
		tokens += t;
	}
	const omitted = said.length - shown.length;
	if (!said.length) return { text: "", messages: 0, kept: 0, omitted: 0, tokens: 0 };
	const note = omitted
		? `(${omitted} older message${omitted === 1 ? "" : "s"} of his from this stretch left out here; tools.history({ kind: "user" }) in codemode finds them.)\n\n`
		: "";
	const text = `${VERBATIM_HEADING}\n\n${note}${shown.join("\n\n")}`;
	return { text, messages: said.length, kept: shown.length, omitted, tokens: estimateTextTokens(text) };
};
