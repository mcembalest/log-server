import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { change } from "../server/config.ts";
import { append, stateDb } from "../server/state.ts";
import { admissionBlockers, computeCommand, hostCapacity, readQuotaPressure, resetDiskSamples, sampleDisk, shellEnvironment, threadBudget, workerPath } from "./capacity.ts";

test("recognize direct and wrapped encodes without claiming probes, prompts or stream copies", () => {
	for (const command of [
		"ffmpeg -i in.mov out.mp4",
		"ffmpeg -i a -c:a copy -c:v libx264 b",
		"A=1 /opt/bin/blender scene -f 4",
		"HandBrakeCLI -i file",
		"nice -n 10 /opt/homebrew/bin/ffmpeg -i in.mov out.mp4",
		"env FOO=1 caffeinate -is -- ffmpeg -i in.mov out.mp4",
		"cd /tmp && timeout 60s x265 --input raw.y4m -o out.hevc",
		"bash -o pipefail -lc 'nice -n 5 ffmpeg -i a.mov b.mp4'",
		"sh -c \"cd work && nohup HandBrakeCLI -i in.mkv -o out.mp4\"",
		"ionice -c 3 taskset -c 0-3 x264 in.y4m -o out.264",
		"set -euo pipefail\ncd /tmp\n/usr/local/bin/reel render track2.json",
	]) {
		assert.ok(computeCommand(command), `expected heavy: ${command}`);
	}
	for (const command of [
		"ffprobe file",
		"echo ffmpeg -i file",
		"echo 'ffmpeg -i in.mov out.mp4'",
		"sh -c 'echo ffmpeg -i in.mov out.mp4'",
		"ffmpeg -version",
		"ffmpeg -i a -c copy b",
		"nice -n 5 env A=1 ffmpeg -i a -c:v copy b",
		"command -v ffmpeg",
		"nice -n 5 ffprobe in.mov",
		"python3 -c 'print(\"ffmpeg -i a b\")'",
		"cat scene.blend",
	]) {
		assert.ok(!computeCommand(command), `expected light: ${command}`);
	}
});

test("heavy workers get headroom, scale down under memory tightness, and preserve submitting thread", () => {
	assert.equal(threadBudget(8, 0), 4);
	assert.equal(threadBudget(8, 5), 2);
	assert.equal(threadBudget(1, 12), 1);
	assert.equal(threadBudget(8, 0, 500, 512), 1);
	assert.equal(threadBudget(8, 0, 800, 512), 2);
	const base = { REXCEL_THREAD: "3", OMP_NUM_THREADS: "2" };
	const env = shellEnvironment(base, { from: "4", heavy: true }, 3);
	assert.equal(env.REXCEL_THREAD, "4");
	assert.equal(env.OMP_NUM_THREADS, "2");
	assert.equal(env.OPENBLAS_NUM_THREADS, "3");
	assert.equal(env.LOG_JOB_THREADS, "3");
	assert.equal(base.REXCEL_THREAD, "3");
	assert.deepEqual(shellEnvironment(base, {}), { OMP_NUM_THREADS: "2" });
});

test("admission blockers isolate memory, disk and model quota pressure from unaffected work", () => {
	const now = Date.now();
	const cap = hostCapacity(undefined, {
		now,
		freeMiB: 200,
		totalMiB: 16384,
		minFreeMemMiB: 512,
		diskFreeMiB: 400,
		diskTotalMiB: 100000,
		minFreeDiskMiB: 1024,
		quotas: { anthropic: { reason: "5h window rejected", resetsAt: now + 60_000 } },
	});
	assert.equal(cap.pressure.memory, true);
	assert.equal(cap.pressure.disk, true);
	assert.equal(cap.workerThreads, 1);

	// Light shell job is never blocked by memory, disk, or model quota pressure
	assert.deepEqual(admissionBlockers({ kind: "shell", heavy: false }, cap), []);
	// Heavy shell job sees memory + disk pressure, not model quota
	const heavyBlockers = admissionBlockers({ kind: "shell", heavy: true }, cap);
	assert.equal(heavyBlockers.length, 2);
	assert.match(heavyBlockers[0], /memory/i);
	assert.match(heavyBlockers[1], /disk/i);
	// Claude agent sees anthropic quota; Gemini agent does not
	const claudeBlockers = admissionBlockers({ kind: "agent", model: "claude-sonnet-5-6" }, cap);
	assert.equal(claudeBlockers.length, 1);
	assert.match(claudeBlockers[0], /anthropic model quota/i);
	assert.deepEqual(admissionBlockers({ kind: "agent", model: "gemini-4-helium" }, cap), []);
});

test("readQuotaPressure reads local log_state and telemetry spans and clears after reset", () => {
	const home = mkdtempSync(join(tmpdir(), "cap-quota-"));
	try {
		stateDb(home);
		const now = 1_700_000_000_000;
		append("quota", { kind: "exhausted", provider: "google", resetsAt: now + 30_000, at: now - 1000 }, home, now - 1000);
		const tel = new DatabaseSync(join(home, "telemetry.sqlite"));
		tel.exec("CREATE TABLE telemetry_spans (started_us INTEGER, attributes TEXT)");
		tel.prepare("INSERT INTO telemetry_spans (started_us, attributes) VALUES (?, ?)").run(
			now * 1000,
			JSON.stringify({
				"quota.unified.5h.status": "rejected",
				"quota.unified.5h.utilization": 1,
				"quota.unified.5h.reset": Math.floor((now + 60_000) / 1000),
				"quota.unified.overage.in.use": "false",
			}),
		);
		tel.close();

		const active = readQuotaPressure(home, now);
		assert.ok(active.google);
		assert.ok(active.anthropic);
		// After reset windows pass, both clear automatically
		assert.deepEqual(readQuotaPressure(home, now + 120_000), {});
		// Explicit cleared row clears google before resetsAt
		append("quota", { kind: "cleared", provider: "google", at: now + 1000 }, home, now + 1000);
		const afterClear = readQuotaPressure(home, now + 2000);
		assert.equal(afterClear.google, undefined);
		assert.ok(afterClear.anthropic);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("workerPath appends existing user tool directories without overriding caller PATH", () => {
	const existing = new Set([
		"/Users/tester/.bun/bin",
		"/Users/tester/.local/bin",
		"/Users/tester/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
		"/opt/homebrew/bin",
	]);
	const out = workerPath("/custom/bin:/usr/bin:/opt/homebrew/bin", {
		home: "/Users/tester",
		platform: "darwin",
		dirExists: (p) => existing.has(p),
	});
	assert.deepEqual(out.split(":"), [
		"/custom/bin",
		"/usr/bin",
		"/opt/homebrew/bin",
		"/Users/tester/.bun/bin",
		"/Users/tester/.local/bin",
		"/Users/tester/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
	]);

	// Linux skips darwin-only dirs and nonexistent paths.
	const linuxOut = workerPath("/usr/bin", {
		home: "/home/tester",
		platform: "linux",
		dirExists: (p) => p === "/home/tester/.bun/bin",
	});
	assert.equal(linuxOut, "/usr/bin:/home/tester/.bun/bin");
});

test("capacity floors and quota ceiling come from config, with env and explicit opts overriding", () => {
	const home = mkdtempSync(join(tmpdir(), "cap-config-"));
	const saved = { mem: process.env.LOG_MIN_FREE_MEM_MIB, disk: process.env.LOG_MIN_FREE_DISK_MIB, util: process.env.LOG_MAX_QUOTA_UTILIZATION };
	delete process.env.LOG_MIN_FREE_MEM_MIB;
	delete process.env.LOG_MIN_FREE_DISK_MIB;
	delete process.env.LOG_MAX_QUOTA_UTILIZATION;
	try {
		stateDb(home);
		const base = { freeMiB: 1000, totalMiB: 16384, diskFreeMiB: 3000, diskTotalMiB: 100000, quotas: {} };
		const defaults = hostCapacity(home, base);
		assert.deepEqual(defaults.thresholds, { minFreeMemMiB: 512, minFreeDiskMiB: 1024, maxQuotaUtil: 0.98 });
		assert.equal(defaults.pressure.disk, false);

		change({ set: { "workers.minFreeMemMiB": 2048, "workers.minFreeDiskMiB": 4096, "workers.maxQuotaUtilPct": 80 } }, "test", home, undefined, { mirror: false });
		const tuned = hostCapacity(home, base);
		assert.deepEqual(tuned.thresholds, { minFreeMemMiB: 2048, minFreeDiskMiB: 4096, maxQuotaUtil: 0.8 });
		assert.equal(tuned.pressure.memory, true);
		assert.equal(tuned.pressure.disk, true);

		// Quota pressure at 85% now counts (ceiling 80%).
		const now = 1_700_000_000_000;
		append("quota", { kind: "pressure", provider: "google", utilization: 0.85, resetsAt: now + 60_000, at: now }, home, now);
		assert.ok(readQuotaPressure(home, now).google);

		process.env.LOG_MIN_FREE_DISK_MIB = "100";
		process.env.LOG_MAX_QUOTA_UTILIZATION = "0.9";
		const envd = hostCapacity(home, base);
		assert.equal(envd.thresholds.minFreeDiskMiB, 100);
		assert.equal(envd.thresholds.maxQuotaUtil, 0.9);
		assert.equal(readQuotaPressure(home, now).google, undefined);
		assert.equal(hostCapacity(home, { ...base, minFreeDiskMiB: 5000 }).thresholds.minFreeDiskMiB, 5000);
	} finally {
		for (const [k, v] of [["LOG_MIN_FREE_MEM_MIB", saved.mem], ["LOG_MIN_FREE_DISK_MIB", saved.disk], ["LOG_MAX_QUOTA_UTILIZATION", saved.util]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(home, { recursive: true, force: true });
	}
});

test("disk burn rate and time to exhaustion are sensed without blocking admission", () => {
	resetDiskSamples();
	const t0 = 1_700_000_000_000;
	// Too little history: no trend yet.
	assert.equal(sampleDisk("/probe", t0, 10_000), undefined);
	assert.equal(sampleDisk("/probe", t0 + 30_000, 9_900), undefined);
	// 1000 MiB gone over 5 minutes -> 200 MiB/min, 9000 MiB left -> 45 minutes.
	const trend = sampleDisk("/probe", t0 + 5 * 60_000, 9_000)!;
	assert.equal(trend.burnMiBPerMin, 200);
	assert.equal(trend.etaMinutes, 45);
	assert.equal(trend.windowMin, 5);
	// Free space growing: negative burn, no ETA.
	resetDiskSamples();
	sampleDisk("/grow", t0, 5_000);
	const grow = sampleDisk("/grow", t0 + 120_000, 5_600)!;
	assert.equal(grow.burnMiBPerMin, -300);
	assert.equal(grow.etaMinutes, undefined);

	// Surfaced on hostCapacity; a burning disk above the floor adds no admission blocker.
	resetDiskSamples();
	const opts = { diskPath: "/cap-trend", freeMiB: 8000, totalMiB: 16384, diskTotalMiB: 100000, minFreeMemMiB: 512, minFreeDiskMiB: 1024, quotas: {} };
	assert.equal(hostCapacity(undefined, { ...opts, now: t0, diskFreeMiB: 6000 }).diskTrend, undefined);
	const cap = hostCapacity(undefined, { ...opts, now: t0 + 10 * 60_000, diskFreeMiB: 5000 });
	assert.deepEqual(cap.diskTrend, { burnMiBPerMin: 100, etaMinutes: 50, windowMin: 10 });
	assert.equal(cap.pressure.disk, false);
	assert.deepEqual(admissionBlockers({ kind: "shell", heavy: true }, cap), []);
});
