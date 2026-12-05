// Thread panels
// live things a thread pins above its own chat, in its own view only. A panel is one of
//   { kind: "artifact", id }   an artifact (react, html, svg, markdown, code), live at its newest version
//   { kind: "cel", addr }      a Rexcel cel's terminal, live
//   { kind: "view", name }     one of Log's own views (meaning: the explorer's Meaning view of this thread)
// with an optional title and height (px). Kept in log_state "panels", one record per thread id, in pin order.
// The thread pins with the artifact tool (create {panel: true}, or panel {id | cel | view, off?}); Max can unpin
// from the panel itself (POST /api/panels).
import { get, set } from "./state.mjs";

const STORE = "panels";
// Who hears a change (artifacts.mjs sends it down every view's stream as artifact:panels).
const hears = new Set();
export const onPanels = (f) => (hears.add(f), () => hears.delete(f));
const told = (thread, panels) => { for (const f of hears) f(Number(thread), panels); return panels; };
const keyOf = (p) => (p.kind === "artifact" ? `a:${p.id}` : p.kind === "cel" ? `c:${p.addr}` : `v:${p.name}`);
export const VIEWS = ["meaning", "now"];

export const panelsOf = (thread) => get(STORE, String(thread), []);

export function pin(thread, panel) {
	const list = panelsOf(thread).filter((p) => keyOf(p) !== keyOf(panel));
	const old = panelsOf(thread).find((p) => keyOf(p) === keyOf(panel));
	const next = old ? panelsOf(thread).map((p) => (keyOf(p) === keyOf(panel) ? { ...p, ...panel } : p)) : [...list, { ...panel, at: Date.now() }];
	set(STORE, String(thread), next);
	return told(thread, next);
}

export function unpin(thread, panel) {
	const next = panelsOf(thread).filter((p) => keyOf(p) !== keyOf(panel));
	set(STORE, String(thread), next);
	return told(thread, next);
}

// From the tool's or the API's arguments: id, cel or view (one of them), title, height.
export function panelArg(a) {
	const extra = { ...(a.title && { title: String(a.title) }), ...(Number(a.height) > 0 && { height: Math.min(900, Math.round(Number(a.height))) }) };
	if (a.cel) {
		const addr = String(a.cel).replace(/^cel\(|\)$/g, "");
		if (!/^\d*\.\d*$/.test(addr) || addr === ".") throw new Error(`cel: an address like 1.0, not ${a.cel}`);
		return { kind: "cel", addr, ...extra };
	}
	if (a.view) {
		if (!VIEWS.includes(String(a.view))) throw new Error(`view: one of ${VIEWS.join(", ")}`);
		return { kind: "view", name: String(a.view), ...extra };
	}
	const id = Number(String(a.id ?? "").replace(/^a/, ""));
	if (!Number.isInteger(id) || id <= 0) throw new Error("panel needs id (an artifact), cel (an address) or view");
	return { kind: "artifact", id, ...extra };
}
