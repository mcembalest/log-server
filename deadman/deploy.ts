// bun deadman/deploy.ts [--test]: deploys the off-mini dead-man check (worker.ts) through Cloudflare's API: a KV
// namespace for its state, the Worker with Log's VAPID key and the current push subscriptions as secrets, a cron every
// 5 minutes, and its workers.dev address, saved in log_state config deadman for server/watchdog.ts. Rerun it when a
// device subscribes, so the Worker pushes to it too. --test asks the Worker to push one line now.
// The beat token lives in the Keychain (log-deadman-token), never printed. API token: Keychain cloudflare-api.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keychainSet } from "../server/secrets.ts";
import { get, getDoc, set } from "../server/state.ts";
import { vapidKeys } from "../server/push.ts";

const NAME = "log-deadman";
const keychain = (s: string, a?: string) => {
	try {
		return execFileSync("/usr/bin/security", ["find-generic-password", "-s", s, ...(a ? ["-a", a] : []), "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
};
const CF = keychain("cloudflare-api");
const api = async (path: string, init: RequestInit = {}) => {
	const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: { authorization: `Bearer ${CF}`, ...((init.headers as Record<string, string>) ?? {}) } });
	const j = (await r.json().catch(() => ({}))) as { success?: boolean; result?: any; errors?: unknown };
	if (!j.success) throw new Error(`${init.method ?? "GET"} ${path}: ${JSON.stringify(j.errors ?? r.status)}`);
	return j.result;
};
// cf (JSON on stdout, optionally after a result_info: line) covers accounts and KV; cf 1.0 has no command for a Worker's
// multipart upload, cron schedules or workers.dev subdomain (cf deploy wants a cloudflare.config.ts project on Node), so those stay on api().
const cf = (...args: string[]) => {
	const out = execFileSync(process.env.CF_BIN ?? join(process.env.HOME ?? "", ".bun/bin/cf"), args, { encoding: "utf8", env: { ...process.env, CLOUDFLARE_API_TOKEN: CF }, stdio: ["ignore", "pipe", "inherit"] });
	return JSON.parse(out.replace(/^result_info:.*\n/, ""));
};
const json = (o: unknown) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(o) });

let token = keychain("log-deadman-token");
if (!token) (token = randomBytes(24).toString("base64url")), await keychainSet("log-deadman-token", token);

if (process.argv.includes("--test")) {
	const { url } = get("config", "deadman", {});
	console.log(await (await fetch(`${url}/test`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).text());
	process.exit(0);
}

const account = cf("accounts", "list")[0].id;
const spaces = cf("kv", "namespaces", "list", "--per-page", "100");
const ns = spaces.find((n: { title: string }) => n.title === NAME)?.id ?? cf("kv", "namespaces", "create", "--title", NAME).id;

const d = keychain("rexcel-vapid", "log");
if (!d) throw new Error("no VAPID key in the Keychain (rexcel-vapid): start the server once, it makes one");
const subs = getDoc("push", []);
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(join(import.meta.dirname, "worker.ts"), "utf8"));
const form = new FormData();
form.append("metadata", JSON.stringify({
	main_module: "worker.js",
	compatibility_date: "2026-11-01",
	bindings: [
		{ type: "kv_namespace", name: "STATE", namespace_id: ns },
		{ type: "secret_text", name: "TOKEN", text: token },
		{ type: "secret_text", name: "VAPID_D", text: d },
		{ type: "secret_text", name: "VAPID_PUB", text: Buffer.from(vapidKeys(d).publicKey).toString("base64url") },
		{ type: "secret_text", name: "SUBS", text: JSON.stringify(subs) },
	],
}));
form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
await api(`/accounts/${account}/workers/scripts/${NAME}`, { method: "PUT", body: form });
await api(`/accounts/${account}/workers/scripts/${NAME}/schedules`, { method: "PUT", ...json([{ cron: "*/5 * * * *" }]) });
await api(`/accounts/${account}/workers/scripts/${NAME}/subdomain`, { method: "POST", ...json({ enabled: true }) });
const sub = (await api(`/accounts/${account}/workers/subdomain`)).subdomain;
const url = `https://${NAME}.${sub}.workers.dev`;
set("config", "deadman", { url });
console.log(`deadman ok: ${url} (${subs.length} devices; cron every 5 min; beat token in Keychain log-deadman-token)`);
