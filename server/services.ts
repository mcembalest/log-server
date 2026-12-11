// GET /api/services: Log's background services, live and read-only. Each launchd agent (local.log.*) with its
// state, pid, launchd's run count, last exit, the ports its process tree listens on and its health; the tailnet
// routes (tailscale serve); the edges between them, each with its evidence; the last deploys; and the requests this
// server heard per caller per minute (hear(), kept in memory for a day). A sampler appends each change (a service up,
// down, restarted, healthy or not) to ~/.log/services.jsonl, so the explorer can draw a service's history.
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const PREFIX = "local.log."; // launchd labels of Log's agents
const run = promisify(execFile);
const HOME = process.env.HOME ?? "";
const AGENTS = join(HOME, "Library/LaunchAgents");
const out = async (cmd: string, args: string[]) => (await run(cmd, args, { timeout: 5000, maxBuffer: 8 << 20 }).catch((e) => e))?.stdout ?? "";

// Health: the HTTP each one answers, when it has one (the rest show up/down from launchd alone).
const HEALTH: Record<string, string> = {
	"log.server": "http://127.0.0.1:4747/api/health",
	"rune-www": "http://127.0.0.1:2720/",
	"comma-marimo": "http://127.0.0.1:2718/comma/",
	"lambda-desk-api": "http://127.0.0.1:2721/",
};

// Who calls whom. Each edge carries the line that makes it so (UI.md Diagrams 5).
export const EDGES = [
	{ from: "tailnet", to: "log.server", label: "/", evidence: "tailscale serve: https://mini… / → 127.0.0.1:4747" },
	{ from: "tailnet", to: "rune-www", label: ":8445", evidence: "tailscale serve: :8445 → 127.0.0.1:2720" },
	{ from: "tailnet", to: "comma-marimo", label: ":8444/comma", evidence: "tailscale serve: :8444 → 127.0.0.1:2718" },
	{ from: "rune-www", to: "log.server", label: "/context/api", evidence: "~/Workers/rune/serve.ts#fetch (GET-only to :4747)" },
	{ from: "rune-www", to: "lambda-desk-api", label: "/lambda/api", evidence: "~/Workers/rune/serve.ts#fetch (to :2721)" },
	{ from: "rune-motion-export", to: "log.server", label: "titles", evidence: "~/Workers/rune/motion/export.ts (/api/artifacts, /api/rooms)" },
	{ from: "rune-motion-export", to: "rune-www", label: "events.json", evidence: "export.ts writes www/motion/events.json, which serve.ts serves" },
	{ from: "log.watchdog", to: "log.server", label: "/api/health", evidence: "server/watchdog.ts (every 60 s)" },
	{ from: "log.watchdog", to: "deadman", label: "beat", evidence: "server/watchdog.ts#beat (Cloudflare Worker, deadman/)" },
	{ from: "log.engine", to: "log.server", label: "job records", evidence: "workers/engine.lua writes ~/.rexcel/jobs; the rexcel daemon hears them" },
	{ from: "log.server", to: "R2", label: "daily backup", evidence: "server/backup.ts#resticDaily (log.ts runBackup)" },
];

// Requests heard, per caller per minute: rune-www's proxy sends accept: application/json; the watchdog asks /api/health.
const heard = new Map<string, Map<number, number>>();
const callerOf = (req: any) => {
	const h = req.headers ?? {};
	const ua = String(h["user-agent"] ?? "");
	const path = String(req.url ?? "");
	if (h["tailscale-user-login"] || h["x-forwarded-for"]) return "tailnet";
	if (/^Bun\//.test(ua)) {
		if (path.startsWith("/api/health")) return "log.watchdog";
		if (h.accept === "application/json") return "rune-www";
		if (/^\/api\/(artifacts|rooms)\b/.test(path)) return "rune-motion-export";
		return "a local script";
	}
	if (/curl\//.test(ua)) return "a local script";
	return "this mac's browser";
};
let sampling = false;
export const hear = (req: any, home: string) => {
	if (!sampling) sampling = !!sample(home).unref();
	const who = callerOf(req);
	const m = Math.floor(Date.now() / 60_000);
	const by = heard.get(who) ?? heard.set(who, new Map()).get(who)!;
	by.set(m, (by.get(m) ?? 0) + 1);
	if (by.size > 1500) for (const k of [...by.keys()].slice(0, by.size - 1440)) by.delete(k);
};

type Service = { name: string; label: string; state: string; pid?: number; runs?: number; lastExit?: string; keepAlive: boolean; interval?: number; program: string; ports: number[]; upS?: number; log?: { path: string; at: number; size: number }; health?: { url: string; ok: boolean; ms: number } };

const field = (s: string, k: string) => s.match(new RegExp(`^\\t${k} = (.*)$`, "m"))?.[1]?.trim();

async function snapshot(): Promise<Service[]> {
	const uid = String(process.getuid?.() ?? "");
	const files = existsSync(AGENTS) ? readdirSync(AGENTS).filter((f) => f.startsWith(PREFIX) && f.endsWith(".plist")) : [];
	const [listen, ps] = await Promise.all([out("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]), out("/bin/ps", ["-A", "-o", "pid=,ppid=,etime="])]);
	const ports = new Map<number, number[]>();
	let pid = 0;
	for (const l of listen.split("\n")) {
		if (l[0] === "p") pid = Number(l.slice(1));
		else if (l[0] === "n") {
			const p = Number(l.match(/:(\d+)$/)?.[1]);
			if (p && !(ports.get(pid) ?? []).includes(p)) ports.set(pid, [...(ports.get(pid) ?? []), p]);
		}
	}
	const kids = new Map<number, number[]>();
	const etime = new Map<number, number>();
	for (const l of ps.trim().split("\n")) {
		const [a, b, e] = l.trim().split(/\s+/);
		kids.set(Number(b), [...(kids.get(Number(b)) ?? []), Number(a)]);
		const [d, hms] = e.includes("-") ? e.split("-") : ["0", e];
		const t = hms.split(":").map(Number).reverse();
		etime.set(Number(a), Number(d) * 86400 + (t[0] ?? 0) + (t[1] ?? 0) * 60 + (t[2] ?? 0) * 3600);
	}
	const tree = (p: number): number[] => [p, ...(kids.get(p) ?? []).flatMap(tree)];
	return Promise.all(
		files.map(async (f) => {
			const label = f.replace(/\.plist$/, "");
			const name = label.slice(PREFIX.length);
			const plist = JSON.parse((await out("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(AGENTS, f)])) || "{}");
			const p = await out("/bin/launchctl", ["print", `gui/${uid}/${label}`]);
			const pid = Number(field(p, "pid")) || undefined;
			const args: string[] = plist.ProgramArguments ?? [];
			const logPath = plist.StandardErrorPath ?? plist.StandardOutPath;
			const st = logPath && existsSync(logPath) ? statSync(logPath) : undefined;
			const s: Service = {
				name,
				label,
				state: p ? (field(p, "state") ?? "unknown") : "not loaded",
				pid,
				runs: Number(field(p, "runs")) || undefined,
				lastExit: field(p, "last exit code"),
				keepAlive: !!plist.KeepAlive,
				interval: plist.StartInterval,
				program: args.map((a) => a.replace(HOME, "~")).filter((a) => !a.startsWith("-") && !a.includes("/bin/")).slice(0, 2).join(" ") || (args[0] ?? ""),
				ports: pid ? [...new Set(tree(pid).flatMap((q) => ports.get(q) ?? []))].sort((a, b) => a - b) : [],
				upS: pid ? etime.get(pid) : undefined,
				...(st && { log: { path: logPath.replace(HOME, "~"), at: st.mtimeMs, size: st.size } }),
			};
			const url = HEALTH[name];
			if (url) {
				const t = performance.now();
				const ok = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" })
					.then((r) => r.status < 500)
					.catch(() => false);
				s.health = { url, ok, ms: Math.round(performance.now() - t) };
			}
			return s;
		}),
	);
}

async function routes() {
	const ts = ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"].find(existsSync);
	if (!ts) return [];
	const s = await out(ts, ["serve", "status"]);
	const r: { from: string; to: string }[] = [];
	let host = "";
	for (const l of s.split("\n")) {
		const h = l.match(/^(https:\/\/\S+)/);
		if (h) host = h[1];
		const p = l.match(/\|-- (\S+)\s+proxy (\S+)/);
		if (p && host) r.push({ from: host.replace(/^https:\/\/[^.:]+[^:]*/, "") + p[1], to: p[2] });
	}
	return r;
}

const deploys = (home: string) => {
	const f = join(home, "live-deploy.log");
	if (!existsSync(f)) return [];
	return readFileSync(f, "utf8")
		.trim()
		.split("\n")
		.slice(-20)
		.map((l) => ({ at: Date.parse(l.slice(0, 24)), line: l.slice(25) }))
		.filter((d) => d.at);
};

let cache: { at: number; v: Promise<any> } | undefined;
export const services = (home: string) => {
	if (cache && Date.now() - cache.at < 5000) return cache.v;
	const v = (async () => {
		const [list, tail] = await Promise.all([snapshot(), routes()]);
		const since = Math.floor(Date.now() / 60_000) - 60;
		const requests = Object.fromEntries([...heard].map(([who, by]) => [who, [...by].filter(([m]) => m >= since).reduce((a, [, n]) => a + n, 0)]));
		const all = history(home, Date.now() - 7 * 86400_000);
		const dayAgo = Date.now() - 86400_000;
		const bins: Record<string, [number, number][]> = {};
		for (const e of all) if (e.what === "requests" && e.at >= dayAgo) (bins[e.name] ??= []).push([e.at, e.n]);
		for (const [who, by] of heard) for (const [m, n] of by) if (m * 60_000 >= flushed) (bins[who] ??= []).push([m * 60_000, n]);
		return { at: Date.now(), services: list, routes: tail, edges: EDGES, deploys: deploys(home), requestsLastHour: requests, requests: bins, history: all.filter((e) => e.what !== "requests") };
	})();
	cache = { at: Date.now(), v };
	return v;
};

// The journal: one line per change, { at, name, what: up|down|restart|healthy|unhealthy, pid?, runs?, exit? }, and
// per caller per 15 minutes, { at, name, what: requests, n }.
const journal = (home: string) => join(home, "services.jsonl");
export const history = (home: string, since: number) => {
	const f = journal(home);
	if (!existsSync(f)) return [];
	return readFileSync(f, "utf8")
		.trim()
		.split("\n")
		.flatMap((l) => {
			try {
				const e = JSON.parse(l);
				return e.at >= since ? [e] : [];
			} catch {
				return [];
			}
		});
};
const BIN = 15 * 60_000;
let flushed = Math.floor(Date.now() / BIN) * BIN; // requests before this are in the journal (or were before this process)
export const sample = (home: string) => {
	let last = new Map<string, { pid?: number; runs?: number; ok?: boolean; up: boolean }>();
	for (const e of history(home, 0)) if (e.what !== "requests") last.set(e.name, { pid: e.pid, runs: e.runs, ok: e.ok, up: e.what !== "down" });
	const tick = async () => {
		const list = await snapshot().catch(() => []);
		const now = Date.now();
		// Requests heard, one line per caller per finished 15 minutes, so a restart keeps the day's activity.
		const bin = Math.floor(now / BIN) * BIN;
		if (bin > flushed) {
			for (const [who, by] of heard) {
				const per = new Map<number, number>();
				for (const [m, n] of by) if (m * 60_000 >= flushed && m * 60_000 < bin) per.set(Math.floor((m * 60_000) / BIN) * BIN, (per.get(Math.floor((m * 60_000) / BIN) * BIN) ?? 0) + n);
				for (const [at, n] of per) appendFileSync(journal(home), JSON.stringify({ at, name: who, what: "requests", n }) + "\n");
			}
			flushed = bin;
		}
		const next = new Map(last);
		for (const s of list) {
			const was = last.get(s.name);
			const up = s.state === "running" || !!s.interval;
			const ok = s.health?.ok;
			const e = (what: string) => appendFileSync(journal(home), JSON.stringify({ at: now, name: s.name, what, pid: s.pid, runs: s.runs, exit: s.lastExit, ...(ok !== undefined && { ok }) }) + "\n");
			if (!was) e(up ? "up" : "down");
			else if (up && !was.up) e("up");
			else if (!up && was.up) e("down");
			else if (up && was.pid && s.pid && was.pid !== s.pid && !s.interval) e("restart");
			else if (ok !== undefined && was.ok !== undefined && ok !== was.ok) e(ok ? "healthy" : "unhealthy");
			next.set(s.name, { pid: s.pid ?? was?.pid, runs: s.runs, ok, up });
		}
		last = next;
	};
	tick();
	return setInterval(tick, 60_000);
};
