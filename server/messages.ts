import { THIRD } from "../artifacts/docs.ts";
import { artifactStep, tellStep } from "../artifacts/tool.ts";
import { EVENT, USER } from "./inputs.ts";
import { conf } from "./config.ts";

export const text = (message: any): string =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).flatMap((c: any) => (c.type === "text" ? [c.text] : [])).join("");

// A stopped run ends in an aborted answer (keeping what had streamed) or, when stopped mid-tool, in aborted tool results;
// either marks its turn stopped.
const ABORTED_TOOL = /^<harness>\n\[error\] Tool \S+ was aborted/;
// A message's id is its entry's id: stable, and increasing through the whole history.
// A compaction sits where it happened, as a grey line that opens to its text (todos, the user's messages, the history line).
export const COMPACTION = "pi.compaction";
export const RESET = "pi.reset";
// pi-durable wraps the text in its own prefix and <summary> tags; the line shows only the text.
const SUMMARY = /^[\s\S]*?<summary>\n?|\n?<\/summary>[\s\S]*$/g;
// Codemode display/option directives on lines 1–2 aren't meaningful as the step's one-line summary.
const CODEMODE_DIRECTIVE = /^\s*\/\/\s*@(show|options)\b/;
// A model call that failed (out of credits, overloaded, ...): the provider's own sentence, for the view's "Couldn't reply".
const failure = (raw: unknown): string => {
	const s = String(raw ?? "");
	try {
		const j = JSON.parse(s.slice(s.indexOf("{")));
		return j.error?.message ?? j.message ?? s;
	} catch {
		return s.split("\n")[0].slice(0, 200) || "the model call failed";
	}
};
export const toMessage = (entry: any) => {
	const message = entry.model?.[0];
	const i = entry.id;
	if (entry.kind === COMPACTION)
		return { id: i, role: "event", text: `[event · context compacted: earlier history is verbatim and searchable]\n${text(message).replace(SUMMARY, "")}` };
	if (entry.kind === RESET)
		return { id: i, role: "event", text: `[event · context handoff: earlier history is verbatim and searchable]\n${text(message)}` };
	if (entry.kind === EVENT) return { id: i, role: "event", text: entry.data.text, at: entry.data.at };
	if (entry.kind === THIRD) return { id: i, role: "third", text: entry.data.text, at: entry.data.at, by: entry.data.by };
	if (entry.kind === USER)
		return { id: i, role: "user", text: entry.data.text, at: entry.data.at, from: entry.data.from, ...(entry.data.via && { via: entry.data.via }), replyTo: entry.data.replyTo, images: entry.data.images };
	if (message?.role === "user") return { id: i, role: "user", text: text(message) };
	if (message?.role === "toolResult" && ABORTED_TOOL.test(text(message))) return { id: i, role: "assistant", text: "", tools: [], stopped: true };
	if (message?.role !== "assistant") return undefined;
	const tools = (message.content ?? [])
		.filter((c: any) => c.type === "toolCall")
		.map((c: any) => {
			const args = c.arguments ?? {};
			if (c.name === "todo" && Array.isArray(args.items)) {
				const done = args.items.filter((t: any) => t.status === "done").length;
				const active = args.items.find((t: any) => t.status === "active");
				const summary = args.items.length ? `${done}/${args.items.length}${active ? ` · ${active.text}` : ""}` : "cleared";
				return { id: c.id, name: c.name, summary };
			}
			if (c.name === "artifact") return artifactStep(c);
			if (c.name === "tell") return tellStep(c);
			const what = String(args.command ?? args.CommandLine ?? args.path ?? args.Path ?? args.query ?? args.code ?? JSON.stringify(args));
			const lines = what.split("\n");
			const summary =
				(c.name === "codemode" ? lines.find((l: string) => l.trim() && !CODEMODE_DIRECTIVE.test(l)) : undefined) ??
				lines.find((l: string) => l.trim()) ??
				"";
			return { id: c.id, name: c.name, summary };
		});
	// parts: the reply in the order the model made it (thinking, text, tool calls), for the view's trace; only when it
	// thought, as without thinking text then tools is the order anyway. A tool part is an index into tools.
	const content = message.content ?? [];
	let n = 0;
	const parts = content.some((c: any) => c.type === "thinking")
		? content.flatMap((c: any) =>
				c.type === "thinking" ? (c.thinking?.trim() || c.redacted ? [{ k: "think", text: c.redacted ? "" : c.thinking }] : [])
				: c.type === "text" ? (c.text?.trim() ? [{ k: "text", text: c.text }] : [])
				: c.type === "toolCall" ? [{ k: "tool", i: n++ }]
				: [])
		: undefined;
	// at: when the step began, so the contact card can say how long the current tool has been running.
	return { id: i, role: "assistant", text: text(message), tools, ...(parts && { parts }), at: message.timestamp, ...(message.usage?.cost?.total > 0 && { cost: message.usage.cost.total }), ...(message.stopReason === "aborted" && { stopped: true }), ...(message.stopReason === "error" && { error: failure(message.errorMessage) }) };
};

// The view shows its last threads.initialTurns turns at first (web/src/App.tsx), so a new view is sent only those, and asks for
// older ones with GET /api/messages?before=<id> when Show earlier is tapped. A turn starts at a user message, or at
// the first assistant message after one, as the view's toTurns counts them.
export const initialTurns = (): number => conf("threads.initialTurns");
export const recent = <T extends { role: string }>(list: readonly T[], turns = initialTurns()) => {
	const starts = list.flatMap((m, i) => (i === 0 || m.role !== "assistant" || list[i - 1].role !== "assistant" ? [i] : []));
	const from = starts.length > turns ? starts[starts.length - turns] : 0;
	return { messages: list.slice(from), more: from > 0 };
};


// The thinking of the answer streaming now (a LiveDoc value), for the view's trace while it runs.
export const liveThinking = (value: any) =>
	(value?.generation?.message?.content ?? []).flatMap((c: any) => (c.type === "thinking" && c.thinking ? [c.thinking] : [])).join("\n\n");
