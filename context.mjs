// What fills a thread's context, for the Context modal: GET /api/context (the main chat) and
// GET /api/artifacts/<id>/context (a thread). Read-only.
// - now: the tokens the model read on its last call (input + cache), the exact number, and where compaction starts.
// - parts: what makes up the context the next call will send (pi's ContextView, plus the tool definitions), each part
//   sized by its characters / 4 and scaled so the parts add up to `now`. Rules are the system prompt's sections.
// - calls: the context size of each recent model call, oldest first, so filling and compactions show as a line.

const tok = (s) => Math.round(String(s ?? "").length / 4);
const textOf = (c) =>
	typeof c === "string" ? c : (c ?? []).map((p) => (p.type === "text" ? p.text : p.type === "thinking" ? p.thinking : p.type === "toolCall" ? JSON.stringify(p.arguments ?? {}) : p.type === "image" ? "x".repeat(6000) : "")).join("\n");

// Who a user message is from: a compaction's carried-over text, a watcher's note, another thread, or the user.
const userKind = (t) =>
	/^The conversation history before this point was compacted/.test(t) ? "summary"
	: /^\[(job|event|night|timer|listener|update)\b|^\[[^\]]*· (job|event|listener)/.test(t) ? "notes"
	: /third person/.test(t.slice(0, 200)) ? "threads"
	: "max";

const LABEL = {
	max: "The user's messages", threads: "Other threads' messages", notes: "Job and event notes", summary: "Carried over by compaction",
	said: "The thread's replies", thinking: "The thread's thinking", calls: "Tool calls (arguments)", tools: "Tool definitions",
};

export const contextView = async (conv, ctx, { compactAt, limit }) => {
	const view = await conv.context(ctx);
	const sections = new Map(); // name -> text, the newest value wins (only changes are re-sent)
	const groups = new Map(); // name -> {tokens, n, last}
	const add = (key, text, group = "conversation") => {
		const g = groups.get(key) ?? { key, group, label: LABEL[key] ?? key, tokens: 0, n: 0, last: "" };
		g.tokens += tok(text), g.n++, (g.last = String(text ?? "").slice(-1200));
		groups.set(key, g);
	};
	for (const m of view.messages) {
		if (m.role === "system") {
			for (const [k, v] of Object.entries(m.sections ?? {})) sections.set(k, v);
			if (m.content) sections.set("system", m.content);
		} else if (m.role === "user") add(userKind(textOf(m.content)), textOf(m.content));
		else if (m.role === "assistant")
			for (const p of m.content ?? []) add(p.type === "thinking" ? "thinking" : p.type === "toolCall" ? "calls" : "said", textOf([p]));
		else if (m.role === "toolResult") add(`results: ${m.toolName ?? "?"}`, textOf(m.content));
	}
	for (const [k, v] of sections) {
		if (!v) continue;
		const g = { key: `rule:${k}`, group: "rules", label: k, tokens: tok(v), n: 1, text: v };
		groups.set(g.key, g);
	}
	const agent = await conv.agent(ctx).catch(() => undefined);
	for (const t of agent?.tools ?? []) add("tools", JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }), "tools");
	for (const g of groups.values()) if (g.key.startsWith("results: ")) (g.group = "results"), (g.label = g.key.slice(9));

	// The model's own count: recent calls' input, oldest first.
	const page = await conv.entries({ order: "descending" }, 600, undefined, ctx);
	const calls = page.items
		.filter((e) => e.kind === "pi.assistant" && e.model?.[0]?.usage)
		.map((e) => { const u = e.model[0].usage; return { at: e.model[0].timestamp ?? e.at, tokens: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) }; })
		.filter((c) => c.tokens > 0)
		.reverse();
	const estimate = [...groups.values()].reduce((s, g) => s + g.tokens, 0);
	const now = calls.at(-1)?.tokens ?? estimate;
	const scale = estimate ? now / estimate : 1;
	const parts = [...groups.values()]
		.map(({ last, ...g }) => ({ ...g, tokens: Math.round(g.tokens * scale), ...(g.text ? {} : { sample: last }) }))
		.sort((a, b) => b.tokens - a.tokens);
	return { now, estimated: estimate, compactAt, limit, model: agent?.model, parts, calls: calls.slice(-200), since: view.head?.id ?? null };
};
