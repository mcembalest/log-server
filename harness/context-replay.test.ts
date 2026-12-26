import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { harnessText, memoryText, preambleText, rexcelText } from "./prompt.ts";
import { bashCap } from "./codemode.ts";
import { compactionText, threadTodos } from "./compaction.ts";
import { buildView, COLD_GAP_MS } from "./view.ts";
import { applyAsks, change, HOW, readLedger, standingSection } from "../memory/standing.ts";
import { keysAt, keysSection, openKeys, writeKeys } from "../memory/keys.ts";
import { addPin, pinPathsFor } from "../memory/pins.ts";

const withHome = (fn: (home: string) => void | Promise<void>) => async () => {
	const home = mkdtempSync(join(tmpdir(), "log-context-replay-"));
	try {
		await fn(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
};

test("automatic context removes proven duplicate boilerplate while preserving every rule once", () => {
	const dbPath = "/tmp/synthetic-log/log.sqlite";
	const harness = harnessText({
		agent: { model: "synthetic-model" },
		harnesses: { describe: () => "Model: synthetic." },
		dbPath,
		PORT: 4747,
		LAUNCHD: false,
		SERVER_LABEL: "test.log.server",
	});
	const mem = memoryText(dbPath);
	const rex = rexcelText();
	const pre = preambleText();

	// Verbatim SQLite history spec lives once (in memoryText), not duplicated in harnessText.
	assert.doesNotMatch(harness, /sqlite3 -readonly/);
	assert.match(mem, /sqlite3 -readonly; table entries, JSON in record/);
	assert.match(mem, /tools\.history searches it/);
	assert.match(mem, /narrowest scope/);

	// Todo-owned rules live in todo tool schema, not repeated in harnessText / rexcelText.
	assert.doesNotMatch(harness, /Pass base on every todo write/);
	assert.doesNotMatch(rex, /Don't gate or set jobs for a todo you don't own/);

	// Smart embedded chat UI contract lives once in harnessText and propagates to every thread.
	assert.match(harness, /```live HTML\/SVG\/JS/);
	assert.match(harness, /--viz-1\.\.7/);
	assert.match(harness, /onTheme/);

	// bashCap keeps the 300s cap without duplicating rexcelText's --key / --heavy flags.
	const wrap = (bashCap.wraps as any[])[0];
	const wrapped = wrap.wrap({ name: "bash", description: "Run shell." });
	assert.match(wrapped.description, /300s/);
	assert.doesNotMatch(wrapped.description, /--key STAGE-VERSION|--heavy/);

	// Standing HOW and keys INSTRUCTION stay compact while retaining behavioral invariants.
	assert.ok(estimateTextTokens(HOW) <= 225, `standing HOW too large: ${estimateTextTokens(HOW)} tok`);
	assert.match(HOW, /narrowest scope/);
	assert.match(HOW, /Keep this for every version/);
	assert.match(HOW, /Just this once/);
	assert.match(pre, /Keep independent goals alive/);

	// Live config proprioception + worker strategy surface directly in harnessText from config.json.
	const tmpHome = mkdtempSync(join(tmpdir(), "log-harness-cfg-"));
	try {
		writeFileSync(join(tmpHome, "config.json"), JSON.stringify({
			"threads.model": "NeonApi",
			"threads.account": "ap",
			"workers.model": "opus",
			"workers.account": "ap",
			"workers.strategy": "Neon threads + Opus workers via dual-RLM coordination.",
		}));
		const liveHarness = harnessText({
			agent: { model: "synthetic-model" },
			harnesses: { describe: () => "Model: synthetic." },
			dbPath: join(tmpHome, "log.sqlite"),
			PORT: 4747,
			LAUNCHD: false,
			SERVER_LABEL: "test.log.server",
		});
		assert.match(liveHarness, /Config: threads=NeonApi \(ap\), workers=opus \(ap\)/);
		assert.match(liveHarness, /Worker strategy: Neon threads \+ Opus workers via dual-RLM coordination\./);
	} finally {
		rmSync(tmpHome, { recursive: true, force: true });
	}
	assert.match(pre, /Apply corrections and stops only to the intended work/);
});

test(
	"long interrupted replay with simultaneous research, writing, and engineering intentions preserves narrow corrections without overwriting sibling tracks",
	withHome((home) => {
		const dbPath = join(home, "log.sqlite");
		const keysDb = openKeys(dbPath);
		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, record TEXT)");
		let eid = 100;
		const pushEntry = (cid: number, kind: string, data: any) => {
			eid += 1;
			rawDb.prepare("INSERT INTO entries (id, conversation_id, head, record) VALUES (?, ?, ?, ?)").run(
				eid,
				cid,
				eid,
				JSON.stringify({ kind, data }),
			);
			return eid;
		};

		const cid = 1;
		const t0 = Date.UTC(2026, 11, 24, 9, 0, 0);

		// Initial 3 simultaneous intentions (research, writing, engineering).
		const mResearchInit = {
			id: pushEntry(cid, "log.user", { text: "Research: evaluate classifier calibration on 200 items using Brier score; never claim 100ms latency.", at: t0 }),
			at: t0,
			text: "Research: evaluate classifier calibration on 200 items using Brier score; never claim 100ms latency.",
		};
		const mWritingInit = {
			id: pushEntry(cid, "log.user", { text: "Writing: draft a 1500-word essay comparing functionalism and illusionism with zero metaphor creep.", at: t0 + 60_000 }),
			at: t0 + 60_000,
			text: "Writing: draft a 1500-word essay comparing functionalism and illusionism with zero metaphor creep.",
		};
		const mEngInit = {
			id: pushEntry(cid, "log.user", { text: "Engineering: deduplicate prompt boilerplate in an isolated worktree; never deploy or mutate live pins.", at: t0 + 120_000 }),
			at: t0 + 120_000,
			text: "Engineering: deduplicate prompt boilerplate in an isolated worktree; never deploy or mutate live pins.",
		};

		change(home, cid, (l: any) => {
			applyAsks(
				l,
				[
					{ id: mResearchInit.id, quote: "evaluate classifier calibration on 200 items using Brier score; never claim 100ms latency", topic: "research: calibration eval" },
					{ id: mWritingInit.id, quote: "draft a 1500-word essay comparing functionalism and illusionism with zero metaphor creep", topic: "writing: essay rigor" },
					{ id: mEngInit.id, quote: "deduplicate prompt boilerplate in an isolated worktree; never deploy or mutate live pins", topic: "engineering: isolated dedup" },
				],
				[mResearchInit, mWritingInit, mEngInit],
			);
		}, t0 + 180_000);

		writeKeys(keysDb, cid, {
			set: [
				{ name: "research-split", kind: "constraint", scope: "research", value: "200 held-out items, Brier score + reliability curve, no 100ms claim" },
				{ name: "writing-outline", kind: "constraint", scope: "writing", value: "1500 words, 3 sections, zero metaphor creep" },
				{ name: "eng-worktree", kind: "constraint", scope: "engineering", value: "isolated worktree off d9b04dc, no deploy, check-public.sh required" },
			] as any,
		}, t0 + 180_000);

		// Narrow steering 1: research correction only.
		const mResearchCorr = {
			id: pushEntry(cid, "log.user", { text: "For the calibration eval only: switch to stratified 5-fold CV and drop copy-node confounds.", at: t0 + 600_000 }),
			at: t0 + 600_000,
			text: "For the calibration eval only: switch to stratified 5-fold CV and drop copy-node confounds.",
		};
		change(home, cid, (l: any) => {
			applyAsks(
				l,
				[{ id: mResearchCorr.id, quote: "switch to stratified 5-fold CV and drop copy-node confounds", topic: "research: 5-fold cv", replaces: [String(mResearchInit.id)] }],
				[mResearchCorr],
			);
		}, t0 + 610_000);
		writeKeys(keysDb, cid, {
			set: [{ name: "research-split", kind: "constraint", scope: "research", value: "stratified 5-fold CV, copy-node confounds excluded, Brier score, no 100ms claim" }] as any,
		}, t0 + 610_000);

		// Narrow steering 2: engineering partial stop / scope narrowing (must NOT overwrite research or writing!).
		const mEngSteer = {
			id: pushEntry(cid, "log.user", { text: "Stop the bash schema refactor for now; only deduplicate prompt sections and keep SYS1 spec intact.", at: t0 + 1_200_000 }),
			at: t0 + 1_200_000,
			text: "Stop the bash schema refactor for now; only deduplicate prompt sections and keep SYS1 spec intact.",
		};
		change(home, cid, (l: any) => {
			applyAsks(
				l,
				[{ id: mEngSteer.id, quote: "only deduplicate prompt sections and keep SYS1 spec intact", topic: "engineering: narrow scope", replaces: [String(mEngInit.id)] }],
				[mEngSteer],
			);
		}, t0 + 1_210_000);
		writeKeys(keysDb, cid, {
			set: [{ name: "eng-worktree", kind: "constraint", scope: "engineering", value: "isolated worktree; prompt sections only; keep SYS1 spec intact; no deploy" }] as any,
		}, t0 + 1_210_000);

		// Verify writing and research were untouched by engineering steering.
		let ledger = readLedger(home, cid);
		assert.equal(ledger.asks.length, 3);
		assert.ok(ledger.asks.some((a: any) => a.key === String(mResearchCorr.id)));
		assert.ok(ledger.asks.some((a: any) => a.key === String(mWritingInit.id)));
		assert.ok(ledger.asks.some((a: any) => a.key === String(mEngSteer.id)));

		// Long interruption (> COLD_GAP_MS) + writing steer after resume.
		const tResume = t0 + COLD_GAP_MS + 3_600_000;
		const mWritingSteer = {
			id: pushEntry(cid, "log.user", { text: "Writing update only: open Section 1 with a 1990s functionalism case study and cut the thermodynamics tangent.", at: tResume }),
			at: tResume,
			text: "Writing update only: open Section 1 with a 1990s functionalism case study and cut the thermodynamics tangent.",
		};
		change(home, cid, (l: any) => {
			applyAsks(
				l,
				[{ id: mWritingSteer.id, quote: "open Section 1 with a 1990s functionalism case study and cut the thermodynamics tangent", topic: "writing: opening", replaces: [String(mWritingInit.id)] }],
				[mWritingSteer],
			);
		}, tResume + 10_000);
		writeKeys(keysDb, cid, {
			set: [{ name: "writing-outline", kind: "constraint", scope: "writing", value: "open Sec 1 with 1990s functionalism case study; cut thermodynamics tangent; zero metaphor creep" }] as any,
		}, tResume + 10_000);

		// Verify all 3 tracks hold their exact latest narrow corrections and none overwrote the others.
		ledger = readLedger(home, cid);
		assert.equal(ledger.asks.length, 3);
		assert.deepEqual(
			ledger.asks.map((a: any) => a.key).sort(),
			[String(mResearchCorr.id), String(mEngSteer.id), String(mWritingSteer.id)].sort(),
		);
		const liveKeys = keysAt(keysDb, cid);
		assert.equal(liveKeys.length, 3);
		assert.equal(liveKeys.find((k: any) => k.name === "research-split")?.scope, "research");
		assert.match(liveKeys.find((k: any) => k.name === "research-split")!.value, /stratified 5-fold CV/);
		assert.match(liveKeys.find((k: any) => k.name === "eng-worktree")!.value, /keep SYS1 spec intact/);
		assert.match(liveKeys.find((k: any) => k.name === "writing-outline")!.value, /1990s functionalism/);

		// Verify room-scoped pins stay isolated to their room and descendants.
		addPin("core.md", "user", home, t0, null);
		addPin("projects/research-paper.md", "agent", home, t0, "room:200");
		assert.deepEqual(pinPathsFor(["room:1"], home), ["core.md"]);
		assert.deepEqual(pinPathsFor(["room:1", "room:200", "room:205"], home), ["core.md", "projects/research-paper.md"]);
		assert.deepEqual(pinPathsFor(["room:1", "room:300"], home), ["core.md"]);

		// Verify buildView across the cold gap collapses bulky pre-boundary tool traces & strips stale <recall>
		// while preserving every track's verbatim user message and live standing/keys sections.
		const bigToolPayload = "X".repeat(40_000);
		const messages: any[] = [
			{
				role: "system",
				timestamp: t0,
				content: [],
				sections: {
					preamble: preambleText(),
					standing: `<standing>\n${standingSection(home, cid)}\n</standing>`,
					keys: `<keys>\n${keysSection(keysDb, cid, { live: true })}\n</keys>`,
				},
			},
			{ role: "user", timestamp: t0, content: `${mResearchInit.text}\n\n<recall>\nAuto-recall:\n- memory old/noise: unrelated snippet\n</recall>` },
			{ role: "assistant", timestamp: t0 + 10_000, stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "run-eval" } }] },
			{ role: "toolResult", timestamp: t0 + 15_000, toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: bigToolPayload }] },
			{ role: "assistant", timestamp: t0 + 20_000, stopReason: "stop", content: [{ type: "text", text: "Started research eval." }] },
			{ role: "user", timestamp: t0 + 60_000, content: mWritingInit.text },
			{ role: "assistant", timestamp: t0 + 70_000, stopReason: "stop", content: [{ type: "text", text: "Outlined essay." }] },
			{ role: "user", timestamp: t0 + 120_000, content: mEngInit.text },
			{ role: "assistant", timestamp: t0 + 130_000, stopReason: "toolUse", content: [{ type: "toolCall", id: "tc2", name: "codemode", arguments: { code: "// scan" } }] },
			{ role: "toolResult", timestamp: t0 + 135_000, toolCallId: "tc2", toolName: "codemode", content: [{ type: "text", text: bigToolPayload }] },
			{ role: "assistant", timestamp: t0 + 140_000, stopReason: "stop", content: [{ type: "text", text: "Audited prompt boilerplate." }] },
			{ role: "user", timestamp: t0 + 600_000, content: mResearchCorr.text },
			{ role: "assistant", timestamp: t0 + 610_000, stopReason: "stop", content: [{ type: "text", text: "Switched research eval to 5-fold CV." }] },
			{ role: "user", timestamp: t0 + 1_200_000, content: mEngSteer.text },
			{ role: "assistant", timestamp: t0 + 1_210_000, stopReason: "stop", content: [{ type: "text", text: "Scoped engineering to prompt sections only." }] },
			// Cold gap > 2h, user resumes with writing steer
			{ role: "user", timestamp: tResume, content: mWritingSteer.text },
		];

		const rawChars = JSON.stringify(messages).length;
		const viewed = buildView(messages, undefined, {
			standing: `<standing>\n${standingSection(home, cid)}\n</standing>`,
			keys: `<keys>\n${keysSection(keysDb, cid, { live: true })}\n</keys>`,
		});
		const viewStr = JSON.stringify(viewed);
		assert.ok(viewStr.length < rawChars * 0.6, `expected cold-gap collapse to cut >40%, got ${viewStr.length} vs ${rawChars}`);
		assert.doesNotMatch(viewStr, /old\/noise/); // stale pre-boundary recall stripped
		assert.match(viewStr, /stratified 5-fold CV/);
		assert.match(viewStr, /keep SYS1 spec intact/);
		assert.match(viewStr, /1990s functionalism/);

		// Verify compactionText preserves all 3 open todos and all verbatim user steering messages.
		const todos = threadTodos({
			cid,
			rootId: cid,
			main: [
				{ id: "research-cal", status: "active", owner: "main", text: "Calibration eval", next: "5-fold CV without copy-node confounds" },
				{ id: "writing-essay", status: "active", owner: "main", text: "Functionalism essay", next: "open Sec 1 with 1990s case study" },
				{ id: "eng-dedup", status: "active", owner: "main", text: "Prompt dedup", next: "isolated worktree, keep SYS1 spec" },
			],
		});
		const compact = compactionText({
			todos,
			entries: [mResearchInit, mWritingInit, mEngInit, mResearchCorr, mEngSteer, mWritingSteer].map((m) => ({
				kind: "log.user",
				data: { text: `${m.text}\n\n<recall>\nstale\n</recall>`, at: m.at },
			})),
		});
		assert.match(compact, /research-cal/);
		assert.match(compact, /writing-essay/);
		assert.match(compact, /eng-dedup/);
		assert.match(compact, /stratified 5-fold CV/);
		assert.match(compact, /keep SYS1 spec intact/);
		assert.match(compact, /1990s functionalism/);
		assert.doesNotMatch(compact, /<recall>/);

		rawDb.close();
		keysDb.close();
	}),
);
