import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { flushMailbox, mailbox, post } from "../harness/mail.ts";
import { readReleaseManifest } from "../server/release.ts";
import { openStore as openJobStore } from "../workers/jobs-store.ts";
import { sweepRuns, type RunRecord } from "../workers/runner.ts";
import {
	deployPaths,
	conf as deployConf,
	drainActiveWork,
	promoteSync,
	readActiveWork,
	rehearseInstallationRebuild,
	retainReleases,
	rollbackTo,
	runCanary,
	stageCandidate,
	type DeployPaths,
} from "./deploy.ts";

const REAL_REPO = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const BUN = process.execPath;

const freePort = (): Promise<number> =>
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

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();

const initTestDb = (home: string, port: number, schemaVersion = 3): DatabaseSync => {
	const db = new DatabaseSync(join(home, "log.sqlite"));
	db.exec(`
		CREATE TABLE durable_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
		INSERT INTO durable_schema (id, version) VALUES (1, ${schemaVersion});
		CREATE TABLE durable_metadata (id INTEGER PRIMARY KEY, next_id INTEGER NOT NULL);
		INSERT INTO durable_metadata (id, next_id) VALUES (1, 1);
		CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT);
		CREATE TABLE conversations (id INTEGER PRIMARY KEY);
		CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL,
			record TEXT NOT NULL DEFAULT '{}'
		);
		CREATE TABLE documents (id INTEGER PRIMARY KEY);
		CREATE TABLE document_revisions (id INTEGER PRIMARY KEY);
		CREATE TABLE log_state (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (store, key));
		CREATE TABLE runs (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, thread TEXT, todo TEXT, place TEXT, status TEXT,
			started INTEGER, ended INTEGER, cost REAL, result TEXT, checks TEXT, record TEXT NOT NULL, at INTEGER NOT NULL,
			parent TEXT, depends_on TEXT
		);
		CREATE TABLE blackboard (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			topic TEXT NOT NULL,
			from_thread INTEGER NOT NULL,
			to_thread INTEGER,
			kind TEXT NOT NULL,
			text TEXT NOT NULL,
			refs TEXT NOT NULL DEFAULT '[]',
			status TEXT NOT NULL DEFAULT 'open',
			p_wake REAL,
			tier TEXT,
			created_at INTEGER NOT NULL,
			read_at INTEGER
		);
	`);
	const gen = { by: "test", set: { "system.port": port, "workers.model": "sonnet" } };
	db.prepare("INSERT INTO log_state (store, key, value, at) VALUES (?, ?, ?, ?)").run(
		"generation",
		"000000000001",
		JSON.stringify(gen),
		Date.now(),
	);
	writeFileSync(join(home, "config.json"), JSON.stringify(gen.set, null, 2) + "\n");
	return db;
};

interface Fixture {
	root: string;
	repo: string;
	home: string;
	port: number;
	paths: DeployPaths;
	restartCmd: string;
	faultFile: string;
	pidFile: string;
	commitRelease: (
		ver: string,
		opts?: {
			failFrontendBuild?: boolean;
			breakRuntimeServe?: boolean;
			crashOnBoot?: boolean;
			rejectModel?: boolean;
			patchContent?: string;
			behaviorFailAlways?: boolean;
			behaviorFailOnLive?: boolean;
			fakeUpstreamSha?: string;
			rebuildScript?: string;
		},
	) => string;
	killServer: () => void;
	cleanup: () => void;
}

const activeFixtures: Fixture[] = [];

const makeFixture = async (): Promise<Fixture> => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "log-deploy-test.")));
	const repo = join(root, "repo");
	const home = join(root, "home");
	mkdirSync(repo, { recursive: true });
	mkdirSync(home, { recursive: true });
	const port = await freePort();
	const db = initTestDb(home, port, 3);
	db.close();

	git(repo, "init", "-q", "-b", "main");
	mkdirSync(join(repo, "server"), { recursive: true });
	mkdirSync(join(repo, "web"), { recursive: true });
	mkdirSync(join(repo, "patches"), { recursive: true });

	// Copy real server/release.ts so the fixture tests the exact production releaseIdentity logic.
	writeFileSync(join(repo, "server", "release.ts"), readFileSync(join(REAL_REPO, "server", "release.ts"), "utf8"));

	const pidFile = join(home, "supervisor.pid");
	const faultFile = join(home, "fault-mode");
	const restartScript = join(root, "restart.sh");
	writeFileSync(
		restartScript,
		`#!/bin/sh
set -eu
HOME_DIR="$LOG_HOME"
PID_FILE="$HOME_DIR/supervisor.pid"
FAULT_FILE="$HOME_DIR/fault-mode"
MODE=""
[ -f "$FAULT_FILE" ] && MODE=$(cat "$FAULT_FILE")

case "$MODE" in
  exit-nonzero)
    echo "simulated restart failure" >&2
    exit 1
    ;;
  exit-nonzero-once)
    rm -f "$FAULT_FILE"
    echo "simulated one-shot restart failure" >&2
    exit 1
    ;;
  stale-healthy)
    exit 0
    ;;
  stale-healthy-once)
    rm -f "$FAULT_FILE"
    exit 0
    ;;
  slow-normal)
    sleep 1.2
    ;;
esac

if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      kill -0 "$OLD_PID" 2>/dev/null || break
      sleep 0.05
    done
    kill -9 "$OLD_PID" 2>/dev/null || true
  fi
fi

LIVE_DIR=$(cd "$HOME_DIR/live" && pwd -P)
LOG_HOME="$HOME_DIR" REXCEL_PORT="${port}" nohup "${BUN}" "$LIVE_DIR/log.ts" > "$HOME_DIR/server.out" 2>&1 </dev/null &
echo $! > "$PID_FILE"
`,
		{ mode: 0o755 },
	);

	const killServer = () => {
		try {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (pid > 0) process.kill(pid, "SIGKILL");
		} catch {}
	};

	const commitRelease = (
		ver: string,
		opts?: {
			failFrontendBuild?: boolean;
			breakRuntimeServe?: boolean;
			crashOnBoot?: boolean;
			rejectModel?: boolean;
			patchContent?: string;
			behaviorFailAlways?: boolean;
			behaviorFailOnLive?: boolean;
			fakeUpstreamSha?: string;
			rebuildScript?: string;
		},
	): string => {
		if (opts?.rebuildScript !== undefined) {
			mkdirSync(join(repo, "scripts"), { recursive: true });
			writeFileSync(join(repo, "scripts", "rebuild-installation.sh"), opts.rebuildScript, { mode: 0o755 });
		}
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({ name: "log-fixture", private: true, type: "module", scripts: {} }, null, 2) + "\n",
		);
		writeFileSync(join(repo, "bun.lock"), `# lockfile ${ver}\n`);
		writeFileSync(join(repo, "patches", "sample.patch"), opts?.patchContent ?? `# patch ${ver}\n`);
		writeFileSync(
			join(repo, "server", "config.ts"),
			`export const checked = (k: string, v: unknown) => {
	if (k === "system.port") {
		if (typeof v !== "number" || v < 1 || v > 65535) throw new Error("bad port");
		return v;
	}
	if (k === "workers.model") {
		const ok = ${opts?.rejectModel ? '["opus"]' : '["sonnet", "opus", "haiku"]'};
		if (!ok.includes(String(v))) throw new Error("unsupported model " + String(v));
		return v;
	}
	throw new Error("unknown setting " + k);
};
`,
		);
		writeFileSync(
			join(repo, "web", "package.json"),
			JSON.stringify({ name: "web-fixture", private: true, type: "module", scripts: { build: "bun build.ts" } }, null, 2) + "\n",
		);
		writeFileSync(join(repo, "web", "bun.lock"), `# web-lock ${ver}\n`);
		writeFileSync(
			join(repo, "web", "build.ts"),
			opts?.failFrontendBuild
				? `console.error("simulated frontend compile failure for ${ver}"); process.exit(1);\n`
				: `import { mkdirSync, rmSync, writeFileSync } from "node:fs";
rmSync("dist", { recursive: true, force: true });
rmSync("dist-runtime", { recursive: true, force: true });
mkdirSync("dist/assets", { recursive: true });
mkdirSync("dist-runtime", { recursive: true });
writeFileSync("dist/index.html", '<!doctype html><script type="module" src="/assets/index-${ver}.js"></script>');
writeFileSync("dist/assets/index-${ver}.js", 'console.log("client-${ver}");');
writeFileSync("dist/assets/style-${ver}.css", 'body{}');
writeFileSync("dist/assets/chunk1-${ver}.js", 'export const a = 1;');
writeFileSync("dist/assets/chunk2-${ver}.js", 'export const b = 2;');
writeFileSync("dist/assets/chunk3-${ver}.js", 'export const c = 3;');
writeFileSync("dist-runtime/ui.js", 'export const runtimeVer = "${ver}";');
writeFileSync("dist-runtime/react.js", 'export const React = "${ver}";');
`,
		);
		writeFileSync(
			join(repo, "log.ts"),
			opts?.crashOnBoot
				? `console.error("simulated server boot crash ${ver}"); process.exit(42);\n`
				: `import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";
import { releaseIdentity, resolveConfiguredPort } from "./server/release.ts";

const dir = realpathSync(import.meta.dirname);
const home = process.env.LOG_HOME!;
const dist = join(dir, "web", "dist");
const runtimeDir = join(dir, "web", "dist-runtime");
const port = resolveConfiguredPort(home);
const build = readFileSync(join(dist, "index.html"), "utf8").match(/assets\\/(index-[^"]+\\.js)/)?.[1];
const startedAt = Date.now();
const srv = createServer((req, res) => {
	const url = new URL(req.url || "/", "http://127.0.0.1");
	if (url.pathname === "/api/health") {
		res.writeHead(200, { "content-type": "application/json" });
		const rel = releaseIdentity(dir, home, build);
		if (${JSON.stringify(opts?.fakeUpstreamSha ?? "")}) {
			(rel as any).upstreamSha = ${JSON.stringify(opts?.fakeUpstreamSha ?? "")};
		}
		return res.end(JSON.stringify({ ok: true, pid: process.pid, startedAt, release: rel }));
	}
	if (url.pathname === "/api/config/file") {
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ observational: true, ver: "${ver}" }));
	}
	if (url.pathname === "/api/behavior") {
		const isCanary = process.env.LOG_CANARY === "1";
		const bad = ${Boolean(opts?.behaviorFailAlways)} || (!isCanary && ${Boolean(opts?.behaviorFailOnLive)});
		res.writeHead(bad ? 500 : 200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ ok: !bad, ver: "${ver}", canary: isCanary }));
	}
	if (url.pathname.startsWith("/artifact-runtime/")) {
		if (${Boolean(opts?.breakRuntimeServe)}) return res.writeHead(404).end("broken runtime");
		const f = normalize(join(runtimeDir, url.pathname.slice("/artifact-runtime/".length)));
		if (!f.startsWith(runtimeDir) || !existsSync(f)) return res.writeHead(404).end();
		res.writeHead(200, { "content-type": "text/javascript" });
		return res.end(readFileSync(f));
	}
	const f = normalize(join(dist, url.pathname === "/" ? "index.html" : url.pathname));
	if (!f.startsWith(dist) || !existsSync(f)) return res.writeHead(404).end();
	res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html" : "text/javascript" });
	return res.end(readFileSync(f));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
		);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", `release ${ver}`);
		return git(repo, "rev-parse", "HEAD");
	};

	const paths = deployPaths({ repo, home });
	const cleanup = () => {
		killServer();
		rmSync(root, { recursive: true, force: true });
	};
	const fixture: Fixture = {
		root,
		repo,
		home,
		port,
		paths,
		restartCmd: restartScript,
		faultFile,
		pidFile,
		commitRelease,
		killServer,
		cleanup,
	};
	activeFixtures.push(fixture);
	return fixture;
};

afterEach(() => {
	while (activeFixtures.length) activeFixtures.pop()!.cleanup();
	delete process.env.LOG_RESTART_CMD;
	delete process.env.REXCEL_PORT;
});

describe("release reliability (disposable harness)", () => {
	test("isolated candidate build, manifest completeness, dev mutation immunity, schema & settings checks", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");

		const res1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(res1.ok, true);

		const liveDir = realpathSync(fx.paths.live);
		const m1 = readReleaseManifest(liveDir)!;
		assert.equal(m1.sha, sha1);
		assert.equal(m1.client.buildId, "index-v1.js");
		assert.ok(m1.client.assetCount >= 5);
		assert.equal(m1.client.runtimeProbe, "ui.js");
		assert.equal(m1.deps.patches.length, 1);
		assert.equal(m1.schema.durableVersion, 3);
		assert.equal(m1.settings.generation, 1);

		// Isolated from development checkout: dev has no web/dist and live node_modules stays under <home>/deps.
		assert.equal(existsSync(join(fx.repo, "web", "dist")), false);
		assert.equal(realpathSync(join(liveDir, "node_modules")).startsWith(realpathSync(fx.paths.deps)), true);

		// Mutating dev web/dist and web/dist-runtime never affects the running isolated release.
		mkdirSync(join(fx.repo, "web", "dist", "assets"), { recursive: true });
		mkdirSync(join(fx.repo, "web", "dist-runtime"), { recursive: true });
		writeFileSync(join(fx.repo, "web", "dist", "index.html"), "POISONED-DEV");
		writeFileSync(join(fx.repo, "web", "dist-runtime", "ui.js"), "POISONED-DEV");
		const liveHtml = await (await fetch(`http://127.0.0.1:${fx.port}/`)).text();
		const liveRt = await (await fetch(`http://127.0.0.1:${fx.port}/artifact-runtime/ui.js`)).text();
		assert.ok(liveHtml.includes("index-v1.js"));
		assert.ok(liveRt.includes('runtimeVer = "v1"'));

		// Live /api/health reports exact release identity on configured non-4747 port.
		const health = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.equal(health.ok, true);
		assert.equal(health.release.id, m1.releaseId);
		assert.equal(health.release.sha, sha1);
		assert.equal(health.release.clientBuild, "index-v1.js");
		assert.equal(health.release.settingsGeneration, 1);

		// Incompatible DB schema refuses candidate BEFORE touching live.
		const db = new DatabaseSync(join(fx.home, "log.sqlite"));
		db.exec("UPDATE durable_schema SET version = 99");
		db.close();
		assert.throws(() => stageCandidate(fx.paths, sha1), /unsupported durable_schema version 99/);

		// Restore DB schema, then test incompatible settings generation against candidate config schema.
		const db2 = new DatabaseSync(join(fx.home, "log.sqlite"));
		db2.exec("UPDATE durable_schema SET version = 3");
		db2.close();
		const shaBadCfg = fx.commitRelease("v2-badcfg", { rejectModel: true });
		assert.throws(() => stageCandidate(fx.paths, shaBadCfg), /settings generation 1 incompatible/);
		assert.equal(realpathSync(fx.paths.live), liveDir);
	});

	test("stale healthy process and non-zero restart exit are rejected; prior complete release recovers", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);
		const v1Dir = realpathSync(fx.paths.live);

		const sha2 = fx.commitRelease("v2");

		// Challenge A: restart exits 0 but leaves stale healthy v1 process running on port.
		writeFileSync(fx.faultFile, "stale-healthy-once");
		const staleRes = await promoteSync(fx.paths, sha2, { timeoutMs: 1200 });
		assert.equal(staleRes.ok, false);
		assert.equal(staleRes.rolledBack, true);
		assert.equal(staleRes.recovered, true);
		assert.equal(staleRes.recoveredReleaseId, r1.releaseId);
		assert.match(staleRes.reason ?? "", /stale healthy process/);
		assert.equal(realpathSync(fx.paths.live), v1Dir);

		// Challenge B: restart exits non-zero.
		writeFileSync(fx.faultFile, "exit-nonzero-once");
		const exitRes = await promoteSync(fx.paths, sha2, { timeoutMs: 3000 });
		assert.equal(exitRes.ok, false);
		assert.equal(exitRes.rolledBack, true);
		assert.equal(exitRes.recovered, true);
		assert.match(exitRes.reason ?? "", /restart exited 1/);
		assert.equal(realpathSync(fx.paths.live), v1Dir);
	});

	test("failed frontend (build failure & runtime asset 404) rolls back complete release with v1 assets intact", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);
		const v1Dir = realpathSync(fx.paths.live);
		const pidBefore = Number(readFileSync(fx.pidFile, "utf8").trim());

		// A: Frontend build failure fails in staging before touching live or restarting.
		const shaBuildFail = fx.commitRelease("v2-fe-fail", { failFrontendBuild: true });
		await assert.rejects(() => promoteSync(fx.paths, shaBuildFail, { timeoutMs: 3000 }), /frontend build failed/);
		assert.equal(realpathSync(fx.paths.live), v1Dir);
		assert.equal(Number(readFileSync(fx.pidFile, "utf8").trim()), pidBefore);

		// B: Candidate builds and answers /api/health 200, but /artifact-runtime/ui.js 404s.
		// First, canary catches it BEFORE touching live or restarting.
		const shaRtFail = fx.commitRelease("v2-rt-404", { breakRuntimeServe: true });
		const canaryCatch = await promoteSync(fx.paths, shaRtFail, { timeoutMs: 1500 });
		assert.equal(canaryCatch.ok, false);
		assert.equal(canaryCatch.rolledBack, false);
		assert.match(canaryCatch.reason ?? "", /canary failed.*\/artifact-runtime\/ui\.js status=404/);
		assert.equal(realpathSync(fx.paths.live), v1Dir);
		assert.equal(Number(readFileSync(fx.pidFile, "utf8").trim()), pidBefore);

		// Second, if a runtime asset 404 manifests post-swap on live, promotion rolls back complete v1.
		const rtRes = await promoteSync(fx.paths, shaRtFail, { timeoutMs: 1500, skipCanary: true });
		assert.equal(rtRes.ok, false);
		assert.equal(rtRes.rolledBack, true);
		assert.equal(rtRes.recovered, true);
		assert.equal(rtRes.recoveredReleaseId, r1.releaseId);
		assert.match(rtRes.reason ?? "", /\/artifact-runtime\/ui\.js status=404/);

		// Complete v1 release (server SHA + frontend HTML + entry JS + runtime bundle) recovered; no v2 assets leaked.
		const base = `http://127.0.0.1:${fx.port}`;
		const html = await (await fetch(`${base}/`)).text();
		const js = await (await fetch(`${base}/assets/index-v1.js`)).text();
		const rt = await (await fetch(`${base}/artifact-runtime/ui.js`)).text();
		assert.ok(html.includes("index-v1.js"));
		assert.ok(js.includes("client-v1"));
		assert.ok(rt.includes('runtimeVer = "v1"'));
	});

	test("simultaneous promotions are serialized through restart by deploy.lock", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		assert.equal((await promoteSync(fx.paths, sha1, { timeoutMs: 8000 })).ok, true);

		const sha2 = fx.commitRelease("v2");
		const sha3 = fx.commitRelease("v3");
		writeFileSync(fx.faultFile, "slow-normal");

		const deployScript = join(REAL_REPO, "scripts", "deploy.ts");
		const env = { ...process.env, LOG_HOME: fx.home, LOG_REPO: fx.repo, LOG_RESTART_CMD: fx.restartCmd };
		const p1 = spawn(BUN, [deployScript, sha2, "--sync"], { env });
		let p1Err = "";
		p1.stderr.on("data", (d) => (p1Err += String(d)));

		// Wait until p1 holds deploy.lock, then launch simultaneous promotion p2.
		const lockDeadline = Date.now() + 5000;
		while (!existsSync(fx.paths.lockDir) && Date.now() < lockDeadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(existsSync(fx.paths.lockDir), true);

		const p2 = spawnSync(BUN, [deployScript, sha3, "--sync"], { env, encoding: "utf8" });
		const p1Code = await new Promise<number | null>((resolve) => p1.on("close", resolve));

		assert.equal(p2.status, 2);
		assert.match(p2.stderr, /promotion lock held/);
		assert.equal(p1Code, 0);
		assert.equal(p1Err, "");
		assert.equal(existsSync(fx.paths.lockDir), false);
		assert.equal(readReleaseManifest(realpathSync(fx.paths.live))?.sha, sha2);
	});

	test("queued mail and interrupted workers survive failed promotion + rollback cleanly", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);

		// 1. Enqueue real mail (one claimed-before-crash letter with sticky batchId + one unclaimed letter).
		post(16685, { text: "letter-before-crash", at: Date.now(), data: { from: 16670, kind: "ask" } }, fx.home);
		const crashedDeliver = async () => {
			throw new Error("simulated crash before ack");
		};
		await assert.rejects(() => flushMailbox({ cid: 16685, home: fx.home, deliver: crashedDeliver }), /simulated crash/);
		const claimedBatchId = mailbox(16685, fx.home)[0]?.batchId;
		assert.equal(typeof claimedBatchId, "string");
		post(16685, { text: "letter-during-window", at: Date.now(), data: { from: 16670, kind: "fyi" } }, fx.home);

		// 2. Create two real worker records: one running job whose runner gets SIGKILLed leaving child alive,
		//    and one finished-but-untold job.
		mkdirSync(join(fx.home, "jobs"), { recursive: true });
		const runnerProc = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
		const childProc = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
		const runnerExited = new Promise<void>((resolve) => runnerProc.once("exit", () => resolve()));
		const childExited = new Promise<string>((resolve) =>
			childProc.once("exit", (code, sig) => resolve(sig ?? `code:${code}`)),
		);
		runnerProc.unref();
		childProc.unref();
		const runningJob: RunRecord = {
			id: "run-20261224-120000-interrupted",
			runner: "structured",
			kind: "shell",
			name: "interrupted-worker",
			cwd: "/tmp",
			cmd: "sleep 300",
			from: "16685",
			outcome: "running",
			set: Date.now() - 5000,
			start: Date.now() - 4000,
			pid: runnerProc.pid,
			child: childProc.pid,
			logFile: join(fx.home, "jobs", "run-20261224-120000-interrupted.log"),
			progress: { turns: 0 },
			runs: [{ start: Date.now() - 4000 }],
			events: [{ at: Date.now() - 4000, kind: "working" }],
		};
		const untoldJob: RunRecord = {
			id: "run-20261224-120001-untold",
			runner: "structured",
			kind: "shell",
			name: "untold-worker",
			cwd: "/tmp",
			cmd: "echo ok",
			from: "16685",
			outcome: "DONE",
			result: "ok",
			set: Date.now() - 3000,
			start: Date.now() - 2500,
			end: Date.now() - 1000,
			closed: Date.now() - 1000,
			closedBy: "DONE",
			logFile: join(fx.home, "jobs", "run-20261224-120001-untold.log"),
			progress: { turns: 0 },
			runs: [{ start: Date.now() - 2500, end: Date.now() - 1000, outcome: "DONE", result: "ok" }],
			events: [{ at: Date.now() - 1000, kind: "closed", text: "DONE: ok" }],
		};
		const store = openJobStore(fx.home);
		for (const j of [runningJob, untoldJob]) store.write(j);

		// Interrupt the worker's runner PID right as a failing live promotion runs and rolls back.
		process.kill(runnerProc.pid!, "SIGKILL");
		await runnerExited;
		const shaCrash = fx.commitRelease("v2-crash", { crashOnBoot: true });
		const crashRes = await promoteSync(fx.paths, shaCrash, { timeoutMs: 1200, skipCanary: true });
		assert.equal(crashRes.ok, false);
		assert.equal(crashRes.rolledBack, true);
		assert.equal(crashRes.recovered, true);

		// Verify queued mail survived rollback intact and delivers with the same sticky batchId, then drains.
		const deliveredBatches: { requestId: string; text: string }[] = [];
		await flushMailbox({
			cid: 16685,
			home: fx.home,
			deliver: async (_cid, text, _box, requestId) => {
				deliveredBatches.push({ requestId, text });
			},
		});
		assert.equal(deliveredBatches.length, 2);
		assert.equal(deliveredBatches[0].requestId, `mail:${claimedBatchId}`);
		assert.ok(deliveredBatches[0].text.includes("letter-before-crash"));
		assert.ok(deliveredBatches[1].text.includes("letter-during-window"));
		assert.equal(mailbox(16685, fx.home).length, 0);

		const dbCheck = new DatabaseSync(join(fx.home, "log.sqlite"), { readOnly: true });
		const unreadBb = dbCheck.prepare("SELECT count(*) AS c FROM blackboard WHERE status != 'read'").get() as { c: number };
		dbCheck.close();
		assert.equal(unreadBb.c, 0);

		// Verify interrupted worker's child is reaped & settled FAILED, and untold job is delivered once.
		const toldIds: string[] = [];
		await sweepRuns(async (job) => {
			toldIds.push(`${job.id}:${job.outcome}`);
		}, fx.home);
		assert.ok(toldIds.includes("run-20261224-120000-interrupted:FAILED"));
		assert.ok(toldIds.includes("run-20261224-120001-untold:DONE"));

		const settledInterrupted = JSON.parse(readFileSync(join(fx.home, "jobs", "run-20261224-120000-interrupted.json"), "utf8")) as RunRecord;
		assert.equal(settledInterrupted.events.some((e) => e.kind === "reaped"), true);
		const exitReason = await Promise.race([
			childExited,
			new Promise<string>((resolve) => setTimeout(() => resolve("still-alive"), 2000)),
		]);
		assert.notEqual(exitReason, "still-alive");
	});

	test("Log-independent recovery (scripts/recover.sh) restores prior complete release while Log is dead", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);
		const v1Dir = realpathSync(fx.paths.live);

		// Stage a broken v2 release, kill Log completely, and manually point live -> broken v2 (with live-prev -> v1).
		const shaBroken = fx.commitRelease("v2-dead", { crashOnBoot: true });
		const stagedBroken = stageCandidate(fx.paths, shaBroken);
		fx.killServer();
		rmSync(fx.paths.prev, { force: true });
		rmSync(fx.paths.live, { force: true });
		execFileSync("ln", ["-s", v1Dir, fx.paths.prev]);
		execFileSync("ln", ["-s", stagedBroken.dir, fx.paths.live]);

		// Run pure POSIX sh recovery script while Log is dead (no Bun/Node/Log API).
		const rec = spawnSync("/bin/sh", [join(REAL_REPO, "scripts", "recover.sh")], {
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				LOG_HOME: fx.home,
				LOG_RESTART_CMD: fx.restartCmd,
				LOG_RECOVER_TIMEOUT_S: "10",
			},
		});
		assert.equal(rec.status, 0, rec.stderr);
		assert.equal(realpathSync(fx.paths.live), v1Dir);

		const health = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.equal(health.ok, true);
		assert.equal(health.release.id, r1.releaseId);
		assert.equal(health.release.clientBuild, "index-v1.js");
	});

	test("rehearses scripts/rebuild-installation.sh before promotion and aborts on failure before touching live", async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const marker = join(fx.root, "rehearse.log");

		const sha1 = fx.commitRelease("v1", {
			rebuildScript: `#!/bin/sh\necho "rehearse:$LOG_REBUILD_REV" >> "${marker}"\nexit 0\n`,
		});
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);
		const v1Dir = realpathSync(fx.paths.live);
		const pidBefore = Number(readFileSync(fx.pidFile, "utf8").trim());
		assert.ok(readFileSync(marker, "utf8").includes(`rehearse:${sha1}`));

		// Failing rebuild rehearsal blocks promotion BEFORE canary, swap, or restart.
		const shaBad = fx.commitRelease("v2-bad-rebuild", {
			rebuildScript: `#!/bin/sh\necho "shared file drift detected" >&2\nexit 1\n`,
		});
		const rBad = await promoteSync(fx.paths, shaBad, { timeoutMs: 5000 });
		assert.equal(rBad.ok, false);
		assert.equal(rBad.rolledBack, false);
		assert.match(rBad.reason ?? "", /rebuild-installation rehearsal exited 1.*shared file drift detected/);
		assert.equal(realpathSync(fx.paths.live), v1Dir);
		assert.equal(Number(readFileSync(fx.pidFile, "utf8").trim()), pidBefore);
	});

	test("polite drain waits for active turns, never for log.engine worker jobs; strictDrain keeps the old wall", { timeout: 60_000 }, async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;
		const sha1 = fx.commitRelease("v1");
		const r1 = await promoteSync(fx.paths, sha1, { timeoutMs: 8000 });
		assert.equal(r1.ok, true);
		const v1Dir = realpathSync(fx.paths.live);
		const pidBefore = Number(readFileSync(fx.pidFile, "utf8").trim());

		// Seed an active conversation submission and a live running worker job.
		const db = new DatabaseSync(join(fx.home, "log.sqlite"));
		db.prepare("INSERT INTO submissions (id, conversation_id, request_id, status) VALUES (101, 1, 'req-active', 'placed')").run();
		db.close();
		mkdirSync(join(fx.home, "jobs"), { recursive: true });
		const liveWorker = spawn("sleep", ["60"], { stdio: "ignore" });
		const jobPath = join(fx.home, "jobs", "run-active.json");
		writeFileSync(
			jobPath,
			JSON.stringify({ id: "run-active", name: "encode-1", outcome: "running", pid: liveWorker.pid }),
		);

		try {
			const snap = readActiveWork(fx.home);
			assert.equal(snap.activeSubmissions.length, 1);
			assert.equal(snap.activeJobs.length, 1);

			// Polite grace expiry proceeds (pi-durable resumes the turn) and reports, but never waits on, the job.
			const polite = await drainActiveWork(fx.home, { timeoutMs: 300 });
			assert.equal(polite.ok, true);
			assert.ok(polite.ok && polite.graceExpired && polite.pendingSubmissions === 1 && polite.activeJobs === 1);

			// Explicit strictDrain refuses cleanly on timeout without touching live or restarting.
			const sha2 = fx.commitRelease("v2");
			const blocked = await promoteSync(fx.paths, sha2, { timeoutMs: 5000, drainTimeoutMs: 350, strictDrain: true });
			assert.equal(blocked.ok, false);
			assert.equal(blocked.rolledBack, false);
			assert.match(blocked.reason ?? "", /drain timeout.*1 active conversation submission.*1 active job/);
			assert.equal(realpathSync(fx.paths.live), v1Dir);
			assert.equal(Number(readFileSync(fx.pidFile, "utf8").trim()), pidBefore);

			// A quick turn finishing mid-grace ends the wait at once; the Rex job is reported, not waited on.
			setTimeout(() => {
				const dbClear = new DatabaseSync(join(fx.home, "log.sqlite"));
				dbClear.prepare("UPDATE submissions SET status = 'done' WHERE id = 101").run();
				dbClear.close();
			}, 300);
			const quick = await drainActiveWork(fx.home, { timeoutMs: 6000 });
			assert.ok(quick.ok && !quick.graceExpired && quick.pendingSubmissions === 0 && quick.activeJobs === 1);
			assert.ok(quick.ok && quick.waitedMs >= 250 && quick.waitedMs < 6000, `waited ${quick.ok && quick.waitedMs}ms`);

			// The deploy lands while the Rex job keeps running.
			const drainedRes = await promoteSync(fx.paths, sha2, { timeoutMs: 8000 });
			assert.equal(drainedRes.ok, true);
			assert.equal(readReleaseManifest(realpathSync(fx.paths.live))?.sha, sha2);
			assert.equal(readActiveWork(fx.home).activeJobs.length, 1);
			assert.match(readFileSync(fx.paths.logFile, "utf8"), /1 worker job\(s\) keep running under log\.engine/);

			// Only Rex jobs active: no wait at all.
			const jobsOnly = await drainActiveWork(fx.home, { timeoutMs: 5000 });
			assert.ok(jobsOnly.ok && !jobsOnly.graceExpired && jobsOnly.activeJobs === 1 && jobsOnly.waitedMs < 1000);

			// A long turn outlives the grace period: the deploy still lands and leaves it to pi-durable.
			const db2 = new DatabaseSync(join(fx.home, "log.sqlite"));
			db2.prepare("INSERT INTO submissions (id, conversation_id, request_id, status) VALUES (102, 1, 'req-long', 'placed')").run();
			db2.close();
			const sha3 = fx.commitRelease("v3");
			const graceRes = await promoteSync(fx.paths, sha3, { timeoutMs: 8000, drainTimeoutMs: 300 });
			assert.equal(graceRes.ok, true);
			assert.equal(readReleaseManifest(realpathSync(fx.paths.live))?.sha, sha3);
			assert.match(readFileSync(fx.paths.logFile, "utf8"), /1 submission\(s\) still active.*pi-durable resumes them/);
		} finally {
			try {
				liveWorker.kill("SIGKILL");
			} catch {}
		}
	});

	test("grace period defaults to system.deployDrainSec from the active config", async () => {
		const home = mkdtempSync(join(tmpdir(), "drain-config-"));
		const saved = process.env.LOG_DRAIN_TIMEOUT_MS;
		delete process.env.LOG_DRAIN_TIMEOUT_MS;
		try {
			assert.equal(deployConf("system.deployDrainSec", home), 15);
			assert.equal(deployConf("system.keepReleases", home), 5);
			writeFileSync(join(home, "config.json"), JSON.stringify({ "system.deployDrainSec": 0, "system.keepReleases": 1 }));
			assert.equal(deployConf("system.deployDrainSec", home), 0);
			assert.equal(deployConf("system.keepReleases", home), 5); // below min 2 counts as default
			const db = new DatabaseSync(join(home, "log.sqlite"));
			db.exec("CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, request_id TEXT, status TEXT)");
			db.prepare("INSERT INTO submissions (id, conversation_id, request_id, status) VALUES (1, 1, 'r', 'placed')").run();
			db.close();
			const d = await drainActiveWork(home);
			assert.ok(d.ok && d.graceExpired && d.pendingSubmissions === 1 && d.waitedMs < 1000);
		} finally {
			if (saved === undefined) delete process.env.LOG_DRAIN_TIMEOUT_MS;
			else process.env.LOG_DRAIN_TIMEOUT_MS = saved;
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("retention keeps newest releases plus live, prev and last-good, and prunes unreferenced deps", () => {
		const home = mkdtempSync(join(tmpdir(), "retain-"));
		try {
			const p = deployPaths({ repo: REAL_REPO, home });
			const mkDeps = (key: string) => {
				mkdirSync(join(p.deps, key, "node_modules"), { recursive: true });
				return join(p.deps, key, "node_modules");
			};
			const ids: string[] = [];
			for (let i = 1; i <= 8; i++) {
				const id = `20260101-00000${i}-000-abc000${i}`;
				const dir = join(p.releases, id);
				mkdirSync(join(dir, "web"), { recursive: true });
				writeFileSync(join(dir, "release.json"), JSON.stringify({ releaseId: id, createdAt: 1000 * i, deps: { rootDepsHash: `h${i}`, webDepsHash: null } }));
				symlinkSync(mkDeps(`root-h${i}`), join(dir, "node_modules"));
				symlinkSync(mkDeps(i % 2 ? "web-odd" : "web-even"), join(dir, "web", "node_modules"));
				ids.push(id);
			}
			mkDeps("root-orphan");
			mkdirSync(join(p.releases, ".staging-x-1"), { recursive: true });
			mkdirSync(join(p.releases, "legacy-no-manifest"), { recursive: true });
			mkdirSync(join(p.deps, ".tmp-root-inflight-1"), { recursive: true });
			symlinkSync(join(p.releases, ids[7]), p.live);
			symlinkSync(join(p.releases, ids[1]), p.prev);
			writeFileSync(p.goodRelease, `${ids[0]}\n`);

			// Everything is fresh: nothing is pruned inside the grace window.
			assert.deepEqual(retainReleases(p, { keep: 3 }).removedReleases, []);

			const out = retainReleases(p, { keep: 3, graceMs: 0 });
			assert.deepEqual(out.errors, []);
			assert.deepEqual(out.removedReleases.sort(), [ids[2], ids[3], ids[4]].sort());
			const left = readdirSync(p.releases).sort();
			assert.deepEqual(left, [".staging-x-1", ids[0], ids[1], ids[5], ids[6], ids[7], "legacy-no-manifest"].sort());
			assert.deepEqual(out.removedDeps.sort(), ["root-h3", "root-h4", "root-h5", "root-orphan"]);
			assert.ok(existsSync(join(p.deps, "web-odd")) && existsSync(join(p.deps, "web-even")));
			assert.ok(existsSync(join(p.deps, ".tmp-root-inflight-1")), "in-flight store builds get a day");
			assert.equal(realpathSync(p.live), realpathSync(join(p.releases, ids[7])));
			// Idempotent once at equilibrium.
			assert.deepEqual(retainReleases(p, { keep: 3, graceMs: 0 }).removedReleases, []);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test(
		"snapshots external LOG_INSTANCE and verifies both release.sha and release.instanceSha plus affected behavior on canary, live, and isolated rollback",
		{ timeout: 25_000 },
		async () => {
		const fx = await makeFixture();
		process.env.LOG_RESTART_CMD = fx.restartCmd;

		const instanceRepo = join(fx.root, "instance-repo");
		mkdirSync(join(instanceRepo, "plugins"), { recursive: true });
		git(instanceRepo, "init", "-q", "-b", "main");

		const commitInstance = (instVer: string) => {
			writeFileSync(join(instanceRepo, "profile.json"), JSON.stringify({ launchPrefix: "demo.inst." }, null, 2) + "\n");
			writeFileSync(join(instanceRepo, "plugins", "marker.json"), JSON.stringify({ instVer }) + "\n");
			git(instanceRepo, "add", "-A");
			git(instanceRepo, "commit", "-q", "-m", `instance ${instVer}`);
			return git(instanceRepo, "rev-parse", "HEAD");
		};

		const verifyBehavior = async (base: string, manifest: any) => {
			const res = await fetch(`${base}/api/behavior`, { signal: AbortSignal.timeout(2500) });
			if (res.status !== 200) return { ok: false as const, reason: `/api/behavior status=${res.status}` };
			const body = (await res.json()) as { ok: boolean; ver: string; instVer?: string };
			if (!body.ok) return { ok: false as const, reason: `/api/behavior ok=false` };
			const h = (await (await fetch(`${base}/api/health`)).json()) as any;
			if (manifest.instanceSha && h.release?.instanceSha !== manifest.instanceSha) {
				return { ok: false as const, reason: `instanceSha mismatch` };
			}
			return { ok: true as const };
		};

		const commitRelease = (
			ver: string,
			opts?: { behaviorFailAlways?: boolean; behaviorFailOnLive?: boolean; fakeInstanceSha?: string },
		) => {
			mkdirSync(join(fx.repo, "server"), { recursive: true });
			mkdirSync(join(fx.repo, "web"), { recursive: true });
			mkdirSync(join(fx.repo, "patches"), { recursive: true });
			writeFileSync(join(fx.repo, "server", "release.ts"), readFileSync(join(REAL_REPO, "server", "release.ts"), "utf8"));
			writeFileSync(
				join(fx.repo, "package.json"),
				JSON.stringify({ name: "log-server-fx", private: true, type: "module", scripts: {} }, null, 2) + "\n",
			);
			writeFileSync(join(fx.repo, "bun.lock"), `# lock ${ver}\n`);
			writeFileSync(join(fx.repo, "patches", "sample.patch"), `# patch ${ver}\n`);
			writeFileSync(join(fx.repo, "server", "config.ts"), `export const checked = (_k: string, v: unknown) => v;\n`);
			writeFileSync(
				join(fx.repo, "web", "package.json"),
				JSON.stringify({ name: "web-fx", private: true, type: "module", scripts: { build: "bun build.ts" } }, null, 2) + "\n",
			);
			writeFileSync(join(fx.repo, "web", "bun.lock"), `# web-lock ${ver}\n`);
			writeFileSync(
				join(fx.repo, "web", "build.ts"),
				`import { mkdirSync, rmSync, writeFileSync } from "node:fs";
rmSync("dist", { recursive: true, force: true });
rmSync("dist-runtime", { recursive: true, force: true });
mkdirSync("dist/assets", { recursive: true });
mkdirSync("dist-runtime", { recursive: true });
writeFileSync("dist/index.html", '<!doctype html><script type="module" src="/assets/index-${ver}.js"></script>');
writeFileSync("dist/assets/index-${ver}.js", 'console.log("client-${ver}");');
writeFileSync("dist/assets/style-${ver}.css", 'body{}');
writeFileSync("dist/assets/chunk1-${ver}.js", 'export const a = 1;');
writeFileSync("dist/assets/chunk2-${ver}.js", 'export const b = 2;');
writeFileSync("dist/assets/chunk3-${ver}.js", 'export const c = 3;');
writeFileSync("dist-runtime/ui.js", 'export const runtimeVer = "${ver}";');
`,
			);
			writeFileSync(
				join(fx.repo, "log.ts"),
				`import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join, normalize } from "node:path";
import { releaseIdentity, resolveConfiguredPort } from "./server/release.ts";
const dir = realpathSync(import.meta.dirname);
const home = process.env.LOG_HOME!;
const dist = join(dir, "web", "dist");
const runtimeDir = join(dir, "web", "dist-runtime");
const port = resolveConfiguredPort(home);
const build = readFileSync(join(dist, "index.html"), "utf8").match(/assets\\/(index-[^"]+\\.js)/)?.[1];
const markerPath = join(dir, "instance", "plugins", "marker.json");
const instVer = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, "utf8")).instVer : null;
const srv = createServer((req, res) => {
	const url = new URL(req.url || "/", "http://127.0.0.1");
	if (url.pathname === "/api/health") {
		const rel = releaseIdentity(dir, home, build);
		if (${JSON.stringify(opts?.fakeInstanceSha ?? "")}) (rel as any).instanceSha = ${JSON.stringify(opts?.fakeInstanceSha ?? "")};
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ ok: true, pid: process.pid, release: rel }));
	}
	if (url.pathname === "/api/config/file") {
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ observational: true, ver: "${ver}", instVer }));
	}
	if (url.pathname === "/api/behavior") {
		const isCanary = process.env.LOG_CANARY === "1";
		const bad = ${Boolean(opts?.behaviorFailAlways)} || (!isCanary && ${Boolean(opts?.behaviorFailOnLive)});
		res.writeHead(bad ? 500 : 200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ ok: !bad, ver: "${ver}", instVer }));
	}
	if (url.pathname.startsWith("/artifact-runtime/")) {
		const f = normalize(join(runtimeDir, url.pathname.slice("/artifact-runtime/".length)));
		if (!f.startsWith(runtimeDir) || !existsSync(f)) return res.writeHead(404).end();
		res.writeHead(200, { "content-type": "text/javascript" });
		return res.end(readFileSync(f));
	}
	const f = normalize(join(dist, url.pathname === "/" ? "index.html" : url.pathname));
	if (!f.startsWith(dist) || !existsSync(f)) return res.writeHead(404).end();
	res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html" : "text/javascript" });
	return res.end(readFileSync(f));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
			);
			git(fx.repo, "add", "-A");
			git(fx.repo, "commit", "-q", "-m", `release ${ver}`);
			return git(fx.repo, "rev-parse", "HEAD");
		};

		// 1. Promote v1 with inst-v1: canary + live verify BOTH sha and instanceSha + snapshotted instance marker.
		const instV1 = commitInstance("inst-v1");
		const v1 = commitRelease("v1");
		const r1 = await promoteSync(fx.paths, v1, { timeoutMs: 8000, instanceDir: instanceRepo, behaviorCheck: verifyBehavior });
		assert.equal(r1.ok, true);
		const h1 = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.equal(h1.release.sha, v1);
		assert.equal(h1.release.instanceSha, instV1);
		const beh1 = (await (await fetch(`http://127.0.0.1:${fx.port}/api/behavior`)).json()) as any;
		assert.equal(beh1.instVer, "inst-v1");
		const pid1 = h1.pid;

		// 2. Wrong instanceSha is rejected by canary before touching live.
		const instV2 = commitInstance("inst-v2");
		const vBadInst = commitRelease("v2-bad-inst", { fakeInstanceSha: "0".repeat(40) });
		const rBadInst = await promoteSync(fx.paths, vBadInst, { timeoutMs: 2000, instanceDir: instanceRepo, behaviorCheck: verifyBehavior });
		assert.equal(rBadInst.ok, false);
		assert.equal(rBadInst.rolledBack, false);
		assert.match(rBadInst.reason ?? "", /canary failed.*release\.instanceSha mismatch/);
		assert.equal(((await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any).pid, pid1);

		// 3. Affected-behavior failure on canary blocks promotion before touching live.
		const vBadBeh = commitRelease("v2-bad-beh", { behaviorFailAlways: true });
		const rBadBeh = await promoteSync(fx.paths, vBadBeh, { timeoutMs: 2000, instanceDir: instanceRepo, behaviorCheck: verifyBehavior });
		assert.equal(rBadBeh.ok, false);
		assert.equal(rBadBeh.rolledBack, false);
		assert.match(rBadBeh.reason ?? "", /canary failed.*affected behavior check failed.*status=500/);

		// 4. Live-only behavioral regression passes canary, fails on live, and auto-rolls back to v1 + inst-v1.
		const vLiveReg = commitRelease("v2-live-reg", { behaviorFailOnLive: true });
		const rLiveReg = await promoteSync(fx.paths, vLiveReg, { timeoutMs: 2500, instanceDir: instanceRepo, behaviorCheck: verifyBehavior });
		assert.equal(rLiveReg.ok, false);
		assert.equal(rLiveReg.rolledBack, true);
		assert.equal(rLiveReg.recovered, true);
		assert.equal(rLiveReg.recoveredReleaseId, r1.releaseId);
		const hAfterAutoRb = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.equal(hAfterAutoRb.release.sha, v1);
		assert.equal(hAfterAutoRb.release.instanceSha, instV1);

		// 5. Promote healthy v2 + inst-v2, then exercise explicit rollbackTo() and verify v1 + inst-v1 recover atomically.
		const v2 = commitRelease("v2");
		const r2 = await promoteSync(fx.paths, v2, { timeoutMs: 8000, instanceDir: instanceRepo, behaviorCheck: verifyBehavior });
		assert.equal(r2.ok, true);
		const h2 = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.equal(h2.release.sha, v2);
		assert.equal(h2.release.instanceSha, instV2);

		const rb = await rollbackTo(fx.paths, undefined, { timeoutMs: 8000, behaviorCheck: verifyBehavior });
		assert.equal(rb.ok, true);
		assert.equal(rb.releaseId, r1.releaseId);
		const hRb = (await (await fetch(`http://127.0.0.1:${fx.port}/api/health`)).json()) as any;
		assert.notEqual(hRb.pid, h2.pid);
		assert.equal(hRb.release.sha, v1);
		assert.equal(hRb.release.instanceSha, instV1);
		const behRb = (await (await fetch(`http://127.0.0.1:${fx.port}/api/behavior`)).json()) as any;
		assert.equal(behRb.ok, true);
		assert.equal(behRb.ver, "v1");
		assert.equal(behRb.instVer, "inst-v1");
	});
});
