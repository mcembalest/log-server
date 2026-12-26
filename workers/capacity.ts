// A budget is advisory. The shared CPU slot itself is enforced by claimWaiting.
// Admission pressure also accounts for free memory, disk space, and local provider quota state.
// Floors and the quota ceiling come from server/config.ts (workers.*); explicit opts, then LOG_* env, override them.
// Disk is also sensed as a trend (burn rate and time to exhaustion) so callers can see trouble coming; it never blocks.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { availableParallelism, freemem, homedir, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isGeminiWorkerModel } from "../harness/drivers.ts";
import { conf, SCHEMA } from "../server/config.ts";
import { lines } from "../server/state.ts";

export interface QuotaPressureEntry {
	reason: string;
	resetsAt?: number;
	utilization?: number;
}

export interface HostCapacity {
	cores: number;
	load1m: number;
	freeMiB: number;
	totalMiB: number;
	diskFreeMiB?: number;
	diskTotalMiB?: number;
	/** Free disk trend over the recent sample window; burnMiBPerMin > 0 means free space is shrinking. */
	diskTrend?: DiskTrend;
	workerThreads: number;
	thresholds: { minFreeMemMiB: number; minFreeDiskMiB: number; maxQuotaUtil?: number };
	pressure: {
		memory: boolean;
		disk: boolean;
		quotas: Record<string, QuotaPressureEntry>;
	};
}

export interface CapacityOptions {
	now?: number;
	diskPath?: string;
	freeMiB?: number;
	totalMiB?: number;
	diskFreeMiB?: number;
	diskTotalMiB?: number;
	minFreeMemMiB?: number;
	minFreeDiskMiB?: number;
	quotas?: Record<string, QuotaPressureEntry>;
}

export interface DiskTrend {
	burnMiBPerMin: number;
	/** Minutes until free disk reaches zero at the current burn rate (only while shrinking). */
	etaMinutes?: number;
	windowMin: number;
}

// A capacity setting from the home's config (or the default home's), falling back to its schema default if unreadable.
type CapacitySetting = "workers.minFreeMemMiB" | "workers.minFreeDiskMiB" | "workers.maxQuotaUtilPct";
function setting(p: CapacitySetting, read: () => number): number {
	try {
		return read();
	} catch {
		return SCHEMA[p].default;
	}
}

export function maxQuotaUtil(home?: string): number {
	return envNumber("LOG_MAX_QUOTA_UTILIZATION") ?? setting("workers.maxQuotaUtilPct", () => conf("workers.maxQuotaUtilPct", home)) / 100;
}

// Rolling free-disk samples per path. Samples closer than DISK_SAMPLE_GAP_MS are coalesced; older than the window drop.
const DISK_SAMPLE_GAP_MS = 5_000;
const DISK_WINDOW_MS = 30 * 60_000;
const DISK_MIN_SPAN_MS = 60_000;
const DISK_RING = 64;
const diskSamples = new Map<string, Array<{ at: number; freeMiB: number }>>();

export function sampleDisk(key: string, at: number, freeMiB: number): DiskTrend | undefined {
	let ring = diskSamples.get(key);
	if (!ring) diskSamples.set(key, (ring = []));
	const last = ring[ring.length - 1];
	if (last && at < last.at) ring.length = 0; // clock went backwards: start over
	if (last && at - last.at < DISK_SAMPLE_GAP_MS && ring.length > 1) ring[ring.length - 1] = { at, freeMiB };
	else ring.push({ at, freeMiB });
	while (ring.length > DISK_RING || (ring.length > 2 && at - ring[0].at > DISK_WINDOW_MS)) ring.shift();
	const first = ring[0];
	const span = at - first.at;
	if (ring.length < 2 || span < DISK_MIN_SPAN_MS) return undefined;
	const burn = ((first.freeMiB - freeMiB) / span) * 60_000;
	const burnMiBPerMin = Math.round(burn * 10) / 10;
	return {
		burnMiBPerMin,
		...(burn > 0 && { etaMinutes: Math.round(freeMiB / burn) }),
		windowMin: Math.round(span / 6_000) / 10,
	};
}

export function resetDiskSamples(): void {
	diskSamples.clear();
}

function envNumber(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return undefined;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

let darwinMemCache: { at: number; freeMiB: number } | undefined;

function readDarwinAvailableMiB(): number | undefined {
	const now = Date.now();
	if (darwinMemCache && now - darwinMemCache.at < 1000) return darwinMemCache.freeMiB;
	try {
		const r = spawnSync("vm_stat", [], { encoding: "utf8", timeout: 1000 });
		if (r.status !== 0 || !r.stdout) return undefined;
		const pageMatch = /page size of (\d+) bytes/.exec(r.stdout);
		const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
		let pages = 0;
		for (const label of ["Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"]) {
			const m = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(r.stdout);
			if (m) pages += Number(m[1]);
		}
		if (pages > 0) {
			const freeMiB = Math.floor((pages * pageSize) / 1048576);
			darwinMemCache = { at: now, freeMiB };
			return freeMiB;
		}
	} catch {}
	return undefined;
}

function readMemoryMiB(): { freeMiB: number; totalMiB: number } {
	const totalMiB = Math.floor(totalmem() / 1048576);
	if (process.platform === "linux") {
		try {
			const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
			if (m) return { freeMiB: Math.floor(Number(m[1]) / 1024), totalMiB };
		} catch {}
	}
	if (process.platform === "darwin") {
		const avail = readDarwinAvailableMiB();
		if (avail !== undefined) return { freeMiB: avail, totalMiB };
	}
	return { freeMiB: Math.floor(freemem() / 1048576), totalMiB };
}

function readDiskMiB(path: string): { diskFreeMiB?: number; diskTotalMiB?: number } {
	try {
		const s = statfsSync(path);
		return {
			diskFreeMiB: Math.floor((Number(s.bavail) * Number(s.bsize)) / 1048576),
			diskTotalMiB: Math.floor((Number(s.blocks) * Number(s.bsize)) / 1048576),
		};
	} catch {
		return {};
	}
}

export function readQuotaPressure(home?: string, now = Date.now()): Record<string, QuotaPressureEntry> {
	const active: Record<string, QuotaPressureEntry> = {};
	if (!home) return active;
	const maxUtil = maxQuotaUtil(home);

	if (existsSync(join(home, "log.sqlite"))) {
		try {
			const rows = lines("quota", home) as Array<Record<string, any>>;
			const latestByProvider = new Map<string, Record<string, any>>();
			for (const row of rows) {
				const provider = String(row.provider ?? (row.plan === "pro" || row.plan === "ai-pro" ? "google" : "")).toLowerCase();
				if (!provider) continue;
				const prev = latestByProvider.get(provider);
				if (!prev || Number(row.at ?? 0) >= Number(prev.at ?? 0)) latestByProvider.set(provider, row);
			}
			for (const [provider, row] of latestByProvider) {
				const resetsAt = typeof row.resetsAt === "number" ? row.resetsAt : undefined;
				const expired = resetsAt !== undefined && resetsAt <= now;
				if (expired) continue;
				if (row.kind === "exhausted" || row.kind === "pressure") {
					const util = typeof row.utilization === "number" ? row.utilization : undefined;
					if (row.kind === "pressure" && util !== undefined && util < maxUtil) continue;
					const reason = String(row.reason ?? (row.kind === "exhausted" ? "quota exhausted" : `${Math.round((util ?? 1) * 100)}% used`));
					active[provider] = { reason, ...(resetsAt !== undefined && { resetsAt }), ...(util !== undefined && { utilization: util }) };
				}
			}
		} catch {}
	}

	const telemetryPath = join(home, "telemetry.sqlite");
	if (!active.anthropic && existsSync(telemetryPath)) {
		try {
			const db = new DatabaseSync(telemetryPath, { readOnly: true });
			try {
				const q = db
					.prepare(`SELECT started_us / 1000.0 AS at, attributes AS a FROM telemetry_spans WHERE attributes LIKE '%"quota.%' ORDER BY started_us DESC LIMIT 1`)
					.get() as { at: number; a: string } | undefined;
				if (q?.a) {
					const attrs = JSON.parse(q.a) as Record<string, any>;
					const overageInUse = String(attrs["quota.unified.overage.in.use"]) === "true";
					for (const win of ["5h", "7d"]) {
						const status = attrs[`quota.unified.${win}.status`];
						const util = typeof attrs[`quota.unified.${win}.utilization`] === "number" ? attrs[`quota.unified.${win}.utilization`] : undefined;
						const resetSec = attrs[`quota.unified.${win}.reset`];
						const resetsAt = typeof resetSec === "number" ? resetSec * 1000 : undefined;
						if (resetsAt !== undefined && resetsAt <= now) continue;
						if (status === "rejected" && !overageInUse) {
							active.anthropic = { reason: `${win} window rejected`, ...(resetsAt !== undefined && { resetsAt }), ...(util !== undefined && { utilization: util }) };
							break;
						}
						if (util !== undefined && util >= maxUtil && !overageInUse) {
							active.anthropic = { reason: `${win} window at ${Math.round(util * 100)}%`, ...(resetsAt !== undefined && { resetsAt }), utilization: util };
							break;
						}
					}
				}
			} finally {
				db.close();
			}
		} catch {}
	}

	return active;
}

export function threadBudget(cores: number, load: number, freeMiB?: number, minFreeMemMiB?: number) {
	// Leave room for the server and UI. Load includes other processes on the host.
	let threads = Math.max(1, Math.min(Math.floor(cores / 2), cores - 1 - Math.ceil(load)));
	if (freeMiB !== undefined && minFreeMemMiB !== undefined && minFreeMemMiB > 0) {
		if (freeMiB < minFreeMemMiB) return 1;
		if (freeMiB < minFreeMemMiB * 2) threads = Math.max(1, Math.floor(threads / 2));
	}
	return threads;
}

export function hostCapacity(home?: string, opts: CapacityOptions = {}): HostCapacity {
	const cores = availableParallelism();
	const load = loadavg()[0];
	const mem = readMemoryMiB();
	const freeMiB = opts.freeMiB ?? mem.freeMiB;
	const totalMiB = opts.totalMiB ?? mem.totalMiB;
	const diskPath = opts.diskPath ?? home ?? process.cwd();
	const disk = opts.diskFreeMiB !== undefined ? { diskFreeMiB: opts.diskFreeMiB, diskTotalMiB: opts.diskTotalMiB } : readDiskMiB(diskPath);
	const minFreeMemMiB = opts.minFreeMemMiB ?? envNumber("LOG_MIN_FREE_MEM_MIB") ?? setting("workers.minFreeMemMiB", () => conf("workers.minFreeMemMiB", home));
	const minFreeDiskMiB = opts.minFreeDiskMiB ?? envNumber("LOG_MIN_FREE_DISK_MIB") ?? setting("workers.minFreeDiskMiB", () => conf("workers.minFreeDiskMiB", home));
	const quotaUtil = maxQuotaUtil(home);
	const quotas = opts.quotas ?? readQuotaPressure(home, opts.now);
	const diskTrend = disk.diskFreeMiB !== undefined ? sampleDisk(diskPath, opts.now ?? Date.now(), disk.diskFreeMiB) : undefined;
	return {
		cores,
		load1m: Math.round(load * 100) / 100,
		freeMiB,
		totalMiB,
		...(disk.diskFreeMiB !== undefined && { diskFreeMiB: disk.diskFreeMiB }),
		...(disk.diskTotalMiB !== undefined && { diskTotalMiB: disk.diskTotalMiB }),
		...(diskTrend && { diskTrend }),
		workerThreads: threadBudget(cores, load, freeMiB, minFreeMemMiB),
		thresholds: { minFreeMemMiB, minFreeDiskMiB, maxQuotaUtil: quotaUtil },
		pressure: {
			memory: freeMiB < minFreeMemMiB,
			disk: disk.diskFreeMiB !== undefined && disk.diskFreeMiB < minFreeDiskMiB,
			quotas,
		},
	};
}

export function providerOfJob(job: { kind?: string; model?: string }): string | undefined {
	if (job.kind !== "agent") return undefined;
	return isGeminiWorkerModel(job.model) ? "google" : "anthropic";
}

export function admissionBlockers(
	job: { kind?: string; heavy?: boolean; contained?: unknown; model?: string; checkpoint?: unknown; publish?: unknown },
	cap: HostCapacity,
): string[] {
	const blockers: string[] = [];
	if (cap.pressure.memory && (job.heavy || job.contained)) {
		blockers.push(`Waiting for memory (${cap.freeMiB} MiB free < ${cap.thresholds.minFreeMemMiB} MiB)`);
	}
	if (cap.pressure.disk && (job.heavy || job.contained || job.checkpoint || job.publish)) {
		blockers.push(`Waiting for disk space (${cap.diskFreeMiB} MiB free < ${cap.thresholds.minFreeDiskMiB} MiB)`);
	}
	const provider = providerOfJob(job);
	if (provider) {
		const hit = cap.pressure.quotas[provider] ?? (provider === "google" ? cap.pressure.quotas.agy : undefined);
		if (hit) {
			const until = hit.resetsAt ? `, resets ${new Date(hit.resetsAt).toISOString()}` : "";
			blockers.push(`Waiting for ${provider} model quota (${hit.reason}${until})`);
		}
	}
	return blockers;
}

// Split a shell command line into simple-command token arrays without matching inside quotes.
function splitShellCommands(command: string): string[][] {
	const segments: string[][] = [];
	let cur: string[] = [];
	let tok = "";
	let inTok = false;
	let quote: "'" | '"' | null = null;
	const pushTok = () => {
		if (inTok) {
			cur.push(tok);
			tok = "";
			inTok = false;
		}
	};
	const pushSeg = () => {
		pushTok();
		if (cur.length) {
			segments.push(cur);
			cur = [];
		}
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			else tok += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\" && i + 1 < command.length && ['"', "\\", "$", "`", "\n"].includes(command[i + 1])) tok += command[++i];
			else tok += ch;
			continue;
		}
		if (ch === "#" && !inTok) {
			while (i < command.length && command[i] !== "\n") i++;
			pushSeg();
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inTok = true;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			inTok = true;
			const next = command[++i];
			if (next !== "\n") tok += next;
			continue;
		}
		if (ch === "\n" || ch === ";") {
			pushSeg();
			continue;
		}
		if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
			pushSeg();
			i++;
			continue;
		}
		if (ch === "|") {
			pushSeg();
			continue;
		}
		if (/\s/.test(ch)) {
			pushTok();
			continue;
		}
		inTok = true;
		tok += ch;
	}
	pushSeg();
	return segments;
}

const ENV_ASSIGN = /^[A-Za-z_]\w*=/;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const ENCODERS = new Set(["HandBrakeCLI", "x265", "x264", "svt-av1", "SvtAv1EncApp", "rav1e"]);

type WrapperSpec = { valueFlags?: string[]; bailFlags?: string[]; envAssign?: boolean; skipPositional?: number; listFlag?: string[] };
const WRAPPERS: Record<string, WrapperSpec> = {
	env: { valueFlags: ["-u", "-C", "-P", "-S"], envAssign: true },
	nice: { valueFlags: ["-n", "--adjustment"] },
	nohup: {},
	command: { bailFlags: ["-v", "-V"] },
	exec: { valueFlags: ["-a"] },
	time: {},
	caffeinate: { valueFlags: ["-t", "-w"] },
	ionice: { valueFlags: ["-c", "-n"] },
	stdbuf: { valueFlags: ["-i", "-o", "-e"] },
	taskset: { listFlag: ["-c", "--cpu-list"], skipPositional: 1 },
	timeout: { valueFlags: ["-k", "-s", "--signal", "--kill-after"], skipPositional: 1 },
	gtimeout: { valueFlags: ["-k", "-s", "--signal", "--kill-after"], skipPositional: 1 },
	sudo: { valueFlags: ["-u", "-g", "-C"] },
};

function unwrapPrefix(tokens: string[]): string[] | undefined {
	let i = 0;
	for (let depth = 0; depth < 16 && i < tokens.length; depth++) {
		while (i < tokens.length && ENV_ASSIGN.test(tokens[i])) i++;
		if (i >= tokens.length) return undefined;
		const spec = WRAPPERS[tokens[i].split("/").pop() ?? ""];
		if (!spec) break;
		i++;
		let sawList = false;
		while (i < tokens.length) {
			const t = tokens[i];
			if (t === "--") {
				i++;
				break;
			}
			if (spec.bailFlags?.includes(t)) return undefined;
			if (spec.listFlag?.includes(t)) {
				i += 2;
				sawList = true;
				continue;
			}
			if (spec.valueFlags?.includes(t)) {
				i += 2;
				continue;
			}
			if (t.startsWith("-") || (spec.envAssign && ENV_ASSIGN.test(t))) {
				i++;
				continue;
			}
			break;
		}
		if (spec.skipPositional && !sawList) i += spec.skipPositional;
	}
	return i < tokens.length ? tokens.slice(i) : undefined;
}

function shellInnerCommand(args: string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t === "--") return undefined;
		if (t === "-o" || t === "+o") {
			i++;
			continue;
		}
		if (t === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) return args[i + 1];
		if (!t.startsWith("-") && !t.startsWith("+")) return undefined;
	}
	return undefined;
}

// Match direct and transparently wrapped heavy commands (env, nice, caffeinate, timeout, sh -c, pipelines).
// Never infer compute work from quoted text inside echo/printf/probes or agent prompts.
export function computeCommand(command: string, depth = 0): boolean {
	if (depth > 3) return false;
	for (const seg of splitShellCommands(command)) {
		const unwrapped = unwrapPrefix(seg);
		if (!unwrapped?.length) continue;
		const [bin, ...args] = unwrapped;
		const name = bin.split("/").pop() ?? "";
		if (SHELLS.has(name)) {
			const inner = shellInnerCommand(args);
			if (inner && computeCommand(inner, depth + 1)) return true;
			continue;
		}
		if (["-h", "--help", "-version", "--version"].includes(args[0])) continue;
		if (name === "ffmpeg" && args.includes("-i") && !args.some((x, i) => x === "copy" && ["-c", "-codec", "-c:v", "-vcodec"].includes(args[i - 1]))) return true;
		if (name === "blender" && args.some((x) => ["-a", "--render-anim", "-f", "--render-frame"].includes(x))) return true;
		if (name === "reel" && args[0] === "render") return true;
		if (ENCODERS.has(name)) return true;
	}
	return false;
}

export function workerPath(
	currentPath = process.env.PATH,
	opts: { home?: string; platform?: NodeJS.Platform; dirExists?: (p: string) => boolean } = {},
): string {
	const home = opts.home ?? process.env.HOME ?? homedir();
	const platform = opts.platform ?? process.platform;
	const dirExists = opts.dirExists ?? existsSync;
	const parts = (currentPath ?? "").split(":").filter(Boolean);
	const seen = new Set(parts);
	const candidates = [
		join(home, ".bun", "bin"),
		join(home, ".local", "bin"),
		...(platform === "darwin"
			? [
					join(home, "Library", "Application Support", "com.superlogical.rex", "RexServer", "Versions", "Current", "Rex Server.app", "Contents", "MacOS"),
					"/opt/homebrew/bin",
				]
			: []),
		"/usr/local/bin",
	];
	for (const dir of candidates) {
		if (!seen.has(dir) && dirExists(dir)) {
			parts.push(dir);
			seen.add(dir);
		}
	}
	return parts.join(":");
}

export function shellEnvironment(base: NodeJS.ProcessEnv, job: { from?: string; heavy?: boolean }, budget?: number) {
	const env = { ...base };
	if (env.PATH !== undefined) env.PATH = workerPath(env.PATH, { home: env.HOME });
	// A queued job can be started by a different thread or by the server tick.
	if (job.from) env.REXCEL_THREAD = job.from;
	else delete env.REXCEL_THREAD;
	if (job.heavy) {
		const limit = String(budget ?? hostCapacity().workerThreads);
		env.LOG_JOB_THREADS = limit;
		for (const name of ["OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"]) env[name] ??= limit;
	}
	return env;
}
