// history: a script-only search of the calling conversation's own raw past (BRIEF-compaction-memory.md). Compaction
// replaces what the model sees with a short fixed text (compaction.mjs), but never changes the conversation's entries, so every message, answer
// and tool result is still there. `callers: ["tools"]`: the model is never offered it (no tool definition in any
// request); codemode scripts call `await tools.history({ query, kind?, from?, to?, limit? })` and find it with
// searchTools(). Read-only, and only the calling conversation's own (fork-aware) entries, never another's.
import { defineTool } from "@earendil-works/pi-durable";

// kind -> entry kinds. "user" is the user's own messages (log.user; pi.user for a plain input), not third-person drop-ins.
const KINDS = { user: ["log.user", "pi.user"], assistant: ["pi.assistant"], toolResult: ["pi.tool-result"], compaction: ["pi.compaction"] };
const KIND_OF = Object.fromEntries(Object.entries(KINDS).flatMap(([k, ks]) => ks.map((x) => [x, k])));
const SNIPPET = 300;
const PAGE = 500;

const textOf = (content) =>
	typeof content === "string"
		? content
		: (content ?? [])
				.flatMap((c) => (c.type === "text" ? [c.text] : c.type === "toolCall" ? [`${c.name}(${JSON.stringify(c.arguments)})`] : []))
				.join("\n");

// One entry as the tool returns it: { id, at, kind, via?, tool?, text }. undefined for entries with nothing to search.
export const entryText = (e) => {
	const m = e.model?.[0];
	const kind = KIND_OF[e.kind] ?? e.kind;
	const text = e.kind === "log.user" && typeof e.data?.text === "string" ? e.data.text : (e.model ?? []).map((x) => textOf(x.content)).join("\n");
	if (!text) return undefined;
	const at = Number.isFinite(e.data?.at) ? e.data.at : m?.timestamp;
	const tool = m?.role === "toolResult" ? m.toolName : undefined;
	// via "card": a live block's text after the user's click, not their typing (log.mjs userInput).
	const via = e.kind === "log.user" && e.data?.via ? { via: String(e.data.via) } : {};
	return { id: e.id, ...(at !== undefined && { at: new Date(at).toISOString() }), kind, ...via, ...(tool && { tool }), text };
};

const snippet = (text, i, n) => {
	if (i < 0) return text.length > SNIPPET ? `${text.slice(0, SNIPPET)}…` : text;
	const start = Math.max(0, i - Math.floor((SNIPPET - n) / 2));
	const end = Math.min(text.length, start + Math.max(SNIPPET, n));
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
};

const time = (v, name) => {
	if (v === undefined) return undefined;
	const t = typeof v === "number" ? v : Date.parse(v);
	if (!Number.isFinite(t)) throw new Error(`${name}: not a time (ms since 1970, or ISO): ${v}`);
	return t;
};

// harness: () => Harness (log's, once open).
export const historyTool = ({ harness }) =>
	defineTool({
		name: "history",
		callers: ["tools"],
		replay: "safe",
		description:
			"Search this conversation's own full raw history, including everything a compaction replaced: the user's messages, " +
			"answers, tool results, and earlier compaction entries. Newest first. Returns { matches: [{ id, at, kind, tool?, snippet }], " +
			"scanned, more }; { id, full: true } returns one entry's whole text as { entry: { id, at, kind, tool?, text } }.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Case-insensitive text to find; empty or absent matches every entry (of `kind`)" },
				kind: { type: "string", enum: Object.keys(KINDS), description: "Only entries of this kind" },
				from: { type: ["number", "string"], description: "Oldest time: ms since 1970, or ISO" },
				to: { type: ["number", "string"], description: "Newest time: ms since 1970, or ISO" },
				limit: { type: "number", description: "Most matches to return (default 20)" },
				id: { type: "number", description: "With full: true, the entry to return whole" },
				full: { type: "boolean", description: "Return the whole text of entry `id`" },
			},
			additionalProperties: false,
		},
		structuredOutputSchema: {
			type: "object",
			properties: { matches: { type: "array" }, scanned: { type: "number" }, more: { type: "boolean" }, entry: {} },
		},
		execute: async (args, api, context) => {
			const conv = await harness().conversation(api.conversationId, context);
			if (!conv) throw new Error("history: no such conversation");
			if (args.full) {
				if (!Number.isFinite(args.id)) throw new Error("history: full: true needs the entry's id");
				const { items } = await conv.entries({ minEntryId: args.id, maxEntryId: args.id }, 1, undefined, context);
				const entry = items[0] && entryText(items[0]);
				if (!entry) throw new Error(`history: no entry ${args.id} with text in this conversation`);
				return { output: [{ type: "text", text: entry.text }], structuredOutput: { entry } };
			}
			const q = String(args.query ?? "").toLowerCase();
			const kinds = args.kind ? KINDS[args.kind] : undefined;
			const from = time(args.from, "from");
			const to = time(args.to, "to");
			const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 20)));
			const matches = [];
			let scanned = 0;
			let more = false;
			let cursor;
			do {
				const page = await conv.entries({ order: "descending" }, PAGE, cursor, context);
				for (const e of page.items) {
					if (kinds && !kinds.includes(e.kind)) continue;
					const x = entryText(e);
					if (!x) continue;
					const at = x.at && Date.parse(x.at);
					if (from !== undefined && !(at >= from)) continue;
					if (to !== undefined && !(at <= to)) continue;
					scanned++;
					const i = q ? x.text.toLowerCase().indexOf(q) : -1;
					if (q && i < 0) continue;
					if (matches.length === limit) {
						more = true;
						break;
					}
					const { text, ...rest } = x;
					matches.push({ ...rest, snippet: snippet(text, i, q.length) });
				}
				cursor = page.next;
			} while (cursor && !more);
			const lines = matches.map((m) => `#${m.id} ${m.at ?? ""} ${m.kind}${m.tool ? ` ${m.tool}` : ""}: ${m.snippet}`);
			return {
				output: [{ type: "text", text: lines.length ? `${lines.join("\n")}${more ? "\n(more: raise limit or narrow)" : ""}` : "(no matches)" }],
				structuredOutput: { matches, scanned, more },
			};
		},
	});
