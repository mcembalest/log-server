// Notes left on a shared page (share/functions/api/feedback.js) wait in a Workers KV namespace. Nothing polls them all day:
// startFeedback returns { tick, wake, stop }; wake(ms = 24 h) reads them now through the Cloudflare API (token: Keychain
// item cloudflare-api, read here and never logged) and again each `every` (5 min) until `ms` after the latest wake, then
// stops by itself. log.mjs wakes it after a share's sync, at startup when a sync was within 24 h, and tick()s it when a share
// panel opens. A tick sends each artifact's new notes as ONE third-person message into its thread (tell), appends them to
// log_state "feedback" (state.mjs) and deletes them from KV. Each note is also pushed onto the share's stack (sharing.mjs:
// the share's `pending`) until a sync clears it; the stack is not re-told. Names: a share may carry names {email: "Full Name"}; else the address stands alone.
// A note left through a key link has {from: <label>, via: "key"} and no email; line() shows the label.
import { execFile } from "node:child_process";
import { appendAll, getDoc } from "./state.mjs";
import { promisify } from "node:util";

const ACC = "1e3b5ee960fd520d0dc33dac07133878";
const sh = promisify(execFile);

export const line = (n, names = {}) => {
	// a key link's note (briefs/BRIEF-share-keys.md) carries the link's label, not an email
	const who = n.via === "key" ? `${n.from} (key link)` : names[n.email] ? `${names[n.email]} <${n.email}>` : n.email;
	const q = (n.block?.text ?? "").replace(/\s+/g, " ");
	return `[feedback · ${who} · on ${n.version} · "${q.length > 120 ? `${q.slice(0, 120)}…` : q}"] ${n.note}`;
};

// stack: sharing()'s handle (push, shares, touch).
export function startFeedback({ home, ns, tell, stack, every = 300_000, api: base = "https://api.cloudflare.com/client/v4", token, fetchImpl = fetch }) {
	let busy = false;
	const tok = async () => token ?? (await sh("security", ["find-generic-password", "-s", "cloudflare-api", "-w"])).stdout.trim();
	const api = async (method, path) => {
		const r = await fetchImpl(`${base}/accounts/${ACC}/storage/kv/namespaces/${ns}${path}`, { method, headers: { Authorization: `Bearer ${await tok()}` } });
		return r;
	};
	const names = async () => {
		try {
			return Object.assign({}, ...Object.values(getDoc("shares", {}, home)).map((s) => s.names ?? {}));
		} catch {
			return {};
		}
	};
	async function tick() {
		if (busy) return 0;
		busy = true;
		try {
			const l = await (await api("GET", "/keys?prefix=note:&limit=100")).json();
			if (!l.success) throw new Error(`kv list: ${JSON.stringify(l.errors)}`);
			const notes = [];
			for (const k of l.result) {
				const r = await api("GET", `/values/${encodeURIComponent(k.name)}`);
				if (!r.ok) continue;
				try {
					notes.push({ key: k.name, ...(await r.json()) });
				} catch {
					await api("DELETE", `/values/${encodeURIComponent(k.name)}`);
				}
			}
			const by = new Map();
			for (const n of notes) by.set(n.artifact, [...(by.get(n.artifact) ?? []), n]);
			const nm = await names();
			let sent = 0;
			for (const [art, list] of by) {
				if (!/^\d+$/.test(art)) continue;
				list.sort((a, b) => a.at - b.at);
				const depth = await stack?.push(art, list); // before the tell: a retry after a failed tell finds them already stacked
				const text = list.map((n, i) => (line(n, nm) + (typeof depth === "number" ? ` (stack: ${depth - list.length + i + 1})` : ""))).join("\n");
				await tell(Number(art), text);
				appendAll("feedback", list.map(({ key, ...n }) => ({ ...n, delivered: Date.now() })), home);
				for (const n of list) await api("DELETE", `/values/${encodeURIComponent(n.key)}`);
				sent += list.length;
			}
			return sent;
		} finally {
			busy = false;
		}
	}
	let timer = null;
	let until = 0;
	const poll = () => tick().catch((e) => console.log("feedback:", e.message));
	const stop = () => {
		clearInterval(timer);
		timer = null;
	};
	// Check now, then each `every` until `ms` after the latest wake.
	function wake(ms = 86_400_000) {
		until = Date.now() + ms;
		poll();
		if (timer) return;
		timer = setInterval(() => (Date.now() >= until ? stop() : poll()), every);
		timer.unref();
	}
	return { tick, wake, stop };
}
