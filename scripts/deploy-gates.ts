// Pre-promotion gates and release verification for scripts/deploy.ts:
// - rebuild-installation.sh rehearsal (ensuring installation remains unmodified public Log + private overlay)
// - polite grace wait for active conversation turns before swap/restart (system.deployDrainSec); worker jobs run
//   under log.engine (Rex), a separate durable process, so they never hold a log.server deploy unless strictDrain
// - isolated canary boot on ephemeral ports + disposable home
// - strict dual-SHA (release.sha + release.upstreamSha), frontend/runtime asset, and affected-behavior checks
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checked, SCHEMA } from "../server/config.ts";
import { readActiveSettings, type ReleaseManifest } from "../server/release.ts";

const BUN = process.execPath;
const HARD_GIT = [
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "diff.external=",
	"-c", "core.pager=cat",
	"-c", "submodule.recurse=false",
	"-c", "core.attributesFile=/dev/null",
	"-c", "diff.ignoreSubmodules=all",
	"-c", "protocol.file.allow=never",
	"-c", "core.sshCommand=false",
	"-c", "log.showSignature=false",
];

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", [...HARD_GIT, "-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();

const pidAlive = (pid: number): boolean => {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: unknown) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
};

export interface GatePaths {
	repo: string;
	home: string;
}

export type BehaviorCheck = (
	baseUrl: string,
	manifest: ReleaseManifest,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

const allocFreePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const srv = createServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});

export const rehearseInstallationRebuild = (
	p: GatePaths,
	sha: string,
	opts?: { timeoutMs?: number; upstreamRepo?: string },
): { ok: true; skipped?: boolean; output?: string } | { ok: false; reason: string } => {
	if (process.env.LOG_SKIP_REHEARSE_REBUILD === "1") return { ok: true, skipped: true };
	const script = join(p.repo, "scripts", "rebuild-installation.sh");
	if (!existsSync(script)) return { ok: true, skipped: true };
	const inCommit = git(p.repo, "ls-tree", "--name-only", sha, "--", "scripts/rebuild-installation.sh");
	if (!inCommit) return { ok: true, skipped: true };
	const env: Record<string, string | undefined> = {
		...process.env,
		LOG_REBUILD_REV: sha,
		...(opts?.upstreamRepo ? { LOG_REBUILD_UPSTREAM: opts.upstreamRepo } : {}),
	};
	const r = spawnSync("bash", [script], {
		cwd: p.repo,
		encoding: "utf8",
		env,
		timeout: opts?.timeoutMs ?? 600_000,
		maxBuffer: 1 << 26,
	});
	if (r.error) {
		return { ok: false, reason: `rebuild-installation rehearsal error: ${r.error.message}` };
	}
	if (r.status !== 0) {
		const tail = (r.stderr || r.stdout || "").trim().split("\n").slice(-8).join(" | ");
		return {
			ok: false,
			reason: `rebuild-installation rehearsal exited ${r.status}${tail ? `: ${tail.slice(0, 320)}` : ""}`,
		};
	}
	return { ok: true, output: (r.stdout || "").trim() };
};

export interface ActiveWorkSnapshot {
	activeSubmissions: { id: number; conversationId: number; status: string }[];
	activeJobs: { id: string; name: string; pid?: number }[];
}

export const readActiveWork = (home: string, opts?: { ignoreSubmissionIds?: number[] }): ActiveWorkSnapshot => {
	const ignore = new Set(opts?.ignoreSubmissionIds ?? []);
	const activeSubmissions: ActiveWorkSnapshot["activeSubmissions"] = [];
	const jobsById = new Map<string, { id: string; name: string; pid?: number }>();
	const dbPath = join(home, "log.sqlite");
	if (existsSync(dbPath)) {
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
			const hasSubs = db
				.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'submissions'")
				.get();
			if (hasSubs) {
				const rows = db
					.prepare("SELECT id, conversation_id, status FROM submissions WHERE status IN ('queued', 'placed') ORDER BY id")
					.all() as { id: number; conversation_id: number; status: string }[];
				for (const r of rows) {
					if (!ignore.has(r.id)) {
						activeSubmissions.push({ id: r.id, conversationId: r.conversation_id, status: r.status });
					}
				}
			}
			const hasRuns = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get();
			if (hasRuns) {
				const rows = db
					.prepare("SELECT id, record FROM runs WHERE status = 'running'")
					.all() as { id: string; record: string }[];
				for (const r of rows) {
					let name = r.id;
					let pid: number | undefined;
					try {
						const parsed = JSON.parse(r.record) as { name?: string; pid?: number; child?: number };
						if (typeof parsed.name === "string" && parsed.name) name = parsed.name;
						if (typeof parsed.pid === "number") pid = parsed.pid;
						else if (typeof parsed.child === "number") pid = parsed.child;
					} catch {}
					if (pid === undefined || pidAlive(pid)) {
						jobsById.set(r.id, { id: r.id, name, ...(pid !== undefined ? { pid } : {}) });
					}
				}
			}
		} catch {
			// Best-effort read if DB schema is minimal or transiently busy.
		} finally {
			try {
				db?.close();
			} catch {}
		}
	}
	const jobsDir = join(home, "jobs");
	if (existsSync(jobsDir)) {
		try {
			for (const entry of readdirSync(jobsDir)) {
				if (!entry.endsWith(".json")) continue;
				try {
					const raw = JSON.parse(readFileSync(join(jobsDir, entry), "utf8")) as {
						id?: string;
						name?: string;
						outcome?: string;
						pid?: number;
						child?: number;
					};
					if (raw.outcome !== "running") continue;
					const id = raw.id || entry.slice(0, -5);
					const pid = typeof raw.pid === "number" ? raw.pid : typeof raw.child === "number" ? raw.child : undefined;
					if (pid === undefined || pidAlive(pid)) {
						jobsById.set(id, { id, name: raw.name || id, ...(pid !== undefined ? { pid } : {}) });
					}
				} catch {}
			}
		} catch {}
	}
	return { activeSubmissions, activeJobs: [...jobsById.values()] };
};

// A deploy policy setting from the home's active config generation, or its schema default: config.ts's conf() for the
// deploy path, read-only (readActiveSettings) so a deploy never opens or migrates the live log.sqlite for writing.
export type DeploySetting = "system.deployDrainSec" | "system.keepReleases";
export const conf = (path: DeploySetting, home: string): number => {
	const v = readActiveSettings(home, 500).set[path];
	if (v === undefined) return SCHEMA[path].default;
	try {
		return checked(path, v) as number;
	} catch {
		return SCHEMA[path].default;
	}
};

const describeWork = (snap: ActiveWorkSnapshot, jobs = true): string => {
	const parts: string[] = [];
	if (snap.activeSubmissions.length > 0) {
		parts.push(
			`${snap.activeSubmissions.length} active conversation submission(s) [${snap.activeSubmissions
				.slice(0, 5)
				.map((s) => `${s.id}@c${s.conversationId}:${s.status}`)
				.join(", ")}]`,
		);
	}
	if (jobs && snap.activeJobs.length > 0) {
		parts.push(
			`${snap.activeJobs.length} active job(s) [${snap.activeJobs
				.slice(0, 5)
				.map((j) => `${j.name}(${j.id})`)
				.join(", ")}]`,
		);
	}
	return parts.join("; ");
};

export type DrainOutcome =
	| { ok: true; waitedMs: number; graceExpired: boolean; pendingSubmissions: number; activeJobs: number; detail?: string }
	| { ok: false; reason: string; activeSubmissions: number; activeJobs: number };

// Polite by default: wait up to the grace period (timeoutMs, else LOG_DRAIN_TIMEOUT_MS, else system.deployDrainSec)
// for active conversation submissions so quick turns finish, then proceed; pi-durable resumes whatever is still
// running after restart. Running worker jobs belong to log.engine and are reported, never waited on.
// strictDrain restores the old wall: wait for submissions and jobs, and refuse on timeout.
export const drainActiveWork = async (
	home: string,
	opts?: { timeoutMs?: number; pollMs?: number; ignoreSubmissionIds?: number[]; strictDrain?: boolean },
): Promise<DrainOutcome> => {
	const timeoutMs = opts?.timeoutMs ?? (Number(process.env.LOG_DRAIN_TIMEOUT_MS) || conf("system.deployDrainSec", home) * 1000);
	const pollMs = opts?.pollMs ?? 150;
	const strict = opts?.strictDrain === true;
	const start = Date.now();
	const deadline = start + timeoutMs;
	const read = () => readActiveWork(home, { ignoreSubmissionIds: opts?.ignoreSubmissionIds });
	const busy = (s: ActiveWorkSnapshot) => s.activeSubmissions.length > 0 || (strict && s.activeJobs.length > 0);
	let snap = read();
	while (busy(snap)) {
		if (Date.now() >= deadline) {
			if (!strict) {
				return {
					ok: true,
					waitedMs: Date.now() - start,
					graceExpired: true,
					pendingSubmissions: snap.activeSubmissions.length,
					activeJobs: snap.activeJobs.length,
					detail: describeWork(snap),
				};
			}
			return {
				ok: false,
				reason: `drain timeout after ${Date.now() - start}ms: ${describeWork(snap)}`,
				activeSubmissions: snap.activeSubmissions.length,
				activeJobs: snap.activeJobs.length,
			};
		}
		await new Promise((r) => setTimeout(r, pollMs));
		snap = read();
	}
	return {
		ok: true,
		waitedMs: Date.now() - start,
		graceExpired: false,
		pendingSubmissions: 0,
		activeJobs: snap.activeJobs.length,
		...(snap.activeJobs.length > 0 && { detail: describeWork(snap) }),
	};
};

export interface HealthBody {
	ok?: boolean;
	pid?: number;
	plugins?: string[];
	release?: {
		id?: string | null;
		sha?: string | null;
		upstreamSha?: string;
		instanceSha?: string;
		clientBuild?: string | null;
		runtimeSha256?: string | null;
		depsHash?: string | null;
		schemaVersion?: number | null;
		settingsGeneration?: number;
	};
}

export const probeHealthOnce = async (port: number): Promise<{ status: number; body?: HealthBody; error?: string }> => {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2500) });
		const text = await res.text();
		let body: HealthBody | undefined;
		try {
			body = JSON.parse(text) as HealthBody;
		} catch {}
		return { status: res.status, body };
	} catch (e) {
		const error = e instanceof Error ? e : new Error(String(e));
		return { status: 0, error: `${error.name}: ${error.message}` };
	}
};

export const verifyLiveRelease = async (
	manifest: ReleaseManifest,
	port: number,
	opts?: {
		timeoutMs?: number;
		priorPid?: number;
		priorReleaseId?: string | null;
		pollMs?: number;
		behaviorCheck?: BehaviorCheck;
		exitCheck?: () => string | null;
	},
): Promise<{ ok: true; pid: number } | { ok: false; reason: string }> => {
	const timeoutMs = opts?.timeoutMs ?? (Number(process.env.LOG_HEALTH_TIMEOUT_MS) || 45_000);
	const pollMs = opts?.pollMs ?? 200;
	const deadline = Date.now() + timeoutMs;
	let lastReason = "no response from /api/health";
	while (Date.now() < deadline) {
		const exited = opts?.exitCheck?.();
		if (exited) return { ok: false, reason: exited };
		const h = await probeHealthOnce(port);
		if (h.error) {
			lastReason = `/api/health on port ${port}: ${h.error}`;
		} else if (h.status !== 200 || !h.body?.ok) {
			lastReason = `/api/health status=${h.status} ok=${String(h.body?.ok)}`;
		} else {
			const rel = h.body.release;
			const pid = typeof h.body.pid === "number" ? h.body.pid : -1;
			const expectingNewProcess = opts?.priorPid !== undefined && opts?.priorReleaseId !== manifest.releaseId;
			if (expectingNewProcess && pid === opts.priorPid) {
				lastReason = `stale healthy process still serving (pid ${pid} unchanged)`;
			} else if (rel?.id !== manifest.releaseId) {
				lastReason = `release.id mismatch (got ${String(rel?.id)}, expected ${manifest.releaseId})`;
			} else if (rel?.sha !== manifest.sha) {
				lastReason = `release.sha mismatch (got ${String(rel?.sha)}, expected ${manifest.sha})`;
			} else if (manifest.upstreamSha && rel?.upstreamSha !== manifest.upstreamSha) {
				lastReason = `release.upstreamSha mismatch (got ${String(rel?.upstreamSha)}, expected ${manifest.upstreamSha})`;
			} else if (manifest.instanceSha && rel?.instanceSha !== manifest.instanceSha) {
				lastReason = `release.instanceSha mismatch (got ${String(rel?.instanceSha)}, expected ${manifest.instanceSha})`;
			} else if (rel?.clientBuild !== manifest.client.buildId) {
				lastReason = `release.clientBuild mismatch (got ${String(rel?.clientBuild)}, expected ${manifest.client.buildId})`;
			} else if (rel?.runtimeSha256 !== manifest.client.runtimeSha256) {
				lastReason = `release.runtimeSha256 mismatch (got ${String(rel?.runtimeSha256)}, expected ${manifest.client.runtimeSha256})`;
			} else if (rel?.depsHash !== manifest.deps.rootDepsHash) {
				lastReason = `release.depsHash mismatch (got ${String(rel?.depsHash)}, expected ${manifest.deps.rootDepsHash})`;
			} else {
				try {
					const base = `http://127.0.0.1:${port}`;
					const [rootRes, assetRes, rtRes, cfgRes] = await Promise.all([
						fetch(`${base}/`, { signal: AbortSignal.timeout(2500) }),
						fetch(`${base}/assets/${manifest.client.buildId}`, { signal: AbortSignal.timeout(2500) }),
						fetch(`${base}/artifact-runtime/${manifest.client.runtimeProbe}`, { signal: AbortSignal.timeout(2500) }),
						fetch(`${base}/api/config/file`, { signal: AbortSignal.timeout(2500) }),
					]);
					const html = rootRes.status === 200 ? await rootRes.text() : "";
					if (rootRes.status !== 200 || !html.includes(manifest.client.buildId)) {
						lastReason = `GET / status=${rootRes.status} missing ${manifest.client.buildId}`;
					} else if (assetRes.status !== 200) {
						lastReason = `GET /assets/${manifest.client.buildId} status=${assetRes.status}`;
					} else if (rtRes.status !== 200) {
						lastReason = `GET /artifact-runtime/${manifest.client.runtimeProbe} status=${rtRes.status}`;
					} else if (cfgRes.status !== 404 && cfgRes.status !== 200) {
						lastReason = `GET /api/config/file status=${cfgRes.status}`;
					} else {
						if (cfgRes.status === 200) {
							try {
								JSON.parse(await cfgRes.text());
							} catch {
								lastReason = "GET /api/config/file returned invalid JSON";
								await new Promise((r) => setTimeout(r, pollMs));
								continue;
							}
						}
						if (opts?.behaviorCheck) {
							const b = await opts.behaviorCheck(base, manifest);
							if (!b.ok) {
								lastReason = `affected behavior check failed: ${b.reason}`;
								await new Promise((r) => setTimeout(r, pollMs));
								continue;
							}
						}
						const verifyCmd = process.env.LOG_VERIFY_CMD;
						if (verifyCmd) {
							const r = spawnSync("/bin/sh", ["-c", verifyCmd], {
								encoding: "utf8",
								timeout: 15_000,
								env: {
									...process.env,
									LOG_BASE_URL: base,
									LOG_RELEASE_ID: manifest.releaseId,
									LOG_RELEASE_SHA: manifest.sha,
									LOG_UPSTREAM_SHA: manifest.upstreamSha ?? "",
									LOG_INSTANCE_SHA: manifest.instanceSha ?? "",
								},
							});
							if (r.error || r.status !== 0) {
								lastReason = `LOG_VERIFY_CMD failed: ${String(r.error?.message ?? (r.stderr || r.stdout || `exit ${r.status}`)).trim().slice(0, 240)}`;
								await new Promise((r) => setTimeout(r, pollMs));
								continue;
							}
						}
						return { ok: true, pid };
					}
				} catch (e: unknown) {
					lastReason = `frontend/behavior probe error: ${e instanceof Error ? e.message : String(e)}`;
				}
			}
		}
		await new Promise((r) => setTimeout(r, pollMs));
	}
	return { ok: false, reason: lastReason };
};

export const runCanary = async (
	targetDir: string,
	manifest: ReleaseManifest,
	p: GatePaths,
	opts?: { timeoutMs?: number; behaviorCheck?: BehaviorCheck },
): Promise<{ ok: true; port: number; pid: number } | { ok: false; reason: string }> => {
	const entry = join(targetDir, "log.ts");
	if (!existsSync(entry)) return { ok: false, reason: `canary entry missing at ${entry}` };
	const mainPort = await allocFreePort();
	let embedPort = await allocFreePort();
	while (embedPort === mainPort) embedPort = await allocFreePort();

	const canaryRoot = mkdtempSync(join(tmpdir(), "log-canary-"));
	const canaryHome = join(canaryRoot, ".log");
	mkdirSync(join(canaryHome, "media"), { recursive: true });

	const srcCfg = join(p.home, "config.json");
	if (existsSync(srcCfg)) {
		try {
			const parsed = JSON.parse(readFileSync(srcCfg, "utf8")) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				delete parsed["system.port"];
				delete parsed["system.embedPort"];
				writeFileSync(join(canaryHome, "config.json"), JSON.stringify(parsed, null, 2) + "\n");
			}
		} catch {}
	}

	const stderrChunks: string[] = [];
	const child = spawn(BUN, [entry], {
		cwd: targetDir,
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			HOME: canaryRoot,
			TMPDIR: canaryRoot,
			LOG_HOME: canaryHome,
			LOG_TOKEN_FILE: join(canaryRoot, "token"),
			REXCEL_PORT: String(mainPort),
			EMBED_PORT: String(embedPort),
			REXCEL_SESSION: "canary-smoke",
			LOG_CANARY: "1",
		},
	});
	child.stderr?.on("data", (d: Buffer) => {
		stderrChunks.push(d.toString("utf8"));
		if (stderrChunks.length > 20) stderrChunks.shift();
	});
	child.stdout?.resume();

	try {
		const verified = await verifyLiveRelease(manifest, mainPort, {
			timeoutMs: opts?.timeoutMs ?? 25_000,
			behaviorCheck: opts?.behaviorCheck,
			exitCheck: () => {
				if (child.exitCode === null && !child.signalCode) return null;
				const err = stderrChunks.join("").trim().slice(-240);
				return `canary exited early (code=${String(child.exitCode)}, signal=${String(child.signalCode)})${err ? `: ${err}` : ""}`;
			},
		});
		if (!verified.ok) {
			return { ok: false, reason: `canary failed on :${mainPort}: ${verified.reason}` };
		}
		return { ok: true, port: mainPort, pid: verified.pid };
	} finally {
		if (child.exitCode === null && !child.signalCode) {
			try {
				child.kill("SIGTERM");
			} catch {}
			const exitDeadline = Date.now() + 2500;
			while (child.exitCode === null && !child.signalCode && Date.now() < exitDeadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			if (child.exitCode === null && !child.signalCode) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		}
		rmSync(canaryRoot, { recursive: true, force: true });
	}
};
