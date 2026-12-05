// Web Push for log's Home Screen app, with node:crypto only: a VAPID ES256 JWT (RFC 8292) and aes128gcm payload
// encryption (RFC 8291). The VAPID private key is made once and kept in the macOS Keychain (service rexcel-vapid).
// Subscriptions are in log_state "push" (state.mjs).
//
// When: a new gate, and nothing else. A gate is new when an open one appears or its
// text changes (todos.mjs's gateAt), and it is pushed once, whether or not a view of log is visible. Not for a parked
// gate, one the user has already tapped (pending), or one rewritten with the same text. Each push: title = the todo's text, body = the gate and its choices, url =
// /#todo/<id> (opens its modal), and a topic of its own so one gate's push never replaces another's. Replies aren't pushed.
//
// GET /api/push/key → { key } · POST /api/push/subscribe <PushSubscription JSON> · POST /api/push/unsubscribe
// { endpoint } · POST /api/push/test → { sent, dropped, failed }
import { createCipheriv, createECDH, createHash, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { getDoc, setDoc } from "./state.mjs";

const b64u = (b) => Buffer.from(b).toString("base64url");
const unb64u = (s) => Buffer.from(s, "base64url");

// ---- VAPID keys ----

const SERVICE = "rexcel-vapid";
const keychain = {
	get: () => {
		const r = spawnSync("security", ["find-generic-password", "-s", SERVICE, "-a", "log", "-w"], { encoding: "utf8" });
		return r.status === 0 ? r.stdout.trim() : undefined;
	},
	// Through `security -i` on stdin, so the key is never in a process's arguments.
	set: (secret) => {
		const r = spawnSync("security", ["-i"], { input: `add-generic-password -U -s ${SERVICE} -a log -l "rexcel log Web Push (VAPID)" -w ${secret}\n`, encoding: "utf8" });
		if (r.status !== 0) throw new Error(`security: ${r.stderr.trim()}`);
	},
};

// The P-256 private scalar d (base64url); the public key is derived from it.
export const vapidKeys = (d) => {
	const ecdh = createECDH("prime256v1");
	if (d) ecdh.setPrivateKey(unb64u(d));
	else ecdh.generateKeys();
	const pub = ecdh.getPublicKey(); // 65 bytes, 0x04 || x || y
	const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)), d: b64u(ecdh.getPrivateKey()) };
	return { d: jwk.d, publicKey: pub, privateKey: createPrivateKey({ key: jwk, format: "jwk" }) };
};

const loadKeys = () => {
	const d = keychain.get();
	if (d) return vapidKeys(d);
	const keys = vapidKeys();
	keychain.set(keys.d);
	return keys;
};

// ---- RFC 8292: the VAPID Authorization header ----

export const vapidAuth = (keys, endpoint, sub) => {
	const enc = (o) => b64u(JSON.stringify(o));
	const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub };
	const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc(claims)}`;
	const sig = sign("sha256", Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
	return `vapid t=${unsigned}.${b64u(sig)}, k=${b64u(keys.publicKey)}`;
};

// ---- RFC 8291: aes128gcm payload encryption, one record ----

// salt and server (an ECDH with its keys) are given only by a test.
export const encrypt = (plaintext, p256dh, auth, { salt = randomBytes(16), server } = {}) => {
	const uaPublic = unb64u(p256dh);
	if (!server) (server = createECDH("prime256v1")).generateKeys();
	const asPublic = server.getPublicKey();
	const secret = server.computeSecret(uaPublic);
	const ikm = Buffer.from(hkdfSync("sha256", secret, unb64u(auth), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32));
	const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
	const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
	const cipher = createCipheriv("aes-128-gcm", cek, nonce);
	// 0x02: the last (only) record's padding delimiter.
	const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(4096, 16);
	header[20] = asPublic.length;
	return Buffer.concat([header, asPublic, body]);
};

// ---- Which gates to push ----

const keyOf = (t) => `${t.id}@${t.gateAt}@${t.gate}`; // the text too: two writes in one ms share a gateAt
const ask = (t) => [t.gate, t.choices?.join(" / ")].filter(Boolean).join("\n");
const notice = (id, title, body) => ({ id, title: title || "log", body, tag: `gate-${id}`, url: `/#todo/${encodeURIComponent(id)}` });

// The pushes a new list makes, and the state to pass next time: seen is every gate's keyOf in the list (parked and
// pending ones too, so neither pushes later unless its text changes). With
// no state (log just started), nothing is pushed: what is open is only remembered.
export const gatePushes = (items, state) => {
	const gates = items.filter((t) => t.gate && t.status !== "done");
	const open = gates.filter((t) => !t.parked && !t.pending);
	const next = { seen: new Set(gates.map(keyOf)) };
	if (!state) return { pushes: [], state: next };
	const pushes = [];
	for (const t of open) if (!state.seen.has(keyOf(t))) pushes.push(notice(t.id, t.text, ask(t)));
	return { pushes, state: next };
};

// ---- The server side ----

export function startPush({ home }) {
	let subs;
	try {
		subs = getDoc("push", [], home);
	} catch {
		subs = [];
	}
	const save = () => {
		try {
			setDoc("push", subs, home);
		} catch (e) {
			console.log("push: saving subscriptions failed", e.message);
		}
	};
	let keys;
	const key = () => (keys ??= loadKeys());

	// Each subscription is sent with the origin it subscribed from as the JWT's contact (sub), which Apple requires to be
	// an https: (or mailto:) URL. topic: a newer push with the same one replaces one still waiting at the push service.
	const sendOne = async (s, payload, topic) => {
		const sub = /^https:\/\//.test(s.origin ?? "") ? s.origin : "https://localhost";
		const r = await fetch(s.endpoint, {
			method: "POST",
			headers: {
				authorization: vapidAuth(key(), s.endpoint, sub),
				"content-encoding": "aes128gcm",
				"content-type": "application/octet-stream",
				ttl: "86400",
				urgency: "high",
				topic,
			},
			body: encrypt(JSON.stringify(payload), s.keys.p256dh, s.keys.auth),
		}).catch((e) => ({ status: 0, statusText: e.message, text: async () => "" }));
		return r;
	};
	const sendAll = async (payload, topic = "log") => {
		const out = { sent: 0, dropped: 0, failed: [] };
		const gone = new Set();
		await Promise.all(
			subs.map(async (s) => {
				const r = await sendOne(s, payload, topic);
				if (r.status >= 200 && r.status < 300) out.sent++;
				// FCM answers 404 for a new subscription's first moments, so a young one is kept.
				else if ((r.status === 404 || r.status === 410) && Date.now() - (s.at ?? 0) > 10 * 60_000) gone.add(s.endpoint);
				else out.failed.push(`${new URL(s.endpoint).host}: ${r.status} ${r.statusText} ${(await r.text()).slice(0, 200)}`.trim());
			}),
		);
		if (gone.size) {
			subs = subs.filter((s) => !gone.has(s.endpoint));
			out.dropped = gone.size;
			save();
		}
		for (const f of out.failed) console.log(`push: ${f}`);
		return out;
	};

	// Each list the Todos doc holds (the first one only remembered). A topic is at most 32 base64url characters.
	let state;
	const todos = (items) => {
		const r = gatePushes(items, state);
		state = r.state;
		for (const { id, ...p } of r.pushes) sendAll(p, createHash("sha256").update(id).digest("base64url").slice(0, 32));
	};

	const handle = async (req, res, url, { json, body }) => {
		const p = url.pathname;
		if (!p.startsWith("/api/push/")) return false;
		const post = req.method === "POST";
		const read = async () => {
			try {
				return JSON.parse(await body(req));
			} catch {
				return undefined;
			}
		};
		if (p === "/api/push/key") return json(req, res, { key: b64u(key().publicKey) }), true;
		if (p === "/api/push/subscribe" && post) {
			const s = await read();
			if (typeof s?.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string")
				return res.writeHead(400).end(), true;
			const origin = req.headers.origin ?? (req.headers["x-forwarded-host"] ? `https://${req.headers["x-forwarded-host"]}` : undefined);
			subs = [...subs.filter((x) => x.endpoint !== s.endpoint), { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, origin, at: Date.now() }];
			save();
			return res.writeHead(204).end(), true;
		}
		if (p === "/api/push/unsubscribe" && post) {
			const s = await read();
			subs = subs.filter((x) => x.endpoint !== s?.endpoint);
			save();
			return res.writeHead(204).end(), true;
		}
		if (p === "/api/push/test" && post) return json(req, res, await sendAll({ title: "log", body: "Notifications are on.", tag: "log", url: "/" })), true;
		return res.writeHead(404).end(), true;
	};

	// One line to every subscribed device (heal.mjs's restart notice); tag/topic: a newer one replaces one still waiting.
	const notify = (body, tag = "log") => sendAll({ title: "log", body, tag, url: "/" }, tag).catch((e) => console.log("push: notify failed", e.message));

	return { handle, todos, notify };
}
