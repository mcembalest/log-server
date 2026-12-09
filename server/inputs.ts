import { execFile } from "node:child_process";
import { withFiles, withImages } from "../artifacts/media.ts";
import { CLI as TAILSCALE } from "./tailnet.ts";

// Each input is stamped with its local send time and sending device for the model ("[Fri 2030-01-04 11:36 EDT · iPhone]
// text"), so the system prompt stays static and cacheable. The entry keeps the clean text, time and device for the view.
// A reply to an earlier message says so after the stamp: (replying to log: "first line of it"). Attached images
// (media.mjs) follow the text as image content; any other attached file is named after it by path, for
// log to read with its tools. The entry keeps all their /media URLs, in `images` (the name predates documents).
export const USER = "log.user";
// Notes from the cel event watcher (events.mjs), shown as system lines, never as the user's.
export const EVENT = "log.event";
const stamp = (at) => {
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
// via "card": a live block's log.send, after the user's click in it (App.tsx LiveBlock): the words are the block's, which a
// thread wrote, so the model reads them marked "(via a card) " and the entry keeps data.via, for the standing ledger and
// the compaction's verbatim block to tell apart from his typing.
const VIA_CARD = "(via a card) ";
// The user's word never waits behind a long turn: a busy thread takes it after the current tool call (a steer), not after
// its whole answer. The Steer button still cuts the running step itself.
export const userInput = (input, from, at = Date.now(), replyTo, images = [], docs = [], via) => ({
	type: "input",
	whenBusy: "steer",
	content: withImages(
		withFiles(
			`[${stamp(at)}${from ? ` · ${from}` : ""}] ${replyTo ? `(replying to ${replyTo.author}: ${JSON.stringify(replyTo.excerpt)}) ` : ""}${via === "card" ? VIA_CARD : ""}${input}`,
			docs,
		),
		images,
	),
	entry: {
		kind: USER,
		data: { text: input, at, ...(from && { from }), ...(via === "card" && { via }), ...(replyTo && { replyTo }), ...((images.length || docs.length) && { images: [...images, ...docs].map((i) => i.src) }) },
	},
});

// What a reply quotes: the first line of the message that says something (a live block is just "[live block]"),
// cut to about 120 characters.
export const excerpt = (s) => {
	const line =
		s
			.replace(/^ {0,3}(`{3,}|~{3,})[ \t]*live\b[\s\S]*?^ {0,3}\1[ \t]*$/gm, "[live block]")
			.split("\n")
			.map((l) => l.replace(/^\s*(#+|>|[-*+]|\d+[.)]|`{3,}\S*|~{3,}\S*)\s*/, "").trim())
			.find(Boolean) ?? "";
	return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
};
// The sending device. The menu bar panel talks to 127.0.0.1 directly; the phone comes through Tailscale serve, which
// adds Tailscale-User-Login and X-Forwarded-For (the client's tailnet IP). A tailnet IP resolves to its device name,
// cached; an iOS device reports no hostname, so its generated name (iphone183) reads as iPhone.
const devices = new Map();
const deviceName = (ip) => {
	if (!devices.has(ip))
		devices.set(
			ip,
			new Promise((resolve) =>
				execFile(TAILSCALE, ["whois", "--json", ip], { timeout: 3000 }, (_err, out) => {
					try {
						const node = JSON.parse(out).Node;
						const host = node.Hostinfo?.Hostname;
						const name = host && host !== "localhost" ? host : node.ComputedName;
						resolve(name.replace(/^iphone\d*$/i, "iPhone").replace(/^ipad\d*$/i, "iPad") || ip);
					} catch {
						devices.delete(ip); // not cached: try again next time
						resolve(ip);
					}
				}),
			),
		);
	return devices.get(ip);
};
let headersLogged = false;
export const sender = async (req) => {
	const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim();
	if (!ip && !req.headers["tailscale-user-login"]) return "Mac (menu bar)";
	if (!headersLogged) {
		headersLogged = true;
		console.log("log: forwarded request headers", JSON.stringify(req.headers));
	}
	return ip ? deviceName(ip) : "tailnet";
};

