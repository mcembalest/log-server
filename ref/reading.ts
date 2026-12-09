// Where the user was in each thing they read in the view's reader (~/Ref), shared by the phone and the Mac:
// GET /api/reading → { "<path>": { pos, label, t, done? } }; PUT /api/reading { path, pos, label, done? } records one
// ("done": marked finished; left as it was when the PUT doesn't say).
// Kept in log_state "reading" (state.mjs), newest 500.
import { getDoc, setDoc } from "../server/state.ts";
import { check } from "../scripts/ref-catalog.ts";

// GET /api/ref/check → the catalog against ~/Ref on disk (scripts/ref-catalog.ts check): counts, and the gaps by name.
let checked; // { at, v }: a walk of ~/Ref takes a moment, so answer from the last minute's
const refCheck = () => (checked && Date.now() - checked.at < 60_000 ? checked.v : (checked = { at: Date.now(), v: check() }).v);

let places;
const load = () => (places ??= getDoc("reading", {}));
const save = () => {
	try {
		setDoc("reading", places);
	} catch {}
};

export async function handleReading(req, res, url, { json, body }) {
	if (url.pathname === "/api/ref/check" && req.method === "GET") return json(req, res, refCheck()), true;
	if (url.pathname !== "/api/reading") return false;
	load();
	if (req.method === "PUT") {
		let v;
		try {
			v = JSON.parse(await body(req));
		} catch {
			return res.writeHead(400).end(), true;
		}
		if (typeof v?.path !== "string" || !v.path.startsWith("~/") || v.path.length > 1000 || JSON.stringify(v.pos ?? null).length > 500)
			return res.writeHead(400).end(), true;
		const done = typeof v.done === "boolean" ? v.done : places[v.path]?.done;
		delete places[v.path];
		places[v.path] = { pos: v.pos, label: typeof v.label === "string" ? v.label.slice(0, 80) : undefined, t: Date.now(), done };
		const keys = Object.keys(places);
		for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete places[k];
		save();
		return res.writeHead(204).end(), true;
	}
	return json(req, res, places), true;
}
