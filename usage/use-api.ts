// How the user uses the view, for the Usage system
// beside cost and telemetry. POST /api/use { events: [...] } (web/src/lib/use.ts) appends one line per event to
// log_state "use" (state.mjs), stamped with the sending device the way /api/send tells them apart. Nothing else reads or
// sends it: usage/use.mjs summarizes it for the Usage thread, and it leaves the mini only inside the encrypted
// R2 backup (backup.mjs, inside log.sqlite).
//
// Only the live view records. A POST whose Origin (else Referer) is not log's own port on localhost (4747) or Tailscale
// serve's https://<host>.ts.net is refused (403, nothing written), so a Vite preview (:4878, proxying /api here) or a
// script with no Origin never lands in the record (use.ts also skips automated browsers).
//
// An event is { t, ev, target?, where?, id?, ms?, seen? } and nothing more: no text. The whole batch is refused (400,
// nothing written) if any event has another key, a wrong type or a value over its cap, or the body is over 64 KB.
import { appendAll, lastKey } from "../server/state.ts";
export { handleOtel } from "./otel.ts"; // served beside it in log.ts

const BODY_MAX = 64 * 1024;
const LINE_MAX = 4096;
const EVENTS_MAX = 200;
const ROWS_MAX = 300_000; // past this, events are dropped (the reader only needs weeks)
const DAY = 86_400_000;
const EVS = new Set(["open", "close", "tap", "notif", "visible", "hidden", "seen"]);
const str = (max) => (v) => typeof v === "string" && v.length <= max;
const FIELDS = {
	t: (v) => Number.isInteger(v),
	ev: (v) => EVS.has(v),
	target: str(200),
	where: str(40),
	id: str(200),
	ms: (v) => Number.isInteger(v) && v >= 0 && v < 7 * DAY,
	seen: (v) => Array.isArray(v) && v.length <= 60 && v.every(str(40)),
};

// The events as records to append, or undefined if any is malformed.
export const linesOf = (raw, device, now = Date.now()) => {
	let v;
	try {
		v = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const events = v?.events;
	if (!Array.isArray(events) || !events.length || events.length > EVENTS_MAX || Object.keys(v).length !== 1) return undefined;
	const lines = [];
	for (const e of events) {
		if (!e || typeof e !== "object" || Array.isArray(e) || !FIELDS.t(e.t) || !FIELDS.ev(e.ev)) return undefined;
		if (Math.abs(e.t - now) > DAY) return undefined;
		for (const [k, x] of Object.entries(e)) if (!FIELDS[k]?.(x)) return undefined;
		const line = { t: e.t, dev: device, ...e };
		if (JSON.stringify(line).length > LINE_MAX) return undefined;
		lines.push(line);
	}
	return lines;
};

// A body up to max bytes, else undefined (the rest is not read).
const capped = (req, max) =>
	new Promise((resolve) => {
		let s = "", n = 0, over = false;
		req.on("data", (d) => {
			if (over) return;
			n += d.length;
			if (n > max) return (over = true), resolve(undefined), req.resume();
			s += d;
		});
		req.on("end", () => !over && resolve(s));
		req.on("error", () => resolve(undefined));
	});

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Whether a request comes from the live view: its Origin, else its Referer, is log itself or the tailnet name.
export const fromView = (headers, port) => {
	let u;
	try {
		u = new URL(headers.origin ?? headers.referer);
	} catch {
		return false;
	}
	if (u.protocol === "http:" && LOCAL.has(u.hostname)) return u.port === String(port);
	return u.protocol === "https:" && u.hostname.endsWith(".ts.net") && !u.port;
};

// log.mjs: if (await handleUse(req, res, url, { home, sender })) return;
export async function handleUse(req, res, url, { home, sender, port = Number(process.env.REXCEL_PORT) || 4747 }) {
	if (url.pathname !== "/api/use") return false;
	if (req.method !== "POST") return res.writeHead(405).end(), true;
	if (!fromView(req.headers, port)) return req.resume(), res.writeHead(403).end(), true;
	const raw = await capped(req, BODY_MAX);
	const lines = raw === undefined ? undefined : linesOf(raw, await sender(req));
	if (!lines) return res.writeHead(raw === undefined ? 413 : 400).end(), true;
	try {
		if (lastKey("use", home) < ROWS_MAX) appendAll("use", lines, home);
	} catch (e) {
		console.log("log: use append failed", e.message);
	}
	return res.writeHead(204).end(), true;
}
