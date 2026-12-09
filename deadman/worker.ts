// The dead-man check off the mini: the mini beats here every few minutes (server/watchdog.ts), and when beats stop for
// 15 minutes (power, a hang, a reboot waiting at FileVault's unlock) a cron here pushes the user's devices, then once more
// when beats come back. Web Push as server/push.ts does it (RFC 8292 VAPID, RFC 8291 aes128gcm), in WebCrypto.
//   POST /beat     Authorization: Bearer TOKEN    the mini is alive
//   GET  /status   Authorization: Bearer TOKEN    { last, told }
// Bindings (deadman/deploy.ts): KV STATE; secrets TOKEN, VAPID_D (P-256 private scalar), VAPID_PUB (raw public key),
// SUBS (the push subscriptions, JSON).
type Sub = { endpoint: string; keys: { p256dh: string; auth: string }; origin?: string };
type Env = { STATE: KVNamespace; TOKEN: string; VAPID_D: string; VAPID_PUB: string; SUBS: string };
const LATE = 15 * 60_000;

const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) o.set(x, i), (i += x.length); return o; };

const vapid = async (env: Env, endpoint: string, sub: string) => {
	const pub = unb64u(env.VAPID_PUB);
	const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)), d: env.VAPID_D }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const part = (o: object) => b64u(enc.encode(JSON.stringify(o)));
	const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })}`;
	const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
	return `vapid t=${unsigned}.${b64u(sig)}, k=${env.VAPID_PUB}`;
};
const hkdf = async (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number) => {
	const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
};
const encrypt = async (text: string, p256dh: string, auth: string) => {
	const ua = unb64u(p256dh);
	const server = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const as = new Uint8Array((await crypto.subtle.exportKey("raw", server.publicKey)) as ArrayBuffer);
	const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, server.privateKey, 256));
	const ikm = await hkdf(secret, unb64u(auth), cat(enc.encode("WebPush: info\0"), ua, as), 32);
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const cek = await crypto.subtle.importKey("raw", await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["encrypt"]);
	const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
	const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, cek, cat(enc.encode(text), new Uint8Array([2]))));
	const header = new Uint8Array(21);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, 4096);
	header[20] = as.length;
	return cat(header, as, body);
};
const pushAll = async (env: Env, body: string) => {
	const subs: Sub[] = JSON.parse(env.SUBS || "[]");
	await Promise.all(subs.map(async (s) => {
		const sub = /^https:\/\//.test(s.origin ?? "") ? s.origin! : "https://localhost";
		await fetch(s.endpoint, {
			method: "POST",
			headers: { authorization: await vapid(env, s.endpoint, sub), "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400", urgency: "high", topic: "deadman" },
			body: await encrypt(JSON.stringify({ title: "log", body, tag: "deadman", url: "/" }), s.keys.p256dh, s.keys.auth),
		}).catch(() => {});
	}));
};

const authed = (req: Request, env: Env) => req.headers.get("authorization") === `Bearer ${env.TOKEN}`;
export default {
	async fetch(req: Request, env: Env) {
		const url = new URL(req.url);
		if (!authed(req, env)) return new Response("no", { status: 401 });
		if (url.pathname === "/beat" && req.method === "POST") {
			const told = (await env.STATE.get("told")) === "1";
			const last = Number(await env.STATE.get("last")) || 0;
			await env.STATE.put("last", String(Date.now()));
			if (told) await env.STATE.put("told", "0"), await pushAll(env, `The Mac mini is back, after about ${Math.round((Date.now() - last) / 60_000)} minutes without a heartbeat.`);
			return new Response("ok");
		}
		if (url.pathname === "/status") return Response.json({ last: Number(await env.STATE.get("last")) || 0, told: (await env.STATE.get("told")) === "1" });
		if (url.pathname === "/test" && req.method === "POST") return await pushAll(env, "Heartbeat check: pushes from outside the mini reach you."), new Response("sent");
		return new Response("?", { status: 404 });
	},
	async scheduled(_: unknown, env: Env) {
		const last = Number(await env.STATE.get("last")) || 0;
		if (!last || Date.now() - last < LATE || (await env.STATE.get("told")) === "1") return;
		await env.STATE.put("told", "1");
		await pushAll(env, `The Mac mini hasn't sent a heartbeat for ${Math.round((Date.now() - last) / 60_000)} minutes: power, a hang, or a reboot waiting at the FileVault unlock screen.`);
	},
};
