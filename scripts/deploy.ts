// Isolated, atomic release builder and promoter for Log.
// Every candidate is built in isolation under <LOG_HOME>/releases/<releaseId> with its own server SHA snapshot,
// isolated lockfile+patches dependencies (<LOG_HOME>/deps/<hash>), isolated web/dist + web/dist-runtime + client
// manifest, DB schema compatibility check, and settings generation validation.
// Promotion is serialized through restart by <LOG_HOME>/deploy.lock, checks restart exit status, verifies exact
// release identity + frontend/runtime assets on the configured port (never "any HTTP 200 on 4747"), and atomically
// rolls back to the prior complete release on failure.
// Before the swap it waits politely (system.deployDrainSec) for active conversation turns, never for log.engine
// worker jobs; after a verified promotion it keeps the newest system.keepReleases releases (plus live, prev and
// last-good) and prunes dependency stores no kept release references, so snapshots never pile up.
//
//   bun scripts/deploy.ts [REV] [--sync]     stage isolated candidate and promote (detached unless --sync)
//   bun scripts/deploy.ts stage [REV]        stage and verify isolated candidate only (no restart)
//   bun scripts/deploy.ts rollback [REL_ID]  roll back live symlink to prior complete release and verify
//   bun scripts/deploy.ts status             show active release vs HEAD
import {
	type ActiveWorkSnapshot,
	type BehaviorCheck,
	conf,
	drainActiveWork,
	probeHealthOnce,
	readActiveWork,
	rehearseInstallationRebuild,
	runCanary,
	verifyLiveRelease,
} from "./deploy-gates.ts";
import { logHome, logInstance } from "../server/home.ts";
import { readInstallation } from "../server/installation.ts";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export {
	type ActiveWorkSnapshot,
	type BehaviorCheck,
	conf,
	drainActiveWork,
	readActiveWork,
	rehearseInstallationRebuild,
	runCanary,
	verifyLiveRelease,
};
import {
	checkDbSchema,
	type ClientManifest,
	type DepsManifest,
	hashTree,
	type PatchDigest,
	readActiveSettings,
	readReleaseManifest,
	type ReleaseManifest,
	resolveConfiguredPort,
	type SettingsCompatibility,
	sha256File,
} from "../server/release.ts";

const DEFAULT_REPO = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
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

export interface DeployPaths {
	repo: string;
	home: string;
	releases: string;
	deps: string;
	live: string;
	prev: string;
	good: string;
	goodRelease: string;
	lockDir: string;
	logFile: string;
}

export const deployPaths = (opts?: { repo?: string; home?: string }): DeployPaths => {
	const repo = opts?.repo ?? process.env.LOG_REPO ?? DEFAULT_REPO;
	const home = opts?.home ?? logHome();
	return {
		repo,
		home,
		releases: join(home, "releases"),
		deps: join(home, "deps"),
		live: join(home, "live"),
		prev: join(home, "live-prev"),
		good: join(home, "live-good"),
		goodRelease: join(home, "live-good-release"),
		lockDir: join(home, "deploy.lock"),
		logFile: join(home, "live-deploy.log"),
	};
};

const short = (sha: string): string => sha.slice(0, 7);

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", [...HARD_GIT, "-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();

const say = (p: DeployPaths, line: string): void => {
	mkdirSync(p.home, { recursive: true });
	writeFileSync(p.logFile, `${new Date().toISOString()} ${line}\n`, { flag: "a" });
};

// ---- Exclusive promotion lock (serialized through restart) ----

export interface LockOwner {
	pid: number;
	releaseId: string;
	sha: string;
	startedAt: number;
	mode?: string;
}

const pidAlive = (pid: number): boolean => {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: unknown) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
};

const ownerFile = (p: DeployPaths): string => join(p.lockDir, "owner.json");

export const readLockOwner = (p: DeployPaths): LockOwner | null => {
	try {
		return JSON.parse(readFileSync(ownerFile(p), "utf8")) as LockOwner;
	} catch {
		return null;
	}
};

export const writeLockOwner = (p: DeployPaths, owner: LockOwner): void => {
	const tmp = `${ownerFile(p)}.tmp.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(owner) + "\n");
	renameSync(tmp, ownerFile(p));
};

export const acquireLock = (p: DeployPaths, info: Omit<LockOwner, "startedAt">): { ok: true } | { ok: false; reason: string; holder?: LockOwner | null } => {
	mkdirSync(p.home, { recursive: true });
	const tryMkdir = (): boolean => {
		try {
			mkdirSync(p.lockDir);
			return true;
		} catch (e: unknown) {
			if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return false;
			throw e;
		}
	};
	if (!tryMkdir()) {
		const holder = readLockOwner(p);
		let ageMs = 0;
		try {
			ageMs = Date.now() - statSync(p.lockDir).mtimeMs;
		} catch {}
		if (holder && pidAlive(holder.pid)) {
			return {
				ok: false,
				holder,
				reason: `promotion lock held by pid ${holder.pid} (release ${holder.releaseId || "unknown"})`,
			};
		}
		if (!holder && ageMs < 2000) {
			return { ok: false, holder: null, reason: "promotion lock is being acquired concurrently" };
		}
		// Holder is confirmed dead: reclaim stale lock once.
		rmSync(p.lockDir, { recursive: true, force: true });
		if (!tryMkdir()) {
			const raced = readLockOwner(p);
			return { ok: false, holder: raced, reason: `promotion lock contended (pid ${raced?.pid ?? "unknown"})` };
		}
	}
	writeLockOwner(p, { ...info, startedAt: Date.now() });
	return { ok: true };
};

export const releaseLock = (p: DeployPaths, expectedPid?: number): void => {
	try {
		if (expectedPid !== undefined) {
			const holder = readLockOwner(p);
			if (holder && holder.pid !== expectedPid) return;
		}
		rmSync(p.lockDir, { recursive: true, force: true });
	} catch {}
};

// ---- Atomic symlink swap ----

export const atomicSymlink = (target: string, linkPath: string): void => {
	const parent = dirname(linkPath);
	mkdirSync(parent, { recursive: true });
	let isLegacyDir = false;
	try {
		isLegacyDir = lstatSync(linkPath).isDirectory();
	} catch {}
	if (isLegacyDir) {
		const aside = `${linkPath}.legacy.${Date.now()}.${process.pid}`;
		renameSync(linkPath, aside);
	}
	const tmp = join(parent, `.${linkPath.split("/").pop()}.tmp.${process.pid}.${Date.now()}`);
	rmSync(tmp, { force: true });
	symlinkSync(target, tmp);
	renameSync(tmp, linkPath);
};

// ---- Isolated dependency store (lockfile + patches) ----

const collectPatches = (dir: string): PatchDigest[] => {
	const pdir = join(dir, "patches");
	if (!existsSync(pdir)) return [];
	const out: PatchDigest[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d).sort()) {
			const full = join(d, name);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			else if (st.isFile()) {
				const sha256 = sha256File(full);
				if (sha256) out.push({ path: relative(dir, full).replace(/\\/g, "/"), sha256 });
			}
		}
	};
	walk(pdir);
	return out;
};

const computeDepsHash = (dir: string, patches: PatchDigest[]): string => {
	const h = createHash("sha256");
	for (const f of ["package.json", "bun.lock", "bunfig.toml", ".npmrc"]) {
		const digest = sha256File(join(dir, f));
		if (digest) h.update(`${f}:${digest}\n`);
	}
	for (const p of patches) h.update(`patch:${p.path}:${p.sha256}\n`);
	return h.digest("hex").slice(0, 16);
};

const hasDeclaredDeps = (pkgPath: string): boolean => {
	if (!existsSync(pkgPath)) return false;
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
	for (const k of ["dependencies", "devDependencies", "optionalDependencies"]) {
		const v = pkg[k];
		if (v && typeof v === "object" && Object.keys(v as Record<string, unknown>).length > 0) return true;
	}
	return false;
};

const ensureIsolatedDeps = (srcDir: string, storeRoot: string, key: string, includePatches: boolean): string => {
	mkdirSync(storeRoot, { recursive: true });
	const finalDir = join(storeRoot, key);
	const finalNm = join(finalDir, "node_modules");
	if (existsSync(finalNm)) return finalNm;
	const tmp = join(storeRoot, `.tmp-${key}-${process.pid}-${Date.now()}`);
	mkdirSync(tmp, { recursive: true });
	try {
		for (const f of ["package.json", "bun.lock", "bunfig.toml", ".npmrc"]) {
			const src = join(srcDir, f);
			if (existsSync(src)) cpSync(src, join(tmp, f));
		}
		if (includePatches && existsSync(join(srcDir, "patches"))) {
			cpSync(join(srcDir, "patches"), join(tmp, "patches"), { recursive: true });
		}
		if (hasDeclaredDeps(join(tmp, "package.json"))) {
			const args = ["install", "--frozen-lockfile", "--ignore-scripts"];
			if (process.env.LOG_DEPS_OFFLINE === "1") args.push("--offline");
			const r = spawnSync(BUN, args, { cwd: tmp, encoding: "utf8", maxBuffer: 1 << 26 });
			if (r.status !== 0) {
				throw new Error(`bun ${args.join(" ")} failed in ${srcDir}: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-8).join("\n")}`);
			}
		} else {
			mkdirSync(join(tmp, "node_modules"), { recursive: true });
		}
		if (!existsSync(finalNm)) {
			try {
				renameSync(tmp, finalDir);
			} catch {
				// Another process raced and populated the exact same content-addressed store key.
				if (!existsSync(finalNm)) throw new Error(`failed to commit deps store ${finalDir}`);
			}
		}
	} finally {
		if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
	}
	return finalNm;
};

// ---- Candidate staging & verification ----

const extractCommit = (repo: string, sha: string, dest: string, files?: string[]): void => {
	mkdirSync(dest, { recursive: true });
	const arch = spawnSync("git", [...HARD_GIT, "-C", repo, "--literal-pathspecs", "archive", "--format=tar", sha, ...(files ? ["--", ...files] : [])], {
		env: { ...process.env, GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1" },
		maxBuffer: 1 << 29,
	});
	if (arch.status !== 0 || arch.error) {
		throw new Error(`git archive ${short(sha)} failed: ${String(arch.error ?? arch.stderr?.toString("utf8") ?? "").trim()}`);
	}
	const untar = spawnSync("tar", ["-x", "-C", dest], { input: arch.stdout, encoding: "utf8" });
	if (untar.status !== 0 || untar.error) {
		throw new Error(`tar extract failed: ${String(untar.error ?? untar.stderr ?? "").trim()}`);
	}
};

const verifyAndBuildClient = (stage: string): ClientManifest => {
	const webDir = join(stage, "web");
	if (!existsSync(join(webDir, "package.json"))) {
		throw new Error("candidate has no web/package.json");
	}
	const r = spawnSync(BUN, ["run", "build"], {
		cwd: webDir,
		encoding: "utf8",
		env: { ...process.env, PWD: webDir },
		maxBuffer: 1 << 26,
	});
	if (r.status !== 0 || r.error) {
		throw new Error(`frontend build failed: ${String(r.error ?? (r.stderr || r.stdout)).trim().split("\n").slice(-10).join("\n")}`);
	}
	const distDir = join(webDir, "dist");
	const runtimeDir = join(webDir, "dist-runtime");
	const indexPath = join(distDir, "index.html");
	if (!existsSync(indexPath)) throw new Error("frontend build produced no web/dist/index.html");
	const html = readFileSync(indexPath, "utf8");
	const buildId = html.match(/assets\/(index-[^"]+\.js)/)?.[1];
	if (!buildId) throw new Error("web/dist/index.html does not reference assets/index-*.js");
	const assetsDir = join(distDir, "assets");
	if (!existsSync(join(assetsDir, buildId))) throw new Error(`referenced client entry assets/${buildId} missing from web/dist`);
	const assetCount = existsSync(assetsDir) ? readdirSync(assetsDir).filter((n) => !n.startsWith(".")).length : 0;
	const minAssets = Number(process.env.LOG_MIN_CLIENT_ASSETS) || 5;
	if (assetCount < minAssets) throw new Error(`frontend build produced only ${assetCount} assets in web/dist/assets (min ${minAssets})`);
	if (!existsSync(runtimeDir)) throw new Error("frontend build produced no web/dist-runtime");
	const distTree = hashTree(distDir);
	const runtimeTree = hashTree(runtimeDir);
	if (runtimeTree.count === 0) throw new Error("frontend build produced empty web/dist-runtime");
	const runtimeProbe = runtimeTree.files.includes("ui.js")
		? "ui.js"
		: runtimeTree.files.find((f) => f.endsWith(".js")) ?? runtimeTree.files[0];
	return {
		buildId,
		distCount: distTree.count,
		assetCount,
		distSha256: distTree.sha256,
		runtimeCount: runtimeTree.count,
		runtimeSha256: runtimeTree.sha256,
		runtimeProbe,
	};
};

const checkServerCandidate = (stage: string): void => {
	const checkOut = join(stage, ".check");
	try {
		const b = spawnSync(BUN, ["build", "log.ts", "--target=bun", "--packages=external", "--outdir", checkOut], {
			cwd: stage,
			encoding: "utf8",
			env: { ...process.env, PWD: stage },
		});
		if (b.status !== 0 || b.error) {
			throw new Error(`bun build log.ts: ${String(b.error ?? (b.stderr || b.stdout)).trim().split("\n").slice(-8).join("\n")}`);
		}
	} finally {
		rmSync(checkOut, { recursive: true, force: true });
	}
	if (existsSync(join(stage, "tsconfig.json"))) {
		const t = spawnSync(BUN, ["run", "check"], {
			cwd: stage,
			encoding: "utf8",
			env: { ...process.env, PWD: stage },
		});
		if (t.status !== 0 || t.error) {
			throw new Error(`bun run check: ${String(t.error ?? (t.stdout + t.stderr)).trim().split("\n").slice(-8).join("\n")}`);
		}
	}
};

const validateSettingsForCandidate = (stage: string, home: string): SettingsCompatibility => {
	const active = readActiveSettings(home);
	if (active.error) {
		return {
			generation: active.generation,
			at: active.at,
			configSha256: active.configSha256,
			ok: false,
			invalidKeys: [],
			error: active.error,
		};
	}
	const cfgPath = join(stage, "server", "config.ts");
	if (!existsSync(cfgPath) || Object.keys(active.set).length === 0) {
		return { generation: active.generation, at: active.at, configSha256: active.configSha256, ok: true, invalidKeys: [] };
	}
	const probe = `
		import { checked } from ${JSON.stringify(cfgPath)};
		const set = JSON.parse(process.env.LOG_SETTINGS_JSON || "{}");
		const invalid = [];
		for (const [k, v] of Object.entries(set)) {
			try { checked(k, v); } catch (e) { invalid.push(k + ": " + (e?.message || e)); }
		}
		console.log(JSON.stringify({ invalid }));
	`;
	const r = spawnSync(BUN, ["-e", probe], {
		cwd: stage,
		encoding: "utf8",
		env: { ...process.env, LOG_SETTINGS_JSON: JSON.stringify(active.set) },
	});
	if (r.status !== 0 || r.error) {
		return {
			generation: active.generation,
			at: active.at,
			configSha256: active.configSha256,
			ok: false,
			invalidKeys: [],
			error: `candidate config schema check failed: ${String(r.error ?? (r.stderr || r.stdout)).trim().slice(0, 300)}`,
		};
	}
	const parsed = JSON.parse(r.stdout.trim()) as { invalid: string[] };
	const ok = parsed.invalid.length === 0;
	return {
		generation: active.generation,
		at: active.at,
		configSha256: active.configSha256,
		ok,
		invalidKeys: parsed.invalid,
		...(ok ? {} : { error: `active settings incompatible with candidate schema: ${parsed.invalid.join("; ")}` }),
	};
};

const makeReleaseId = (sha: string): string => {
	const d = new Date();
	const pad = (n: number, w = 2) => String(n).padStart(w, "0");
	const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
	return `${stamp}-${short(sha)}`;
};

const snapshotInstance = (stage: string, p: DeployPaths, explicitInstanceDir?: string): string | undefined => {
	const inst =
		explicitInstanceDir ??
		(process.env.LOG_INSTANCE ? logInstance() : existsSync(join(p.home, "instance")) ? join(p.home, "instance") : undefined);
	if (!inst || !existsSync(inst)) return undefined;
	const dst = join(stage, "instance");
	cpSync(inst, dst, {
		recursive: true,
		filter: (src) => {
			const rel = relative(inst, src);
			if (!rel) return true;
			const first = rel.split(/[\\/]/)[0];
			return first !== ".git" && first !== "node_modules" && first !== ".DS_Store";
		},
	});
	if (existsSync(join(inst, ".git"))) {
		try {
			return git(inst, "rev-parse", "HEAD");
		} catch {}
	}
	return undefined;
};

export const stageCandidate = (
	p: DeployPaths,
	rev = "HEAD",
	opts?: { instanceDir?: string },
): { dir: string; manifest: ReleaseManifest } => {
	const sha = git(p.repo, "rev-parse", `${rev}^{commit}`);
	const releaseId = makeReleaseId(sha);
	mkdirSync(p.releases, { recursive: true });
	const stage = join(p.releases, `.staging-${releaseId}-${process.pid}`);
	const finalDir = join(p.releases, releaseId);
	try {
		extractCommit(p.repo, sha, stage);
		const patches = collectPatches(stage);
		const rootDepsHash = computeDepsHash(stage, patches);
		const rootNm = ensureIsolatedDeps(stage, p.deps, `root-${rootDepsHash}`, true);
		symlinkSync(rootNm, join(stage, "node_modules"));

		let webDepsHash: string | null = null;
		let webLockSha256: string | null = null;
		const webDir = join(stage, "web");
		if (existsSync(join(webDir, "package.json"))) {
			webLockSha256 = sha256File(join(webDir, "bun.lock"));
			webDepsHash = computeDepsHash(webDir, []);
			const webNm = ensureIsolatedDeps(webDir, p.deps, `web-${webDepsHash}`, false);
			symlinkSync(webNm, join(webDir, "node_modules"));
		}

		const deps: DepsManifest = {
			rootLockSha256: sha256File(join(stage, "bun.lock")),
			webLockSha256,
			patches,
			rootDepsHash,
			webDepsHash,
		};

		const client = verifyAndBuildClient(stage);
		checkServerCandidate(stage);
		const instanceSha = snapshotInstance(stage, p, opts?.instanceDir);

		const schema = checkDbSchema(p.home);
		if (!schema.ok) throw new Error(`schema compatibility failed: ${schema.error}`);

		const settings = validateSettingsForCandidate(stage, p.home);
		if (!settings.ok) throw new Error(`settings generation ${settings.generation} incompatible: ${settings.error}`);

		const manifest: ReleaseManifest = {
			releaseId,
			createdAt: Date.now(),
			sha,
			shortSha: short(sha),
			...(instanceSha && { instanceSha }),
			deps,
			client,
			schema,
			settings,
		};
		writeFileSync(join(stage, "release.json"), JSON.stringify(manifest, null, 2) + "\n");
		renameSync(stage, finalDir);
		return { dir: finalDir, manifest };
	} catch (e) {
		rmSync(stage, { recursive: true, force: true });
		throw e;
	}
};

// ---- Restart & strict release verification ----

export const runRestart = (p: DeployPaths): { ok: true } | { ok: false; error: string } => {
	const custom = process.env.LOG_RESTART_CMD;
	if (custom) {
		const r = spawnSync("/bin/sh", ["-c", custom], {
			encoding: "utf8",
			env: { ...process.env, LOG_HOME: p.home },
		});
		if (r.error) return { ok: false, error: `restart error: ${r.error.message}` };
		if (r.status !== 0) {
			return { ok: false, error: `restart exited ${r.status}: ${(r.stderr || r.stdout || "").trim().slice(0, 240)}` };
		}
		return { ok: true };
	}
	const liveDir = currentLiveDir(p);
	const profileCandidates = [
		...(liveDir ? [join(liveDir, "instance", "profile.json")] : []),
		join(logInstance({ ...process.env, LOG_HOME: p.home }), "profile.json"),
		join(p.repo, "installation", "profile.json"),
	];
	const profileFile = profileCandidates.find((f) => existsSync(f));
	const launchPrefix = profileFile ? readInstallation(profileFile).launchPrefix : "local.log.";
	const agent = `gui/${process.getuid?.()}/${launchPrefix}log.server`;
	const r = spawnSync("launchctl", ["kickstart", "-k", agent], { encoding: "utf8" });
	if (r.error) return { ok: false, error: `launchctl error: ${r.error.message}` };
	if (r.status !== 0) {
		return { ok: false, error: `launchctl kickstart exited ${r.status}: ${(r.stderr || r.stdout || "").trim().slice(0, 240)}` };
	}
	return { ok: true };
};

// ---- Promotion & rollback execution (called under held deploy.lock) ----

export interface PromoteOutcome {
	ok: boolean;
	releaseId: string;
	sha: string;
	rolledBack: boolean;
	recoveredReleaseId?: string | null;
	recovered?: boolean;
	reason?: string;
}

const currentLiveDir = (p: DeployPaths): string | null => {
	if (!existsSync(p.live)) return null;
	try {
		return realpathSync(p.live);
	} catch {
		return null;
	}
};

export interface PromoteOptions {
	delayMs?: number;
	timeoutMs?: number;
	skipRuntimeClear?: boolean;
	skipRebuildRehearsal?: boolean;
	skipCanary?: boolean;
	skipDrain?: boolean;
	drainTimeoutMs?: number;
	/** Refuse promotion unless every submission and worker job drains (the old wall). Off by default. */
	strictDrain?: boolean;
	/** Override system.keepReleases for retention after a verified promotion. */
	keepReleases?: number;
	rebuildTimeoutMs?: number;
	upstreamRepo?: string;
	instanceDir?: string;
	canaryTimeoutMs?: number;
	behaviorCheck?: BehaviorCheck;
	canaryBehaviorCheck?: BehaviorCheck;
	rollbackBehaviorCheck?: BehaviorCheck;
	ignoreSubmissionIds?: number[];
}

const reportDrain = (p: DeployPaths, d: Awaited<ReturnType<typeof drainActiveWork>>, what: string): void => {
	if (!d.ok) return;
	if (d.graceExpired) {
		say(p, `grace wait ended after ${d.waitedMs}ms with ${d.pendingSubmissions} submission(s) still active before ${what}; pi-durable resumes them after restart`);
	} else if (d.waitedMs >= 150) {
		say(p, `active turns finished in ${d.waitedMs}ms before ${what}`);
	}
	if (d.activeJobs > 0) say(p, `${d.activeJobs} worker job(s) keep running under log.engine through ${what}${d.detail ? ` (${d.detail})` : ""}`);
};

// ---- Homeostatic retention: bounded release snapshots and dependency stores ----

export interface RetentionOutcome {
	keep: number;
	removedReleases: string[];
	removedDeps: string[];
	errors: string[];
}

const readPointer = (file: string): string | null => {
	try {
		return readFileSync(file, "utf8").trim() || null;
	} catch {
		return null;
	}
};

const realOrNull = (path: string): string | null => {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
};

// Keep the newest `keep` complete releases plus whatever live, live-prev and live-good-release point at; remove the
// rest, then remove deps/ stores no remaining release links to. Staging dirs, unmanifested dirs and anything touched
// within the grace window are left alone. Best-effort: a failure is reported, never thrown.
export const retainReleases = (
	p: DeployPaths,
	opts?: { keep?: number; graceMs?: number; now?: number },
): RetentionOutcome => {
	const keep = Math.max(1, Math.floor(opts?.keep ?? conf("system.keepReleases", p.home)));
	const graceMs = opts?.graceMs ?? 15 * 60_000;
	const now = opts?.now ?? Date.now();
	const out: RetentionOutcome = { keep, removedReleases: [], removedDeps: [], errors: [] };
	// An in-flight store build (.tmp-*) gets a day before it counts as abandoned.
	const fresh = (path: string): boolean => {
		try {
			const name = path.slice(path.lastIndexOf("/") + 1);
			return now - lstatSync(path).mtimeMs < (name.startsWith(".") ? Math.max(graceMs, 86_400_000) : graceMs);
		} catch {
			return true;
		}
	};
	try {
		if (!existsSync(p.releases)) return out;
		const protectedDirs = new Set<string>();
		for (const link of [p.live, p.prev]) {
			const r = realOrNull(link);
			if (r) protectedDirs.add(r);
		}
		const goodId = readPointer(p.goodRelease);
		if (goodId) {
			const r = realOrNull(join(p.releases, goodId));
			if (r) protectedDirs.add(r);
		}

		const releases: { id: string; dir: string; createdAt: number }[] = [];
		for (const id of readdirSync(p.releases)) {
			if (id.startsWith(".")) continue;
			const dir = join(p.releases, id);
			const m = readReleaseManifest(dir);
			if (!m) continue;
			releases.push({ id, dir: realOrNull(dir) ?? dir, createdAt: typeof m.createdAt === "number" ? m.createdAt : 0 });
		}
		releases.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
		releases.forEach((r, i) => {
			if (i < keep || protectedDirs.has(r.dir) || fresh(r.dir)) return;
			try {
				rmSync(r.dir, { recursive: true, force: true });
				out.removedReleases.push(r.id);
			} catch (e: unknown) {
				out.errors.push(`release ${r.id}: ${e instanceof Error ? e.message : String(e)}`);
			}
		});

		if (existsSync(p.deps)) {
			const referenced = new Set<string>();
			for (const id of readdirSync(p.releases)) {
				const dir = join(p.releases, id);
				for (const nm of [join(dir, "node_modules"), join(dir, "web", "node_modules")]) {
					const r = realOrNull(nm);
					if (r) referenced.add(realOrNull(dirname(r)) ?? dirname(r));
				}
				const m = readReleaseManifest(dir);
				if (m?.deps?.rootDepsHash) referenced.add(join(p.deps, `root-${m.deps.rootDepsHash}`));
				if (m?.deps?.webDepsHash) referenced.add(join(p.deps, `web-${m.deps.webDepsHash}`));
			}
			const depsReal = realOrNull(p.deps) ?? p.deps;
			for (const key of readdirSync(p.deps)) {
				const path = join(p.deps, key);
				if (referenced.has(path) || referenced.has(join(depsReal, key)) || fresh(path)) continue;
				try {
					rmSync(path, { recursive: true, force: true });
					out.removedDeps.push(key);
				} catch (e: unknown) {
					out.errors.push(`deps ${key}: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		}
	} catch (e: unknown) {
		out.errors.push(e instanceof Error ? e.message : String(e));
	}
	if (out.removedReleases.length || out.removedDeps.length || out.errors.length) {
		say(
			p,
			`retention (keep ${keep}): pruned ${out.removedReleases.length} release(s), ${out.removedDeps.length} deps store(s)` +
				`${out.errors.length ? `; errors: ${out.errors.slice(0, 3).join("; ")}` : ""}`,
		);
	}
	return out;
};

export const finishPromotion = async (
	p: DeployPaths,
	releaseId: string,
	prevReleaseId: string,
	opts?: PromoteOptions,
): Promise<PromoteOutcome> => {
	try {
		const targetDir = join(p.releases, releaseId);
		const manifest = readReleaseManifest(targetDir);
		if (!manifest) throw new Error(`missing release manifest at ${targetDir}`);

		const port = resolveConfiguredPort(p.home);
		const priorHealth = await probeHealthOnce(port);
		const priorPid = priorHealth?.status === 200 && typeof priorHealth.body?.pid === "number" ? priorHealth.body.pid : undefined;
		const priorDir = prevReleaseId ? join(p.releases, prevReleaseId) : null;
		const priorManifest = priorDir ? readReleaseManifest(priorDir) : null;

		if (opts?.delayMs && opts.delayMs > 0) {
			await new Promise((r) => setTimeout(r, opts.delayMs));
		}

		// Give active conversation turns a polite grace period before touching live or restarting.
		if (!opts?.skipDrain) {
			const drained = await drainActiveWork(p.home, {
				timeoutMs: opts?.drainTimeoutMs,
				ignoreSubmissionIds: opts?.ignoreSubmissionIds,
				strictDrain: opts?.strictDrain,
			});
			if (!drained.ok) {
				say(p, `${manifest.shortSha} refused before swap: ${drained.reason}`);
				return {
					ok: false,
					releaseId: manifest.releaseId,
					sha: manifest.sha,
					rolledBack: false,
					reason: drained.reason,
				};
			}
			reportDrain(p, drained, manifest.shortSha);
		}

		if (priorDir && priorManifest && prevReleaseId !== releaseId) {
			atomicSymlink(priorDir, p.prev);
		}
		atomicSymlink(targetDir, p.live);
		if (!opts?.skipRuntimeClear) rmSync(join(p.home, "runtime"), { force: true });

		const restarted = runRestart(p);
		let failReason: string | undefined = restarted.ok ? undefined : restarted.error;
		if (!failReason) {
			const verified = await verifyLiveRelease(manifest, port, {
				timeoutMs: opts?.timeoutMs,
				priorPid,
				priorReleaseId: priorManifest?.releaseId ?? priorHealth?.body?.release?.id ?? null,
				behaviorCheck: opts?.behaviorCheck,
			});
			if (verified.ok) {
				writeFileSync(p.good, manifest.sha + "\n");
				writeFileSync(p.goodRelease, manifest.releaseId + "\n");
				say(
					p,
					`${manifest.shortSha} (${manifest.releaseId}) is live on :${port}` +
						`${manifest.instanceSha ? ` · instance ${short(manifest.instanceSha)}` : ""}` +
						`${manifest.upstreamSha ? ` · upstream ${short(manifest.upstreamSha)}` : ""}`,
				);
				retainReleases(p, { keep: opts?.keepReleases });
				return { ok: true, releaseId: manifest.releaseId, sha: manifest.sha, rolledBack: false };
			}
			failReason = verified.reason;
		}

		// Promotion failed: roll back atomically to the prior complete release and require it to recover.
		if (priorDir && priorManifest && prevReleaseId !== releaseId) {
			atomicSymlink(priorDir, p.live);
			const rbRestart = runRestart(p);
			let rbReason: string | undefined = rbRestart.ok ? undefined : rbRestart.error;
			if (!rbReason) {
				const rbVerified = await verifyLiveRelease(priorManifest, port, {
					timeoutMs: opts?.timeoutMs,
					behaviorCheck: opts?.rollbackBehaviorCheck ?? opts?.behaviorCheck,
				});
				if (rbVerified.ok) {
					writeFileSync(p.good, priorManifest.sha + "\n");
					writeFileSync(p.goodRelease, priorManifest.releaseId + "\n");
					say(p, `${manifest.shortSha} failed (${failReason}); rolled back and recovered complete release ${priorManifest.releaseId}`);
					return {
						ok: false,
						releaseId: manifest.releaseId,
						sha: manifest.sha,
						rolledBack: true,
						recoveredReleaseId: priorManifest.releaseId,
						recovered: true,
						reason: failReason,
					};
				}
				rbReason = rbVerified.reason;
			}
			say(p, `${manifest.shortSha} failed (${failReason}); rollback to ${priorManifest.releaseId} also failed (${rbReason})`);
			return {
				ok: false,
				releaseId: manifest.releaseId,
				sha: manifest.sha,
				rolledBack: true,
				recoveredReleaseId: priorManifest.releaseId,
				recovered: false,
				reason: `${failReason}; rollback failed: ${rbReason}`,
			};
		}

		say(p, `${manifest.shortSha} failed (${failReason}); no prior complete release to roll back to`);
		return {
			ok: false,
			releaseId: manifest.releaseId,
			sha: manifest.sha,
			rolledBack: false,
			recovered: false,
			reason: failReason,
		};
	} finally {
		releaseLock(p, process.pid);
	}
};

export const promoteSync = async (
	p: DeployPaths,
	rev = "HEAD",
	opts?: PromoteOptions,
): Promise<PromoteOutcome> => {
	const sha = git(p.repo, "rev-parse", `${rev}^{commit}`);
	const lock = acquireLock(p, { pid: process.pid, releaseId: "staging", sha, mode: "promote" });
	if (!lock.ok) throw new Error(lock.reason);

	let staged: { dir: string; manifest: ReleaseManifest };
	try {
		staged = stageCandidate(p, sha, { instanceDir: opts?.instanceDir });
		writeLockOwner(p, { pid: process.pid, releaseId: staged.manifest.releaseId, sha, startedAt: Date.now(), mode: "promote" });
		if (!opts?.skipRebuildRehearsal) {
			const reh = rehearseInstallationRebuild(p, sha, {
				timeoutMs: opts?.rebuildTimeoutMs,
				upstreamRepo: opts?.upstreamRepo,
			});
			if (!reh.ok) {
				say(p, `${short(sha)} refused: ${reh.reason}`);
				releaseLock(p, process.pid);
				return { ok: false, releaseId: staged.manifest.releaseId, sha, rolledBack: false, reason: reh.reason };
			}
		}
		if (!opts?.skipCanary) {
			const canary = await runCanary(staged.dir, staged.manifest, p, {
				timeoutMs: opts?.canaryTimeoutMs ?? opts?.timeoutMs,
				behaviorCheck: opts?.canaryBehaviorCheck ?? opts?.behaviorCheck,
			});
			if (!canary.ok) {
				say(p, `${short(sha)} refused: ${canary.reason}`);
				releaseLock(p, process.pid);
				return { ok: false, releaseId: staged.manifest.releaseId, sha, rolledBack: false, reason: canary.reason };
			}
		}
	} catch (e) {
		releaseLock(p, process.pid);
		throw e;
	}
	const curDir = currentLiveDir(p);
	const curManifest = curDir ? readReleaseManifest(curDir) : null;
	const prevReleaseId = curManifest?.releaseId ?? (existsSync(p.goodRelease) ? readFileSync(p.goodRelease, "utf8").trim() : "");
	return finishPromotion(p, staged.manifest.releaseId, prevReleaseId, opts);
};

export const rollbackTo = async (
	p: DeployPaths,
	explicitReleaseId?: string,
	opts?: { timeoutMs?: number; drainTimeoutMs?: number; skipDrain?: boolean; strictDrain?: boolean; behaviorCheck?: BehaviorCheck },
): Promise<{ ok: boolean; releaseId?: string; reason?: string }> => {
	let targetDir: string | null = null;
	if (explicitReleaseId) {
		const d = existsSync(explicitReleaseId) ? realpathSync(explicitReleaseId) : join(p.releases, explicitReleaseId);
		if (existsSync(d)) targetDir = d;
	} else if (existsSync(p.prev)) {
		targetDir = realpathSync(p.prev);
	}
	if (!targetDir) return { ok: false, reason: "no prior complete release found" };
	const manifest = readReleaseManifest(targetDir);
	if (!manifest) return { ok: false, reason: `target ${targetDir} has no valid release.json` };

	const lock = acquireLock(p, { pid: process.pid, releaseId: manifest.releaseId, sha: manifest.sha, mode: "rollback" });
	if (!lock.ok) return { ok: false, reason: lock.reason };
	try {
		if (!opts?.skipDrain) {
			const drained = await drainActiveWork(p.home, { timeoutMs: opts?.drainTimeoutMs, strictDrain: opts?.strictDrain });
			if (!drained.ok) return { ok: false, releaseId: manifest.releaseId, reason: drained.reason };
			reportDrain(p, drained, `rollback ${manifest.shortSha}`);
		}
		const port = resolveConfiguredPort(p.home);
		const priorHealth = await probeHealthOnce(port);
		const priorPid = priorHealth?.status === 200 && typeof priorHealth.body?.pid === "number" ? priorHealth.body.pid : undefined;
		const priorReleaseId = priorHealth?.body?.release?.id ?? null;
		atomicSymlink(targetDir, p.live);
		const restarted = runRestart(p);
		if (!restarted.ok) return { ok: false, releaseId: manifest.releaseId, reason: restarted.error };
		const verified = await verifyLiveRelease(manifest, port, {
			timeoutMs: opts?.timeoutMs,
			priorPid,
			priorReleaseId,
			behaviorCheck: opts?.behaviorCheck,
		});
		if (!verified.ok) return { ok: false, releaseId: manifest.releaseId, reason: verified.reason };
		writeFileSync(p.good, manifest.sha + "\n");
		writeFileSync(p.goodRelease, manifest.releaseId + "\n");
		say(p, `rollback: recovered complete release ${manifest.releaseId} (${manifest.shortSha}) on :${port}`);
		return { ok: true, releaseId: manifest.releaseId };
	} finally {
		releaseLock(p, process.pid);
	}
};

// ---- CLI ----

if (import.meta.main) {
	const p = deployPaths();
	const args = process.argv.slice(2);
	const syncFlag = args.includes("--sync");
	const pos = args.filter((a) => a !== "--sync");
	const [cmd, a2, a3] = pos;

	if (cmd === "--finish") {
		const res = await finishPromotion(p, a2 ?? "", a3 ?? "", { delayMs: Number(process.env.LOG_FINISH_DELAY_MS ?? 2000) });
		process.exit(res.ok ? 0 : 1);
	}

	if (cmd === "status") {
		const curDir = currentLiveDir(p);
		const curManifest = curDir ? readReleaseManifest(curDir) : null;
		const head = git(p.repo, "rev-parse", "HEAD");
		if (curManifest) {
			const behind = curManifest.sha === head ? " = HEAD" : `; HEAD ${short(head)} is ${git(p.repo, "rev-list", "--count", `${curManifest.sha}..${head}`)} commits ahead`;
			console.log(`live ${curManifest.releaseId} (${curManifest.shortSha}${behind}) · client ${curManifest.client.buildId} · gen ${curManifest.settings.generation}`);
		} else if (curDir && existsSync(join(curDir, ".git"))) {
			const live = git(curDir, "rev-parse", "HEAD");
			console.log(`live (legacy worktree) ${short(live)}${live === head ? " = HEAD" : `; HEAD ${short(head)} is ${git(p.repo, "rev-list", "--count", `${live}..${head}`)} commits ahead`}`);
		} else {
			console.log("no live release yet");
		}
		process.exit(0);
	}

	if (cmd === "stage") {
		try {
			const { dir, manifest } = stageCandidate(p, a2 ?? "HEAD");
			console.log(`staged ${manifest.releaseId} (${manifest.shortSha}) at ${dir}`);
			process.exit(0);
		} catch (e: unknown) {
			console.error(`deploy stage failed: ${e instanceof Error ? e.message : String(e)}`);
			process.exit(1);
		}
	}

	if (cmd === "rollback") {
		const res = await rollbackTo(p, a2);
		if (!res.ok) {
			console.error(`rollback failed: ${res.reason}`);
			process.exit(1);
		}
		console.log(`rollback: ${res.releaseId} is live`);
		process.exit(0);
	}

	const rev = cmd ?? "HEAD";
	if (syncFlag) {
		try {
			const res = await promoteSync(p, rev);
			if (!res.ok) {
				console.error(`deploy: ${short(res.sha)} failed (${res.reason})${res.rolledBack ? `; rolled back to ${res.recoveredReleaseId} (recovered=${res.recovered})` : ""}`);
				process.exit(1);
			}
			console.log(`deploy: ${res.releaseId} (${short(res.sha)}) is live`);
			process.exit(0);
		} catch (e: unknown) {
			console.error(`deploy refused: ${e instanceof Error ? e.message : String(e)}`);
			process.exit(2);
		}
	}

	// Detached promotion (survives launchd killing the calling thread's shell).
	const sha = git(p.repo, "rev-parse", `${rev}^{commit}`);
	const lock = acquireLock(p, { pid: process.pid, releaseId: "staging", sha, mode: "promote" });
	if (!lock.ok) {
		console.error(`deploy refused: ${lock.reason}`);
		process.exit(2);
	}
	let staged: { dir: string; manifest: ReleaseManifest };
	try {
		staged = stageCandidate(p, sha);
		const reh = rehearseInstallationRebuild(p, sha);
		if (!reh.ok) throw new Error(reh.reason);
		const canary = await runCanary(staged.dir, staged.manifest, p);
		if (!canary.ok) throw new Error(canary.reason);
	} catch (e: unknown) {
		releaseLock(p, process.pid);
		console.error(`deploy: ${short(sha)} refused\n${e instanceof Error ? e.message : String(e)}`);
		process.exit(1);
	}
	const curDir = currentLiveDir(p);
	const curManifest = curDir ? readReleaseManifest(curDir) : null;
	const prevReleaseId = curManifest?.releaseId ?? (existsSync(p.goodRelease) ? readFileSync(p.goodRelease, "utf8").trim() : "");
	try {
		const child = spawn(BUN, [fileURLToPath(import.meta.url), "--finish", staged.manifest.releaseId, prevReleaseId], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, LOG_HOME: p.home, LOG_REPO: p.repo },
		});
		if (!child.pid) throw new Error("failed to spawn detached promoter");
		// Hand off lock ownership immediately to the live detached promoter PID (zero gap).
		writeLockOwner(p, { pid: child.pid, releaseId: staged.manifest.releaseId, sha, startedAt: Date.now(), mode: "promote-detached" });
		child.unref();
	} catch (e: unknown) {
		releaseLock(p, process.pid);
		console.error(`deploy: could not launch promoter: ${e instanceof Error ? e.message : String(e)}`);
		process.exit(1);
	}
	console.log(`deploy: ${staged.manifest.releaseId} (${staged.manifest.shortSha}) staged and verified; restarting in 2 s. Outcome: tail -1 ${p.logFile}`);
	process.exit(0);
}
