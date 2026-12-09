// Clothes: threads are decoupled from the UIs they wear, and any thread can look different. How a thread looks is a document in its own
// conversation, log.clothes, committed like its entries (pi-durable: "Everything a UI needs is committed state").
// The view is a tailor: it renders whatever the document says, and today's look when it says nothing.
//
//   { garments: [Garment], theme?: Theme, css?: string }
//   Garment: { id, where, title?, height?, folded?, bare?, ...one of what }
//     where: room (a room's own panel, above its grid; top in a thread that isn't a room) | top (above the chat) | bottom (above the composer) | side (a column beside the chat; above it on a phone)
//            | behind (a layer under the chat's messages) | instead (in place of the chat; the user can flip back)
//            | full (over the whole view until the user closes it)
//     what:  artifact (id, live at its newest version) | cel (address, its terminal live) | view (meaning)
//            | html | svg | markdown (inline source)
//   Theme: { accent?, background?, foreground?, font?: sans | serif | mono, radius? } (CSS values)
//   css: any CSS, scoped to this thread's view.
//
// A thread dresses itself with one call (the artifact tool's wear), or another thread's view when the user asks.
import { defineDoc } from "@earendil-works/pi-durable";

export const Clothes = defineDoc({
	kind: "log.clothes",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ garments: [] }),
	checkpointWhen: () => true, // small; each change a whole base
});

export const WHERE = ["top", "bottom", "side", "behind", "instead", "full", "room"];
export const VIEWS = ["meaning"];
const WHAT = ["artifact", "cel", "view", "url", "html", "svg", "markdown"];

// Who hears a change (artifacts.mjs sends it down every view's stream as artifact:clothes).
const hears = new Set();
export const onClothes = (f) => (hears.add(f), () => hears.delete(f));
export const told = (thread, clothes) => {
	for (const f of hears) f(Number(thread), clothes);
	return clothes;
};

// One garment from loose arguments: checked, trimmed, given an id.
export function garment(g) {
	if (!g || typeof g !== "object") throw new Error("a garment is an object");
	const where = String(g.where ?? "top");
	if (!WHERE.includes(where)) throw new Error(`where: one of ${WHERE.join(", ")}`);
	const what = WHAT.filter((k) => g[k] != null && g[k] !== "");
	if (what.length !== 1) throw new Error(`a garment holds exactly one of ${WHAT.join(", ")}`);
	const k = what[0];
	let v = g[k];
	if (k === "artifact") {
		v = Number(String(v).replace(/^a/, ""));
		if (!Number.isInteger(v) || v <= 0) throw new Error(`artifact: an artifact id, not ${g[k]}`);
	} else if (k === "cel") {
		v = String(v).replace(/^cel\(|\)$/g, "");
		// An address in the sheet, or a block id: a cel detached from the sheet (rexcel detach) for a room panel's canvas.
		if (!/^block:[0-9a-f-]{36}$/.test(v) && (!/^\d*\.\d*$/.test(v) || v === ".")) throw new Error(`cel: an address like 1.0 or a block id, not ${g[k]}`);
	} else if (k === "view") {
		if (!VIEWS.includes(String(v))) throw new Error(`view: one of ${VIEWS.join(", ")}`);
	} else if (k === "url") {
		// A live page in its own origin (e.g. a notebook on the tailnet). Inline html is sandboxed without an
		// origin, and a page framed inside it inherits that, so apps that need storage or sockets go blank there.
		v = String(v);
		if (!/^https:\/\//.test(v)) throw new Error(`url: an https address, not ${g[k]}`);
	} else v = String(v);
	const id = String(g.id ?? `${k}:${k === "html" || k === "svg" || k === "markdown" ? Math.random().toString(36).slice(2, 7) : v}`);
	return {
		id,
		where,
		[k]: v,
		...(g.title && { title: String(g.title) }),
		...(Number(g.height) > 0 && { height: Math.min(2000, Math.round(Number(g.height))) }),
		...(g.folded === true && { folded: true }),
		...(g.bare === true && { bare: true }),
	};
}

export function outfit(o) {
	if (!o || typeof o !== "object") throw new Error("clothes: an object { garments, theme?, css? }");
	const garments = (Array.isArray(o.garments) ? o.garments : []).map(garment);
	const ids = new Set();
	for (const g of garments) {
		if (ids.has(g.id)) throw new Error(`two garments have id ${g.id}`);
		ids.add(g.id);
	}
	const theme = o.theme && typeof o.theme === "object" ? Object.fromEntries(Object.entries(o.theme).filter(([k, v]) => ["accent", "background", "foreground", "font", "radius"].includes(k) && typeof v === "string" && v)) : undefined;
	return { garments, ...(theme && Object.keys(theme).length && { theme }), ...(typeof o.css === "string" && o.css.trim() && { css: o.css }), ...layoutOf(o.layout) };
}

// How the thread and its artifact share the window: split is the thread's share of the width (0.15-0.85), side the
// thread's side (left | right), stack puts the thread above the artifact. The user's own drag of the divider wins.
function layoutOf(l) {
	if (!l || typeof l !== "object") return {};
	const v = {};
	if (typeof l.split === "number" && l.split >= 0.15 && l.split <= 0.85) v.split = l.split;
	if (l.side === "left" || l.side === "right") v.side = l.side;
	if (l.stack === true) v.stack = true;
	return Object.keys(v).length ? { layout: v } : {};
}

// Write a thread's clothes in a commit (tx from api.commit or root.commit): the whole outfit, or a change to it.
//   change: { clothes } replaces all; { put: garment } adds or replaces one by id; { take: id } removes one.
export async function dress(tx, thread, change) {
	const doc = await tx.doc(Clothes, thread);
	// A plain copy: the doc is the commit's overlay, unusable once the commit settles.
	const now = JSON.parse(JSON.stringify({ garments: doc.garments ?? [], ...(doc.theme && { theme: doc.theme }), ...(doc.css && { css: doc.css }), ...(doc.layout && { layout: doc.layout }) }));
	let next;
	if (change.clothes) next = outfit(change.clothes);
	else if (change.put) {
		const g = garment(change.put);
		const at = now.garments.findIndex((x) => x.id === g.id);
		next = { ...now, garments: at < 0 ? [...now.garments, g] : now.garments.map((x, i) => (i === at ? g : x)) };
	} else if (change.take) next = { ...now, garments: now.garments.filter((x) => x.id !== String(change.take)) };
	else if (change.layout !== undefined) next = { ...now, ...(layoutOf(change.layout).layout ? layoutOf(change.layout) : { layout: undefined }) };
	else return now;
	next = JSON.parse(JSON.stringify(next));
	doc.garments = JSON.parse(JSON.stringify(next.garments));
	if (next.theme) doc.theme = next.theme;
	else delete doc.theme;
	if (next.css) doc.css = next.css;
	else delete doc.css;
	if (next.layout) doc.layout = next.layout;
	else delete doc.layout;
	return next;
}

// A readable line for the tool's answer.
export const describe = (c) =>
	c.garments.length || c.theme || c.css || c.layout
		? [
				...c.garments.map((g) => `${g.id} (${g.where}${g.title ? `, "${g.title}"` : ""})`),
				...(c.theme ? [`theme ${JSON.stringify(c.theme)}`] : []),
				...(c.css ? [`css ${c.css.length} chars`] : []),
				...(c.layout ? [`layout ${JSON.stringify(c.layout)}`] : []),
			].join("; ")
		: "nothing (today's plain look)";
