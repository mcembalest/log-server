// Server Operations settings (listeners, self-heal, mail loop protection, usage window) read live from config:
// defaults equal the old hardcoded values, and an override in <home>'s config takes effect.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mailbox, mailer, post } from "../harness/mail.ts";
import { dailyCost } from "../usage/costhistory.ts";
import { change, conf, SCHEMA } from "./config.ts";
import { fastExits, holding, startRun } from "./heal.ts";
import { type ListenerSource, listenerOp, maxPerThread, openListenerStore, softwareReport } from "./listeners.ts";
import { getDoc, setDoc } from "./state.ts";

const tmpHome = (t: { after: (fn: () => void) => void }, tag: string): string => {
	const home = mkdtempSync(join(tmpdir(), `log-cfg-ops-${tag}-`));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
};

test("defaults equal the former hardcoded constants", () => {
	const want = {
		"limits.listenersPerThread": 10,
		"limits.listenerDailyCap": 20,
		"limits.listenerKeepDays": 30,
		"limits.listenerDiffLines": 200,
		"limits.mailOriginLoopLimit": 3,
		"limits.mailDestLoopLimit": 6,
		"limits.usageWindowDays": 14,
		"system.healFastSec": 60,
		"system.healLoopMin": 5,
		"system.healHoldMin": 15,
		"system.healKeepRuns": 60,
	} as const;
	const home = mkdtempSync(join(tmpdir(), "log-cfg-ops-none-")); // no log.sqlite: conf falls back to the schema
	try {
		for (const [p, v] of Object.entries(want) as [keyof typeof want, number][]) {
			assert.equal(SCHEMA[p].default, v, p);
			assert.equal(conf(p, home), v, p);
		}
		assert.equal(SCHEMA["limits.usageWindowDays"].min, 1);
		assert.equal(SCHEMA["limits.usageWindowDays"].max, 365);
		assert.equal(maxPerThread(home), 10);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

const fakeSource: ListenerSource = {
	describe: () => "fake",
	checkParams: (p) => p,
	start: async () => "0",
	poll: async (_p, cursor) => ({ ids: [], cursor }),
	event: async () => undefined,
	body: async () => "",
	note: () => "",
	latest: async () => [],
};

test("listeners: per-thread max, default cap and run retention follow config", async (t) => {
	const home = tmpHome(t, "listeners");
	const dbPath = join(home, "log.sqlite");
	change({ set: { "limits.listenersPerThread": 2, "limits.listenerDailyCap": 7, "limits.listenerKeepDays": 1 } }, "test", home);
	const store = openListenerStore(dbPath, { home });
	t.after(() => store.close());
	const deps = { store, sources: { fake: fakeSource }, home };
	await listenerOp(deps, 1, { op: "add", name: "a", source: "fake" });
	await listenerOp(deps, 1, { op: "add", name: "b", source: "fake", cap: 3 });
	await assert.rejects(listenerOp(deps, 1, { op: "add", name: "c", source: "fake" }), /2 listeners, the most there can be/);
	const mine = store.mine(1);
	assert.equal(mine.find((l) => l.name === "a")?.cap, 7); // no cap given: limits.listenerDailyCap
	assert.equal(mine.find((l) => l.name === "b")?.cap, 3); // an explicit cap still wins

	const id = mine[0].id;
	const now = Date.now();
	store.record(id, "old", 0, now - 2 * 86_400_000);
	store.record(id, "new", 0, now - 3_600_000);
	store.prune(now);
	assert.equal(store.seen(id, "old"), false); // older than 1 day: pruned
	assert.equal(store.seen(id, "new"), true);
});

test("listeners: software report diff length follows config", (t) => {
	const home = tmpHome(t, "diff");
	const r = { any: true, diff: Array.from({ length: 50 }, (_, i) => `+line ${i}`).join("\n"), files: [], stat: [] } as unknown as Parameters<typeof softwareReport>[1];
	assert.doesNotMatch(softwareReport("x", r, 0, home), /first \d+ of/); // default 200 > 50 lines
	change({ set: { "limits.listenerDiffLines": 10 } }, "test", home);
	const out = softwareReport("x", r, 0, home);
	assert.match(out, /first 10 of 50 lines/);
	assert.ok(out.includes("+line 9") && !out.includes("+line 10"));
});

test("mail: origin and destination loop limits follow config", async (t) => {
	const home = tmpHome(t, "mail");
	change({ set: { "limits.mailOriginLoopLimit": 1, "limits.mailDestLoopLimit": 2 } }, "test", home);
	const ask = (by: string, at: number) => post(1, { at, by, text: `ask from ${by}`, data: { kind: "ask", by } }, home);
	const tick = (minutes: number) =>
		mailer({ home, askMode: "canary", askOwners: "1", conversation: () => ({ submit: () => {} }) }).sweep(minutes * 60_000);
	ask("a", 1);
	await tick(1);
	assert.equal(mailbox(1, home).length, 0);
	ask("a", 60_000);
	await tick(2);
	assert.equal(mailbox(1, home).length, 1); // origin limit 1 reached (default would be 3)
	ask("b", 2 * 60_000);
	await tick(3);
	assert.equal(mailbox(1, home).length, 0); // another origin still wakes it
	ask("c", 3 * 60_000);
	await tick(4);
	assert.equal(mailbox(1, home).length, 1); // destination ceiling 2 reached (default would be 6)
});

type Run = Parameters<typeof fastExits>[0][number];
const ledger = (home: string): Run[] => (getDoc("heal", {}, home) as { runs: Run[] }).runs;

test("heal: fast exit, loop length, hold and kept runs follow config", (t) => {
	const home = tmpHome(t, "heal");
	const now = 10_000_000;
	const runs = (n: number, lived: number, error?: string): Run[] =>
		Array.from({ length: n }, (_, i) => ({ pid: 1, start: now - (n - i) * 1_000_000, end: now - (n - i) * 1_000_000 + lived, reason: "crash", ...(error ? { error } : {}) }));

	// Runs of 30s: fast by default (60s), not with healFastSec 10.
	assert.equal(fastExits(runs(3, 30_000)), 3);
	assert.equal(fastExits(runs(3, 30_000), 10_000), 0);
	setDoc("heal", { runs: runs(3, 30_000) }, home);
	change({ set: { "system.healFastSec": 10 } }, "test", home);
	assert.equal(startRun(home, now).fastExits, 0);

	// A 2-minute unplanned run is a loop's by default (5m): notice waits past it; not with healLoopMin 1.
	setDoc("heal", { runs: runs(1, 120_000) }, home);
	assert.equal(startRun(home, now, 15_000).settleMs, 135_000);
	setDoc("heal", { runs: runs(1, 120_000) }, home);
	change({ set: { "system.healLoopMin": 1 } }, "test", home);
	assert.equal(startRun(home, now, 15_000).settleMs, 15_000);

	// Same cause three times brakes; holding then waits healHoldMin.
	setDoc("heal", { runs: runs(3, 120_000, "boom 1") }, home);
	change({ set: { "system.healHoldMin": 2 } }, "test", home);
	assert.equal(startRun(home, now).brake, true);
	assert.equal(holding(home, "boom 2")?.holdMs, 120_000);
	assert.equal(ledger(home).at(-1)?.holding?.untilMs, 120_000);

	// The ledger keeps healKeepRuns runs.
	change({ set: { "system.healKeepRuns": 5 } }, "test", home);
	setDoc("heal", { runs: runs(20, 120_000) }, home);
	startRun(home, now);
	assert.equal(ledger(home).length, 5);
});

test("usage: the cost-spike baseline window follows config", (t) => {
	const home = tmpHome(t, "usage");
	const day = 86_400_000;
	const t0 = new Date(2026, 0, 5, 12).getTime();
	// Five $4 days, three $1 days, then a $3 day: a spike against the last 3 days, not against the last 14.
	const costs = [4, 4, 4, 4, 4, 1, 1, 1, 3];
	const calls = costs.map((usd, i) => ({ at: t0 + i * day, cause: "io", model: "m", thread: 1, cost: { input: usd }, tokens: {} }));
	const data = () => ({ calls, titles: {}, compactions: [], compactionCalls: { list: [] }, snaps: [], ledger: [] });
	const run = () => (dailyCost as any)({ data: data(), claude: [], now: t0 + 9 * day, configHome: home }).shocks as { total: number }[];
	assert.deepEqual(run(), []);
	change({ set: { "limits.usageWindowDays": 3 } }, "test", home);
	assert.deepEqual(run().map((s) => s.total), [3]);
});
