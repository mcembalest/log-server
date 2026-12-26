import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { flushMailbox, post } from "../harness/mail.ts";
import { dailySource } from "../server/listeners.ts";
import { putJobRun, registerWaiting, supersedeLane } from "../server/runs.ts";
import { stateDb } from "../server/state.ts";
import { ownerCongestionSignal, readCongestion } from "./congestion.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

// Real production SQLite schema + jobs/<id>.json store fixture matching workers/runner.ts.
function makeProdHome() {
	const home = mkdtempSync(join(tmpdir(), "log-congestion-prod-"));
	mkdirSync(join(home, "jobs"), { recursive: true });
	stateDb(home);
	const putBackedRun = (rec: Record<string, unknown>) => {
		writeFileSync(join(home, "jobs", `${String(rec.id)}.json`), JSON.stringify(rec));
		putJobRun(rec, home);
	};
	return {
		home,
		putBackedRun,
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

describe("usage/congestion read model (production schema)", () => {
	it("never hides an old undelivered job behind 501 newer completed runs", () => {
		const fx = makeProdHome();
		const now = 1_800_000_000_000;
		try {
			// 1 old undelivered job (2 hours old) with a real backing jobs/<id>.json record.
			fx.putBackedRun({
				id: "run-old-undelivered",
				runner: "structured",
				name: "ancient-blocker",
				from: "101",
				outcome: "DONE",
				set: now - 3 * HOUR,
				start: now - 3 * HOUR,
				end: now - 2 * HOUR,
				result: "SECRET_RESULT_BODY_DO_NOT_LEAK",
				prompt: "SECRET_PROMPT_BODY_DO_NOT_LEAK",
			});

			// 501 newer completed & delivered runs.
			for (let i = 0; i < 501; i++) {
				const t = now - (501 - i) * 1000;
				putJobRun(
					{
						id: `run-newer-${String(i).padStart(4, "0")}`,
						runner: "structured",
						name: `batch-${i}`,
						from: "101",
						outcome: "DONE",
						set: t - 500,
						start: t - 400,
						end: t,
						told: t,
						closed: t,
						result: "ok",
					},
					fx.home,
				);
			}

			const probed: string[] = [];
			const snap = readCongestion({
				home: fx.home,
				now,
				hasJobFile: (id) => {
					probed.push(id);
					return id === "run-old-undelivered";
				},
			});
			// File probe is scoped strictly to candidate undelivered entries (never the 501 delivered rows).
			assert.deepEqual(probed, ["run-old-undelivered"]);
			assert.equal(snap.summary.blockedOwners, 1);
			assert.equal(snap.summary.awaitingDelivery, 1);
			assert.equal(snap.summary.missingBackingJobs, 0);
			assert.equal(snap.summary.oldestAwaitingDeliveryMs, 2 * HOUR);
			assert.equal(snap.owners[0]?.oldestBlocker?.id, "run-old-undelivered");

			// Verify zero raw content leaks (prompt / result bodies must never appear in UI payload).
			const serialized = JSON.stringify(snap);
			assert.doesNotMatch(serialized, /SECRET_RESULT_BODY_DO_NOT_LEAK/);
			assert.doesNotMatch(serialized, /SECRET_PROMPT_BODY_DO_NOT_LEAK/);
		} finally {
			fx.cleanup();
		}
	});

	it("distinguishes busy-and-draining from stalled delivery and keeps unrelated owners unaffected", () => {
		const fx = makeProdHome();
		const now = 1_800_000_000_000;
		const titles = new Map<number, string>([
			[101, "Alpha"],
			[202, "Beta"],
			[303, "Gamma"],
		]);
		try {
			// Alpha: busy and draining (1 running 2m, 1 fresh waiting 3m, 1 fresh undelivered 30s).
			fx.putBackedRun({ id: "run-a-run", runner: "structured", name: "encode-1", from: "101", outcome: "running", set: now - 3 * MIN, start: now - 2 * MIN });
			fx.putBackedRun({ id: "run-a-q", runner: "structured", name: "encode-2", from: "101", outcome: "waiting", set: now - 3 * MIN });
			fx.putBackedRun({ id: "run-a-d", runner: "structured", name: "encode-0", from: "101", outcome: "DONE", set: now - 4 * MIN, end: now - 30_000 });

			// Beta: stalled delivery (12m, 3 attempts) + failed awaiting delivery (18m).
			fx.putBackedRun({ id: "run-b-ok", runner: "structured", name: "build", from: "202", outcome: "DONE", set: now - 20 * MIN, end: now - 12 * MIN, deliveryAttempts: 3 });
			fx.putBackedRun({ id: "run-b-fail", runner: "structured", name: "tests", from: "202", outcome: "FAILED", set: now - 25 * MIN, end: now - 18 * MIN, deliveryAttempts: 2 });

			// Gamma: delivered DONE job (quiet; never inferred as approved).
			fx.putBackedRun({ id: "run-g-1", runner: "structured", name: "lint", from: "303", outcome: "VERIFIED", set: now - 20 * MIN, end: now - 10 * MIN, told: now - 10 * MIN, closed: now - 10 * MIN });

			const snap = readCongestion({ home: fx.home, now, titles });
			assert.equal(snap.summary.blockedOwners, 1);
			assert.equal(snap.summary.activeOwners, 1);
			assert.equal(snap.summary.review, "unknown");

			const alpha = snap.owners.find((o) => o.ownerId === 101)!;
			assert.equal(alpha.state, "active");
			assert.equal(alpha.review, "unknown");
			assert.equal(alpha.signal, null);

			const beta = snap.owners.find((o) => o.ownerId === 202)!;
			assert.equal(beta.state, "blocked");
			assert.equal(beta.awaitingDelivery.byOutcome.failed, 1);
			assert.equal(beta.awaitingDelivery.byOutcome.success, 1);
			assert.equal(beta.oldestBlocker?.id, "run-b-fail");
			assert.match(beta.signal ?? "", /blocked · Beta/);

			// Unrelated owners get no signal.
			assert.equal(ownerCongestionSignal(101, { home: fx.home, now, titles }).signal, null);
			assert.equal(ownerCongestionSignal(303, { home: fx.home, now, titles }).signal, null);
			assert.ok(ownerCongestionSignal(202, { home: fx.home, now, titles }).signal);
		} finally {
			fx.cleanup();
		}
	});

	it("counts keyed retry once, excludes replaced runs, and keeps siblings sharing a parent independent", () => {
		const fx = makeProdHome();
		const now = 1_800_000_000_000;
		try {
			// Keyed retry via real registerWaiting returns the exact same job id.
			const first = registerWaiting(
				{ id: "run-keyed-1", runner: "structured", name: "stage-a", from: "404", requestKey: "stage-a-v1", outcome: "waiting", set: now - 2 * MIN },
				(j) => putJobRun(j, fx.home),
				fx.home,
			);
			const retried = registerWaiting(
				{ id: "run-keyed-2", runner: "structured", name: "stage-a", from: "404", requestKey: "stage-a-v1", outcome: "waiting", set: now - 1 * MIN },
				(j) => putJobRun(j, fx.home),
				fx.home,
			);
			assert.equal(retried.id, first.id);

			// Superseded run marked replaced via supersedeLane + putJobRun is excluded.
			putJobRun({ id: "run-lane-1", runner: "structured", name: "lane-job", from: "404", lane: "build", outcome: "waiting", set: now - 20 * MIN }, fx.home);
			supersedeLane({ id: "run-lane-2", from: "404", lane: "build" }, fx.home);
			putJobRun({ id: "run-lane-1", runner: "structured", name: "lane-job", from: "404", lane: "build", outcome: "replaced", set: now - 20 * MIN, end: now - 5 * MIN }, fx.home);
			putJobRun({ id: "run-lane-2", runner: "structured", name: "lane-job", from: "404", lane: "build", outcome: "running", set: now - 5 * MIN, start: now - 2 * MIN }, fx.home);

			// Two independent sibling jobs sharing the SAME parent MUST stay separate (never merged!).
			putJobRun({ id: "run-sib-1", runner: "structured", name: "child-1", from: "404", parent: "run-root", outcome: "running", set: now - 3 * MIN, start: now - 3 * MIN }, fx.home);
			putJobRun({ id: "run-sib-2", runner: "structured", name: "child-2", from: "404", parent: "run-root", outcome: "running", set: now - 2 * MIN, start: now - 2 * MIN }, fx.home);

			const snap = readCongestion({ home: fx.home, now });
			const o = snap.owners.find((x) => x.ownerId === 404)!;
			assert.equal(o.state, "active");
			assert.equal(o.queued.count, 1); // run-keyed-1 once; run-lane-1 replaced excluded
			assert.equal(o.running.count, 3); // run-lane-2 + run-sib-1 + run-sib-2 all independent!
		} finally {
			fx.cleanup();
		}
	});

	it("surfaces missing owner explicitly, keeps handoff asks distinct from worker delivery, excludes FYIs/reports, and clears on recovery", async () => {
		const fx = makeProdHome();
		const now = 1_800_000_000_000;
		try {
			// Unowned job awaiting delivery (backed by jobs/<id>.json).
			fx.putBackedRun({ id: "run-unowned", runner: "structured", name: "orphan", outcome: "DONE", set: now - 10 * MIN, end: now - 2 * MIN });

			// Owner 707: FYIs and passive reports via real mail.post MUST NOT appear as handoff asks.
			post(707, { at: now - 2 * HOUR, by: "thread 1", text: "SECRET_FYI_BODY", data: { kind: "fyi", by: "thread 1" } }, fx.home);
			post(707, { at: now - 2 * HOUR, by: "thread 1", text: "SECRET_REPORT_BODY", data: { kind: "report", by: "thread 1" } }, fx.home);

			// Owner 808: open asking worker job + real queued ask mail (kept distinct!).
			putJobRun({ id: "run-ask-1", runner: "structured", name: "migrate", from: "808", outcome: "asking", set: now - 15 * MIN, end: now - 8 * MIN, told: now - 8 * MIN }, fx.home);
			post(808, { id: "ask-1", at: now - 12 * MIN, by: "thread 2", text: "SECRET_ASK_BODY_DO_NOT_LEAK", data: { kind: "ask", by: "thread 2" } }, fx.home);

			const snap = readCongestion({ home: fx.home, now });
			assert.equal(snap.owners.find((o) => o.ownerId === 707), undefined);
			assert.doesNotMatch(JSON.stringify(snap), /SECRET_ASK_BODY_DO_NOT_LEAK|SECRET_FYI_BODY|SECRET_REPORT_BODY/);

			const unowned = snap.owners.find((o) => o.unowned)!;
			assert.equal(unowned.ownerKey, "unowned");
			assert.equal(unowned.state, "blocked");
			assert.equal(snap.summary.unownedActive, 1);

			const o808 = snap.owners.find((o) => o.ownerId === 808)!;
			assert.equal(o808.state, "blocked");
			assert.equal(o808.awaitingDelivery.count, 0); // handoff asks are DISTINCT from worker delivery!
			assert.equal(o808.askingOpen.count, 1);
			assert.equal(o808.handoffAsks.count, 1);
			assert.equal(o808.oldestBlocker?.id, "mail:ask-1");

			// Recovery: flush mail + close asking job -> signal clears cleanly.
			await flushMailbox({ cid: 808, home: fx.home, deliver: async () => {} });
			putJobRun({ id: "run-ask-1", runner: "structured", name: "migrate", from: "808", outcome: "DONE", set: now - 15 * MIN, end: now - 10_000, told: now - 10_000, closed: now - 10_000 }, fx.home);
			assert.equal(ownerCongestionSignal(808, { home: fx.home, now }).signal, null);
		} finally {
			fx.cleanup();
		}
	});

	it("emits owner-local signals on existing daily wakes and runner CLI list, isolated per owner", () => {
		const fx = makeProdHome();
		const now = Date.now();
		const titles = new Map<number, string>([
			[901, "BlockedOwner"],
			[902, "DrainingOwner"],
		]);
		try {
			fx.putBackedRun({ id: "run-blk-1", runner: "structured", name: "audit", from: "901", outcome: "FAILED", set: now - 20 * MIN, end: now - 12 * MIN });
			fx.putBackedRun({ id: "run-drn-1", runner: "structured", name: "build", from: "902", outcome: "running", set: now - 2 * MIN, start: now - 1 * MIN });

			// Existing daily wake attaches signal ONLY to blocked owner.
			const db = new DatabaseSync(join(fx.home, "log.sqlite"), { readOnly: true });
			try {
				const src = dailySource({
					db,
					now: () => now,
					mailboxOf: () => [],
					congestionFor: (thread) => ownerCongestionSignal(thread, { home: fx.home, now, titles }).signal,
				});
				const ev = { id: "d1", from: "daily", subject: "1 note", snippet: "", date: new Date(now).toISOString(), n: 1, since: now - HOUR, counts: "1 note", open: [] };
				assert.match(src.note({ id: 1, thread: 901, name: "daily-round", params: { at: "07:15", label: "BlockedOwner" } }, ev), /\[queue · blocked · BlockedOwner\]/);
				assert.doesNotMatch(src.note({ id: 2, thread: 902, name: "daily-round", params: { at: "07:15", label: "DrainingOwner" } }, ev), /\[queue · blocked/);
			} finally {
				db.close();
			}

			// Runner CLI list emits signal ONLY on stderr (never normal stdout) and ONLY for blocked owner.
			const runner = join(import.meta.dirname, "../workers/runner.ts");
			const blk = spawnSync(process.execPath, [runner, "list", "5", "--home", fx.home], { env: { ...process.env, REXCEL_THREAD: "901" }, encoding: "utf8" });
			assert.equal(blk.status, 0);
			assert.doesNotMatch(blk.stdout, /\[queue · blocked/);
			assert.match(blk.stderr, /\[queue · blocked/);
			assert.match(blk.stderr, /run-blk-1/);

			const ok = spawnSync(process.execPath, [runner, "list", "5", "--home", fx.home], { env: { ...process.env, REXCEL_THREAD: "902" }, encoding: "utf8" });
			assert.equal(ok.status, 0);
			assert.doesNotMatch(ok.stdout, /\[queue · blocked/);
			assert.doesNotMatch(ok.stderr, /\[queue · blocked/);
		} finally {
			fx.cleanup();
		}
	});

	it("catches malformed SQLite telemetry failures in ownerCongestionSignal while readCongestion surfaces errors for API unavailable", () => {
		const dir = mkdtempSync(join(tmpdir(), "log-congestion-bad-"));
		const badDb = join(dir, "log.sqlite");
		try {
			writeFileSync(badDb, "not a valid sqlite database file");
			assert.throws(() => readCongestion({ dbPath: badDb }));
			assert.deepEqual(ownerCongestionSignal("2", { dbPath: badDb }), { owner: null, signal: null });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps undelivered rows with absent backing job JSON out of active delivery/blockers/signals while counting them for reconciliation", () => {
		const fx = makeProdHome();
		const now = 1_800_000_000_000;
		try {
			// Two phantom rows in SQLite `runs` with NO backing jobs/<id>.json (as sweepRuns skips).
			putJobRun({ id: "run-phantom-owned", runner: "structured", name: "old-smoke", from: "501", outcome: "DONE", set: now - 48 * HOUR, end: now - 48 * HOUR }, fx.home);
			putJobRun({ id: "run-phantom-unowned", runner: "structured", name: "old-unowned", outcome: "DONE", set: now - 24 * HOUR, end: now - 24 * HOUR }, fx.home);

			// One valid aged undelivered job WITH its backing jobs/<id>.json MUST remain visible as blocked.
			fx.putBackedRun({ id: "run-real-aged", runner: "structured", name: "real-aged", from: "502", outcome: "DONE", set: now - 6 * HOUR, end: now - 6 * HOUR });

			const snap = readCongestion({ home: fx.home, now });
			assert.equal(snap.summary.missingBackingJobs, 2);
			assert.equal(snap.summary.awaitingDelivery, 1);
			assert.equal(snap.summary.blockedOwners, 1);
			assert.equal(snap.summary.unownedActive, 0);
			assert.equal(snap.summary.topOwnerKey, "502");
			assert.equal(snap.summary.topOwnerSharePct, 100);
			assert.equal(snap.summary.passiveFeedbackPointers, 0);
			assert.equal(snap.owners.length, 1);
			assert.equal(snap.owners[0]?.ownerId, 502);
			assert.equal(snap.owners[0]?.activeLoad, 1);
			assert.equal(snap.owners[0]?.activeSharePct, 100);
			assert.equal(snap.owners[0]?.oldestBlocker?.id, "run-real-aged");

			// Phantom owner gets NO congestion signal; real aged owner still gets its blocker signal.
			assert.equal(ownerCongestionSignal(501, { home: fx.home, now }).signal, null);
			assert.equal(ownerCongestionSignal("unowned", { home: fx.home, now }).signal, null);
			assert.match(ownerCongestionSignal(502, { home: fx.home, now }).signal ?? "", /run-real-aged/);
		} finally {
			fx.cleanup();
		}
	});
});
