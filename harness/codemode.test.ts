import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import {
	bashCap,
	capHead,
	capTail,
	CODEMODE_MODEL_CONCURRENCY_DEFAULT,
	codemodeMeter,
	codemodeModelConcurrency,
	replaySafe,
	SYS1_CAPABILITY_SPEC,
	sys1Description,
} from "./codemode.ts";
import { conf } from "../server/config.ts";

const BASH_INLINE_BYTES = conf("codemode.bashInlineBytes");
const READ_INLINE_BYTES = conf("codemode.readInlineBytes");

test("capTail trims oversized output on line boundary and keeps tail", () => {
	const lines = Array.from({ length: 600 }, (_, i) => `line-${i}: ${"a".repeat(40)}`);
	const raw = lines.join("\n");
	const res = capTail(raw, 4000, 100);
	assert.equal(res.truncated, true);
	assert.ok(Buffer.byteLength(res.text, "utf8") <= 4000);
	assert.ok(res.text.endsWith(lines[599]));
	assert.equal(capTail("short\noutput").truncated, false);
});

test("capHead trims oversized read output on line boundary and reports shownLines", () => {
	const lines = Array.from({ length: 600 }, (_, i) => `L${i + 1}: ${"b".repeat(50)}`);
	const raw = lines.join("\n");
	const res = capHead(raw, 4000, 200);
	assert.equal(res.truncated, true);
	assert.ok(Buffer.byteLength(res.text, "utf8") <= 4000);
	assert.ok(res.shownLines < 100);
	assert.ok(res.text.startsWith("L1:"));
});

test("bashCap caps direct top-level bash output and spills full text, while keeping nested codemode calls untouched", async () => {
	const big = Array.from({ length: 500 }, (_, i) => `row-${i}: ${"x".repeat(60)}`).join("\n");
	assert.ok(Buffer.byteLength(big, "utf8") > BASH_INLINE_BYTES);
	const bashWrap = (bashCap.wraps as any[]).find((w: any) => w.tool === "bash");
	const wrapped = bashWrap.wrap({
		name: "bash",
		execute: async () => ({ structuredOutput: { output: big, truncated: false, exitCode: 0 } }),
	});

	// Top-level model call (caller: "model") is capped + spilled
	const top = await wrapped.execute({ command: "cat big" }, { callId: "call_123", caller: "model" }, {});
	assert.ok(top.output);
	assert.ok(Buffer.byteLength(top.output[0].text, "utf8") <= BASH_INLINE_BYTES);
	const diag = top.diagnostics.find((d: any) => d.code === "inline_cap");
	assert.ok(diag);
	const m = /Full output: (\S+)/.exec(diag.message);
	assert.ok(m && existsSync(m[1]));
	assert.equal(readFileSync(m[1], "utf8"), big);
	unlinkSync(m[1]);

	// Nested call inside codemode (caller: "tools", regardless of callId shape) stays uncapped
	const nested = await wrapped.execute({ command: "cat big" }, { callId: "call_123_nested", caller: "tools" }, {});
	assert.equal(nested.output, undefined);
	assert.equal(nested.structuredOutput.output, big);
});

test("bashCap caps direct top-level read without limit, while respecting explicit limit and nested calls", async () => {
	const big = Array.from({ length: 500 }, (_, i) => `row-${i}: ${"y".repeat(60)}`).join("\n");
	assert.ok(Buffer.byteLength(big, "utf8") > READ_INLINE_BYTES);
	const readWrap = (bashCap.wraps as any[]).find((w: any) => w.tool === "read");
	const wrapped = readWrap.wrap({
		name: "read",
		execute: async () => ({ output: [{ type: "text", text: big }], structuredOutput: big, diagnostics: [] }),
	});

	const top = await wrapped.execute({ path: "big.txt" }, { callId: "call_456", caller: "model" }, {});
	assert.ok(Buffer.byteLength(top.output[0].text, "utf8") <= READ_INLINE_BYTES);
	assert.ok(top.diagnostics.some((d: any) => d.code === "inline_cap"));

	// Explicit limit is respected untouched
	const limited = await wrapped.execute({ path: "big.txt", limit: 500 }, { callId: "call_457", caller: "model" }, {});
	assert.equal(limited.output[0].text, big);

	// Nested inside codemode (caller: "tools") stays untouched
	const nested = await wrapped.execute({ path: "big.txt" }, { callId: "call_456_nested", caller: "tools" }, {});
	assert.equal(nested.output[0].text, big);
});

test("codemodeMeter records only nested caller==='tools' invocations", async () => {
	const seen: Array<[string, number]> = [];
	const ext = codemodeMeter((cid, sz) => seen.push([cid, sz]));
	const bashWrap = (ext.wraps as any[]).find((w: any) => w.tool === "bash");
	const wrapped = bashWrap.wrap({
		name: "bash",
		execute: async () => ({ structuredOutput: { output: "hello", exitCode: 0 } }),
	});
	await wrapped.execute({ command: "echo hi" }, { callId: "top_1", caller: "model" }, {});
	await wrapped.execute({ command: "echo hi" }, { callId: "top_1/c1", caller: "tools" }, {});
	assert.equal(seen.length, 1);
	assert.equal(seen[0][0], "top_1/c1");
	assert.ok(seen[0][1] > 0);
});

test("codemodeModelConcurrency defaults to 16 and clamps 1..24", () => {
	assert.equal(codemodeModelConcurrency(undefined), CODEMODE_MODEL_CONCURRENCY_DEFAULT);
	assert.equal(codemodeModelConcurrency(""), 16);
	assert.equal(codemodeModelConcurrency("12"), 12);
	assert.equal(codemodeModelConcurrency("99"), 24);
	assert.equal(codemodeModelConcurrency("0"), 1);
	assert.equal(codemodeModelConcurrency("bogus"), 16);
});

test("createCodemodeTool honors configurable maxConcurrentModelCalls in description and runtime slots", async () => {
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 << 20 });
	const tool16 = createCodemodeTool({ sandbox, maxConcurrentModelCalls: 16 });
	assert.match(tool16.description, /At most 16 classify\/generateImages calls run at once/);

	const runSweep = async (cap: number, total: number) => {
		const tool = createCodemodeTool({ sandbox, maxConcurrentModelCalls: cap });
		let inFlight = 0;
		let peak = 0;
		const docs = new Map<string, any>();
		const initDoc = (kind: string) =>
			kind === "pi.codemode.journal" ? { entries: [] } : kind === "pi.codemode.store" ? { values: {} } : {};
		const getDoc = (token: any, owner: any) => {
			const kind = token?.kind ?? token?.definition?.kind ?? token?.name ?? String(token);
			const k = `${kind}:${owner}`;
			if (!docs.has(k)) {
				const init = typeof token?.definition?.initial === "function"
					? token.definition.initial()
					: typeof token?.initial === "function"
						? token.initial()
						: initDoc(kind);
				docs.set(k, init);
			}
			return docs.get(k);
		};
		let nextTaskId = 100;
		const api: any = {
			taskId: cap,
			conversationId: 1,
			callId: `cm_conc_${cap}`,
			now: () => Date.now(),
			agent: async () => ({ callable: [], extensions: [] }),
			models: {
				getModelOfType: () => ({ provider: "test", id: "clf" }),
				getModelsOfType: () => [{ provider: "test", id: "clf" }],
				getAvailableOfType: async () => [{ provider: "test", id: "clf" }],
			},
			commit: async (fn: any) => fn({ doc: async (token: any, owner: any) => getDoc(token, owner) }),
			snapshot: async () => undefined,
			watchDoc: async () => ({ value: { nestedTools: [] }, start: () => {}, stop: async () => {} }),
			executeTool: async (name: string, args: any) => {
				assert.equal(name, "pi.codemode.models.classify");
				const taskId = ++nextTaskId;
				inFlight++;
				if (inFlight > peak) peak = inFlight;
				const p = new Promise<any>((resolve) =>
					setTimeout(() => {
						inFlight--;
						resolve({
							structured: true,
							structuredOutput: { answers: { ok: true, id: args.context.state.id }, stopReason: "stop" },
							isError: false,
							diagnostics: [],
							durationMs: 25,
						});
					}, 30),
				);
				return { taskId, result: () => p };
			},
		};
		const script = `
			const m = { provider: "test", id: "clf" };
			const res = await Promise.all(Array.from({ length: ${total} }, (_, i) =>
				models.classify(m, { state: { id: i }, questions: { ok: { type: "bool", instructions: "ok?", criteria: { true: "y", false: "n" } } } })
			));
			return res.length;
		`;
		const out: any = await tool.execute({ code: script }, api, {} as any);
		assert.equal(out.isError, false, JSON.stringify(out));
		return peak;
	};
	assert.equal(await runSweep(16, 10), 10);
	assert.equal(await runSweep(6, 10), 6);
});

test("sys1Description appends unified multi-vendor System One spec idempotently", () => {
	const wrap = (sys1Description as any).wraps[0].wrap;
	const base = { name: "codemode", description: "Run JS in sandbox." };
	const once = wrap(base);
	assert.ok(once.description.includes(SYS1_CAPABILITY_SPEC));
	const twice = wrap(once);
	assert.equal(twice.description, once.description);
});

test("replaySafe marks only read (never write) as replay-safe so replayed writes cannot clobber edits", () => {
	const wraps = (replaySafe as any).wraps ?? [];
	assert.deepEqual(wraps.map((w: any) => w.tool), ["read"]);
});
