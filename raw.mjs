// The raw durable view's server side (BRIEF-raw-view): every entry of one conversation, as it is in log.sqlite's
// entries table, for GET /api/raw (the main chat) and GET /api/artifacts/<id>/raw (a thread). Read-only.
//   ?before=<id>&limit=N   the N entries before id (newest first), or the newest N
//   ?after=<id>            entries newer than id (oldest first), for the live end
//   ?entry=<id>            one entry in full, pretty-printed
// A list row is {id, at, kind, preview, size, head}: head is the first HEAD characters of the entry's JSON, and size
// its full length, so the view truncates what is large and fetches the rest when it is opened.

const HEAD = 600;
const PAGE = 60;

// Image bytes and other huge strings are not worth shipping to read an entry: the length stands in for them.
const slim = (v) => {
	if (typeof v === "string") return v.length > 20000 && /^[A-Za-z0-9+/=\n]+$/.test(v.slice(0, 200)) ? `[${v.length} chars of base64]` : v;
	if (Array.isArray(v)) return v.map(slim);
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, slim(x)]));
	return v;
};

const oneLine = (s, n = 160) => {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
};

// What the entry says, in one line: a message's text, a tool call's name and arguments, a result's text.
const preview = (e) => {
	const m = e.model?.[0];
	if (m) {
		const parts = (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map((c) =>
			c.type === "toolCall" ? `${c.name}(${oneLine(JSON.stringify(c.arguments ?? {}), 100)})` : c.type === "thinking" ? `thinking: ${c.thinking}` : c.type === "image" ? "[image]" : (c.text ?? ""),
		);
		return oneLine(`${m.role}${m.toolName ? ` ${m.toolName}` : ""}${m.isError ? " ERROR" : ""}: ${parts.join(" ")}`);
	}
	if (e.data?.text) return oneLine(e.data.text);
	return oneLine(JSON.stringify(e.data ?? {}));
};

const at = (e) => e.data?.at ?? e.model?.[0]?.timestamp ?? e.at;

const row = (e) => {
	const json = JSON.stringify(slim(e));
	return { id: e.id, at: at(e), kind: e.kind, preview: preview(e), size: json.length, head: json.slice(0, HEAD) };
};

export const rawView = async (conv, ctx, params) => {
	const entry = Number(params.get("entry"));
	if (Number.isInteger(entry) && params.get("entry")) {
		const e = (await conv.entries({ minEntryId: entry, maxEntryId: entry }, 1, undefined, ctx)).items[0];
		return e ? { id: e.id, json: JSON.stringify(slim(e), null, 2) } : undefined;
	}
	const limit = Math.min(Math.max(Number(params.get("limit")) || PAGE, 1), 200);
	if (params.get("after") !== null) {
		const after = Number(params.get("after")) || 0;
		const out = [];
		let cursor;
		do {
			const page = await conv.entries({ minEntryId: after + 1, order: "ascending" }, 200, cursor, ctx);
			out.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined && out.length < 400);
		return { items: out.map(row) };
	}
	const before = Number(params.get("before"));
	const page = await conv.entries({ order: "descending", ...(before > 0 && { maxEntryId: before - 1 }) }, limit, undefined, ctx);
	return { items: page.items.map(row).reverse(), more: page.next !== undefined || page.items.length === limit };
};
