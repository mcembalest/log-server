// Harness / codemode / SQL / memory policy knobs moved out of code into server/config.ts: defaults match the old
// hardcoded values, and an override takes effect on the next read.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { change, conf, SCHEMA, type Path } from "./config.ts";
import { recent } from "./messages.ts";
import { capHead, capTail } from "../harness/codemode.ts";
import { verbatimBlock } from "../harness/compaction.ts";

const OLD: Partial<Record<Path, number>> = {
	"threads.verbatimMaxTokens": 4_000,
	"threads.initialTurns": 24,
	"codemode.bashInlineBytes": 16_000,
	"codemode.bashInlineLines": 400,
	"codemode.readInlineBytes": 16_000,
	"codemode.bashTimeoutSec": 300,
	"codemode.sqlDefaultLimit": 200,
	"codemode.llmMaxInputChars": 200_000,
	"memory.recallSnippetChars": 260,
	"memory.recallClassifyFailLimit": 2,
	"memory.recallCooldownMin": 15,
	"memory.standingCapTokens": 6_000,
	"memory.deltaCapTokens": 3_000,
};

const withHome = (fn: (home: string) => void) => {
	const home = mkdtempSync(join(tmpdir(), "log-policy-"));
	writeFileSync(join(home, "log.sqlite"), "");
	const prev = process.env.LOG_HOME;
	process.env.LOG_HOME = home;
	try {
		fn(home);
	} finally {
		if (prev === undefined) delete process.env.LOG_HOME;
		else process.env.LOG_HOME = prev;
		rmSync(home, { recursive: true, force: true });
	}
};

test("policy defaults equal the values that used to be hardcoded", () =>
	withHome((home) => {
		for (const [p, v] of Object.entries(OLD) as [Path, number][]) {
			assert.equal(SCHEMA[p].default, v, p);
			assert.equal(conf(p, home), v, p);
		}
	}));

test("policy overrides take effect live", () =>
	withHome((home) => {
		const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user" }));
		assert.equal(recent(msgs).messages.length, 20); // 20 turns (each message starts one) < 24
		const words = Array.from({ length: 30 }, (_, i) => ({ kind: "log.user", data: { text: `message ${i} ${"word ".repeat(200)}`, at: 0 } }));
		const before = verbatimBlock(words).kept;
		const big = Array.from({ length: 1000 }, (_, i) => `line-${i}`).join("\n");
		assert.equal(capTail(big).truncated, true); // 1000 lines > 400
		assert.equal(capHead(big).truncated, true);

		const set = { "threads.initialTurns": 5, "threads.verbatimMaxTokens": 32_000, "codemode.bashInlineLines": 2_000, "codemode.readInlineBytes": 1_000 };
		change({ set }, "test", home);
		for (const [p, v] of Object.entries(set)) assert.equal(conf(p as Path), v, p);
		assert.equal(recent(msgs).messages.length, 5);
		assert.ok(verbatimBlock(words).kept > before);
		assert.equal(capTail(big).truncated, false);
		assert.ok(Buffer.byteLength(capHead(big).text, "utf8") <= 1_000);
	}));
