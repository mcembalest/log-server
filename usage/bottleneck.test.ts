import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { change } from "../server/config.ts";
import { stateDb } from "../server/state.ts";
import { createOverview } from "./overview.ts";
import { RULES, react, usageOwner } from "./reactions.ts";
import { run as runView } from "./view.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function makeFixtureHome() {
	const home = mkdtempSync(join(tmpdir(), "usage-bottleneck-"));
	mkdirSync(join(home, "jobs"), { recursive: true });
	const db = stateDb(home);
	db.exec(`
		CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);
		CREATE TABLE IF NOT EXISTS documents (id INTEGER, kind TEXT, retired_at INTEGER, owner_id INTEGER, scope_kind TEXT);
		CREATE TABLE IF NOT EXISTS document_revisions (document_id INTEGER, kind TEXT, seq INTEGER, content TEXT);
	`);
	const tel = new DatabaseSync(join(home, "telemetry.sqlite"));
	tel.exec(`CREATE TABLE telemetry_spans (id TEXT, trace_id TEXT, parent_id TEXT, name TEXT, started_us INTEGER, attributes TEXT);`);
	tel.close();
	return {
		home,
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

test("bottleneck-balance and bottleneck-history track concentration, Copy: quiet waste, and daily hub shifts", () => {
	const fx = makeFixtureHome();
	try {
		const db = new DatabaseSync(join(fx.home, "log.sqlite"));
		const ins = db.prepare("INSERT INTO entries VALUES (?, ?, ?)");
		let id = 100;
		const day1 = Date.parse("2027-03-10T15:00:00Z");
		const day2 = day1 + DAY;

		// Day 1: Thread 200 absorbs 6 Copy: wakes (5 quiet '·' no-ops, 1 real reply) + 4 tell wakes (3 quiet with edits)
		for (let i = 0; i < 6; i++) {
			const at = day1 + i * 60_000;
			ins.run(id++, 200, JSON.stringify({ kind: "log.third", data: { by: "Something's wrong", text: `Copy: the user on UI → UI (300): note ${i}`, at } }));
			const text = i < 5 ? "·" : "handled";
			ins.run(
				id++,
				200,
				JSON.stringify({
					kind: "pi.assistant",
					model: [{ timestamp: at + 1000, stopReason: "stop", usage: { input: 200_000, cacheRead: 20_000, cacheWrite: 0, cost: { total: 0.4 } }, content: [{ type: "text", text }] }],
				}),
			);
		}
		for (let i = 0; i < 4; i++) {
			const at = day1 + (10 + i) * 60_000;
			ins.run(id++, 200, JSON.stringify({ kind: "log.third", data: { by: 'artifact 300 "UI"', text: `(ask) item ${i}`, at } }));
			if (i < 3) {
				// Quiet '·' turn that DID real work (edit tool call) -> counts as quiet_usd, NOT quiet_waste_usd
				ins.run(
					id++,
					200,
					JSON.stringify({
						kind: "pi.assistant",
						model: [{ timestamp: at + 500, stopReason: "toolUse", usage: { input: 10_000, cacheRead: 80_000, cacheWrite: 0, cost: { total: 0.25 } }, content: [{ type: "toolCall", name: "edit", arguments: {} }] }],
					}),
				);
			}
			ins.run(
				id++,
				200,
				JSON.stringify({
					kind: "pi.assistant",
					model: [{ timestamp: at + 1500, stopReason: "stop", usage: { input: 10_000, cacheRead: 80_000, cacheWrite: 0, cost: { total: 0.25 } }, content: [{ type: "text", text: i < 3 ? "·" : "done" }] }],
				}),
			);
		}

		// Day 1: Thread 1 (main) gets 2 user turns, one with a mid-turn mailHook steer (must stay cause=max, not talk)
		ins.run(id++, 1, JSON.stringify({ kind: "log.user", data: { text: "status?", at: day1 + 20 * 60_000 } }));
		const taskId = id - 1;
		ins.run(id++, 1, JSON.stringify({ kind: "log.third", byTaskId: taskId, data: { by: "mail", text: "(fyi) steer", at: day1 + 20 * 60_000 + 200 } }));
		ins.run(
			id++,
			1,
			JSON.stringify({
				kind: "pi.assistant",
				model: [{ timestamp: day1 + 20 * 60_000 + 1000, stopReason: "stop", usage: { input: 50_000, cacheRead: 100_000, cacheWrite: 0, cost: { total: 1.0 } }, content: [{ type: "text", text: "all good" }] }],
			}),
		);

		// Day 2: Hub shifts to Thread 300 (3 third-person wakes vs 0 on Thread 200)
		for (let i = 0; i < 3; i++) {
			const at = day2 + i * 60_000;
			ins.run(id++, 300, JSON.stringify({ kind: "log.third", data: { by: "log (main chat)", text: `(ask) ui work ${i}`, at } }));
			ins.run(
				id++,
				300,
				JSON.stringify({
					kind: "pi.assistant",
					model: [{ timestamp: at + 1000, stopReason: "stop", usage: { input: 12_000, cacheRead: 40_000, cacheWrite: 0, cost: { total: 0.3 } }, content: [{ type: "text", text: "shipped" }] }],
				}),
			);
		}
		db.close();

		const params = { from: day1 - HOUR, to: day2 + HOUR };
		const balance = runView("bottleneck-balance", { home: fx.home, jobsHome: fx.home, params }) as Array<Record<string, any>>;
		const t200 = balance.find((r) => r.thread === 200);
		assert.ok(t200, "thread 200 present in bottleneck-balance");
		assert.equal(t200.third_turns, 10);
		assert.equal(t200.copy_turns, 6);
		assert.equal(t200.copy_quiet_pct, 83); // 5 / 6
		assert.equal(t200.copy_usd, 2.4);
		assert.equal(t200.quiet_turns, 8); // 5 copy + 3 tell
		assert.equal(t200.quiet_waste_usd, 2.0); // only the 5 copy turns without edits

		// Main chat's mid-turn mailHook steer stays cause=max (0 third-person turns)
		const t1 = balance.find((r) => r.thread === 1);
		assert.ok(t1);
		assert.equal(t1.third_turns, 0);

		// Daily history captures hub shift from thread 200 (day 1) -> thread 300 (day 2)
		const history = runView("bottleneck-history", { home: fx.home, jobsHome: fx.home, params }) as Array<Record<string, any>>;
		assert.equal(history.length, 2);
		assert.equal(history[0].top_third_thread, 200);
		assert.equal(history[0].copy_turns, 6);
		assert.equal(history[1].top_third_thread, 300);
		assert.equal(history[1].top_third_turns, 3);
	} finally {
		fx.cleanup();
	}
});

test("reactions route cold-reload, mail-late, hub-concentration, and copy-waste to Usage organ (never hardcoded room)", () => {
	const fx = makeFixtureHome();
	try {
		// Configure distinct synthetic Usage (777) and Room (888) organ IDs.
		change({ set: { "organs.usage": 777, "organs.room": 888 } }, "test", fx.home);
		assert.equal(usageOwner(fx.home), 777);

		// Structural rules must declare owner: "usage" (never a hardcoded room number).
		for (const id of ["cold-reload", "mail-late", "hub-concentration", "copy-waste"]) {
			const rule = RULES.find((r) => r.id === id);
			assert.ok(rule, `rule ${id} exists`);
			assert.equal(rule.owner, "usage");
		}

		// Seed 10 concentrated third-person wakes on room 888 (including 6 quiet Copy: wakes) within 7d of now.
		const now = Date.now();
		const base = now - 2 * HOUR;
		const db = new DatabaseSync(join(fx.home, "log.sqlite"));
		const ins = db.prepare("INSERT INTO entries VALUES (?, ?, ?)");
		let eid = 500;
		for (let i = 0; i < 6; i++) {
			const at = base + i * 30_000;
			ins.run(eid++, 888, JSON.stringify({ kind: "log.third", data: { by: "Something's wrong", text: `Copy: the user on Docs → Docs (301): ping ${i}`, at } }));
			ins.run(eid++, 888, JSON.stringify({ kind: "pi.assistant", model: [{ timestamp: at + 1000, stopReason: "stop", usage: { input: 180_000, cacheRead: 10_000, cacheWrite: 0, cost: { total: 0.5 } }, content: [{ type: "text", text: "·" }] }] }));
		}
		for (let i = 0; i < 4; i++) {
			const at = base + (10 + i) * 30_000;
			ins.run(eid++, 888, JSON.stringify({ kind: "log.third", data: { by: 'artifact 301 "Docs"', text: `(ask) route ${i}`, at } }));
			ins.run(eid++, 888, JSON.stringify({ kind: "pi.assistant", model: [{ timestamp: at + 1000, stopReason: "stop", usage: { input: 20_000, cacheRead: 50_000, cacheWrite: 0, cost: { total: 0.2 } }, content: [{ type: "text", text: "ok" }] }] }));
		}
		db.close();

		const { fired } = react({ now, dry: false, home: fx.home });
		const hubHit = fired.find((f) => f.rule === "hub-concentration" && f.thread === 888);
		const copyHit = fired.find((f) => f.rule === "copy-waste" && f.thread === 888);
		assert.ok(hubHit, "hub-concentration fires for concentrated thread 888");
		assert.ok(copyHit, "copy-waste fires for quiet Copy: wakes on thread 888");
		assert.equal(hubHit.to, 777, "hub-concentration routes to configured Usage organ (777), not 888");
		assert.equal(copyHit.to, 777, "copy-waste routes to configured Usage organ (777), not 888");

		// Confirm mailbox deliveries went to Usage (777) and NOT back to Room (888).
		const checkDb = new DatabaseSync(join(fx.home, "log.sqlite"), { readOnly: true });
		const mailRows = checkDb.prepare("SELECT key, value FROM log_state WHERE store = 'mail'").all() as Array<{ key: string; value: string }>;
		checkDb.close();
		const usageBox = mailRows.find((r) => r.key === "777");
		assert.ok(usageBox, "Usage organ received reaction mail");
		assert.equal(JSON.parse(usageBox.value).length, 2, "Usage received both hub-concentration and copy-waste reaction letters");
		assert.equal(mailRows.some((r) => r.key === "888"), false, "Coordinating room was NOT woken by structural reactions");

		// Overview surfaces the same 7-day balance metrics cleanly.
		const ov = createOverview({ home: fx.home, getQuota: () => null })();
		assert.equal(ov.health.balance.totals.thirdTurns, 10);
		assert.equal(ov.health.balance.totals.copyTurns, 6);
		assert.equal(ov.health.balance.totals.copyQuietPct, 100);
		assert.equal(ov.health.balance.totals.topNonMainHub?.id, 888);
		assert.equal(ov.health.balance.totals.topNonMainHub?.thirdSharePct, 100);
	} finally {
		fx.cleanup();
	}
});
