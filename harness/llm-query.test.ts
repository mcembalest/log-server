import test from "node:test";
import assert from "node:assert/strict";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import {
	createLlmQuery,
	LLM_QUERY_TOOL,
	normalizeModelsCompleteArgs,
	parseJsonReply,
	resolveChatModel,
} from "./llm-query.ts";
import { conf } from "../server/config.ts";

const LLM_QUERY_MAX_INPUT_CHARS = conf("codemode.llmMaxInputChars");

const fakeModel = (provider: string, id: string): any => ({ provider, id, api: "test-api", name: id });

const fakeModels = (list: any[], completeImpl?: (model: any, ctx: any, opts: any) => Promise<any>): any => ({
	getModelsOfType: (t: string) => (t === "chat" ? list : []),
	getAvailableOfType: async (t: string) => (t === "chat" ? list : []),
	getModelOfType: (t: string, provider: string, id: string) =>
		t === "chat" ? list.find((m) => m.provider === provider && m.id === id) : undefined,
	completeSimple: completeImpl ?? (async (model: any, ctx: any) => ({
		role: "assistant",
		content: [{ type: "text", text: `reply:${model.provider}/${model.id}:${ctx.messages[0].content}` }],
		stopReason: "stop",
		usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } },
	})),
});

test("parseJsonReply handles raw JSON, fenced JSON, and errors", () => {
	assert.deepEqual(parseJsonReply('{"a":1}'), { ok: true, value: { a: 1 } });
	assert.deepEqual(parseJsonReply("```json\n[1, 2, 3]\n```"), { ok: true, value: [1, 2, 3] });
	const bad = parseJsonReply("not json");
	assert.equal(bad.ok, false);
});

test("normalizeModelsCompleteArgs supports model+prompt, context object, messages array, and shorthand", () => {
	assert.deepEqual(normalizeModelsCompleteArgs([{ provider: "anthropic", id: "claude-opus-5-6" }, "hello", { json: true, maxTokens: 512 }]), {
		prompt: "hello",
		model: { provider: "anthropic", id: "claude-opus-5-6" },
		maxTokens: 512,
		json: true,
	});
	assert.deepEqual(normalizeModelsCompleteArgs(["Fable", { system: "sys", prompt: "hi", reasoning: "low" }]), {
		prompt: "hi",
		model: "Fable",
		system: "sys",
		reasoning: "low",
	});
	assert.deepEqual(normalizeModelsCompleteArgs(["Fable", "hello world", { maxTokens: 256 }]), {
		prompt: "hello world",
		model: "Fable",
		maxTokens: 256,
	});
	// Shorthand: first arg string is prompt
	assert.deepEqual(normalizeModelsCompleteArgs(["Summarize this", { model: "Fable", json: true }]), {
		prompt: "Summarize this",
		model: "Fable",
		json: true,
	});
	// Standard Pi Context { systemPrompt, messages }
	assert.deepEqual(
		normalizeModelsCompleteArgs([
			{ provider: "google", id: "gemini-4-neon" },
			{ systemPrompt: "Be brief", messages: [{ role: "user", content: [{ type: "text", text: "alpha" }] }] },
		]),
		{ prompt: "alpha", model: { provider: "google", id: "gemini-4-neon" }, system: "Be brief" },
	);
});

test("resolveChatModel resolves aliases, objects, skips tripped providers on default, and refuses tripped explicit provider", async () => {
	const catalog = [
		fakeModel("google", "gemini-4-neon"),
		fakeModel("anthropic", "claude-fable-5-2"),
		fakeModel("anthropic", "claude-opus-5-6"),
	];
	const models = fakeModels(catalog);

	const opus = await resolveChatModel("Opus", models, {});
	assert.equal(opus.id, "claude-opus-5-6");

	const byObj = await resolveChatModel({ provider: "google", id: "gemini-4-neon" }, models, {});
	assert.equal(byObj.id, "gemini-4-neon");

	// Active thread model is google, but google is tripped -> falls back to healthy Fable
	const fallback = await resolveChatModel(undefined, models, {
		threadModel: { provider: "google", modelId: "gemini-4-neon" },
		isTripped: (p) => p === "google",
	});
	assert.equal(fallback.provider, "anthropic");
	assert.equal(fallback.id, "claude-fable-5-2");

	// Explicit tripped model rejects clearly
	await assert.rejects(
		() => resolveChatModel("NeonApi", models, { isTripped: (p) => p === "google" }),
		/tripped\/halted/,
	);
});

test("llm_query meters usage, parses json, enforces concurrency + per-script call & spend budgets", async () => {
	const catalog = [fakeModel("anthropic", "claude-fable-5-2")];
	let inFlight = 0;
	let peak = 0;
	const models = fakeModels(catalog, async (_model, ctx) => {
		inFlight++;
		if (inFlight > peak) peak = inFlight;
		await new Promise((r) => setTimeout(r, 25));
		inFlight--;
		const p = String(ctx.messages[0].content);
		return {
			role: "assistant",
			content: [{ type: "text", text: p.includes("JSON") ? '```json\n{"score":9}\n```' : `ok:${p}` }],
			stopReason: "stop",
			usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
		};
	});

	const { tool } = createLlmQuery({ concurrency: () => 3, maxCalls: () => 6, maxUsd: () => 0.10 });
	const makeApi = (callId: string): any => ({
		taskId: 1,
		callId,
		now: () => Date.now(),
		models,
		agent: async () => ({ model: { provider: "anthropic", modelId: "claude-fable-5-2" } }),
	});

	// Concurrency cap = 3 across 3 parallel calls -> all succeed, peak <= 3, spend = 0.09
	const batch = await Promise.all([
		tool.execute({ prompt: "JSON please", json: true } as any, makeApi("parentA/c1"), {} as any),
		tool.execute({ prompt: "second" } as any, makeApi("parentA/c2"), {} as any),
		tool.execute({ prompt: "third" } as any, makeApi("parentA/c3"), {} as any),
	]);
	assert.ok(peak >= 2 && peak <= 3, `expected peak in 2..3, got ${peak}`);
	const first: any = batch[0];
	assert.equal(first.isError, undefined);
	assert.deepEqual(first.structuredOutput.parsed, { score: 9 });
	assert.equal(first.usage.cost.total, 0.03);
	const subj = tool.subject?.({ prompt: "JSON please" } as any, { structuredOutput: first.structuredOutput, details: undefined });
	assert.equal((subj as any).model, "anthropic/claude-fable-5-2");
	assert.equal((subj as any).tokens, 60);

	// 4th call puts spend at 0.12 (allowed while budget was 0.09 < 0.10), 5th call rejects on spend cap!
	await tool.execute({ prompt: "fourth" } as any, makeApi("parentA/c4"), {} as any);
	await assert.rejects(
		() => tool.execute({ prompt: "fifth" } as any, makeApi("parentA/c5"), {} as any),
		/spend budget exceeded/,
	);

	// Per-call input char cap
	await assert.rejects(
		() => tool.execute({ prompt: "x".repeat(LLM_QUERY_MAX_INPUT_CHARS + 1) } as any, makeApi("parentB/c1"), {} as any),
		/per-call cap/,
	);
});

test("Dual-RLM single-step inside QuickJS CodemodeSandbox: models.classify + models.complete together", async () => {
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 << 20 });
	const catalog = [fakeModel("anthropic", "claude-fable-5-2")];
	const models = fakeModels(catalog);
	const llmQuery = createLlmQuery({ concurrency: () => 4 });
	const tool = createCodemodeTool({ sandbox, maxConcurrentModelCalls: 16, globals: [llmQuery.global] });

	const docs = new Map<string, any>();
	const initDoc = (kind: string) =>
		kind === "pi.codemode.journal" ? { entries: [] } : kind === "pi.codemode.store" ? { values: {} } : {};
	const getDoc = (token: any, owner: any) => {
		const kind = token?.kind ?? token?.definition?.kind ?? String(token);
		const k = `${kind}:${owner}`;
		if (!docs.has(k)) docs.set(k, typeof token?.definition?.initial === "function" ? token.definition.initial() : initDoc(kind));
		return docs.get(k);
	};

	const executedTools: string[] = [];
	const api: any = {
		taskId: 9,
		conversationId: 1,
		callId: "cm_dual_1",
		now: () => Date.now(),
		agent: async () => ({ callable: [llmQuery.tool], extensions: [], model: { provider: "anthropic", modelId: "claude-fable-5-2" } }),
		models,
		commit: async (fn: any) => fn({ doc: async (token: any, owner: any) => getDoc(token, owner) }),
		snapshot: async () => undefined,
		watchDoc: async () => ({ value: { nestedTools: [] }, start: () => {}, stop: async () => {} }),
		executeTool: async (name: string, args: any, context: any, opts?: any) => {
			executedTools.push(name);
			if (name === "pi.codemode.models.classify") {
				const res = {
					structured: true as const,
					structuredOutput: { answers: { keep: { choice: "yes", probability: 0.92 } }, stopReason: "stop" },
					isError: false,
					diagnostics: [],
					durationMs: 5,
				};
				return opts?.wait === false ? { taskId: 201, result: async () => res } : res;
			}
			if (name === LLM_QUERY_TOOL) {
				const out: any = await llmQuery.tool.execute(args, { ...api, callId: `cm_dual_1/g${executedTools.length}` }, context);
				const res = {
					taskId: 202,
					structured: true as const,
					structuredOutput: out.structuredOutput,
					isError: !!out.isError,
					diagnostics: [],
					usage: out.usage,
					durationMs: 12,
				};
				return opts?.wait === false ? { taskId: 202, result: async () => res } : res;
			}
			throw new Error(`unexpected tool ${name}`);
		},
	};

	const script = `
		const clf = { provider: "test", id: "clf" };
		const chat = { provider: "anthropic", id: "claude-fable-5-2" };
		const s1 = await models.classify(clf, {
			state: { text: "important signal" },
			questions: { keep: { type: "choice", instructions: "keep?", criteria: { yes: "keep", no: "drop" } } }
		});
		const s2 = await models.complete(chat, "Synthesize: " + s1.answers.keep.choice);
		return { s1: s1.answers.keep.choice, s2: s2.text, model: s2.model };
	`;
	const out: any = await tool.execute({ code: script }, api, {} as any);
	assert.equal(out.isError, false, JSON.stringify(out));
	const textOut = out.output.map((b: any) => b.text).join("\n");
	assert.match(textOut, /reply:anthropic\/claude-fable-5-2:Synthesize: yes/);
	assert.deepEqual(executedTools, ["pi.codemode.models.classify", "llm_query"]);
});

test("arbitrary-depth recursive llm_query: depth 3 inside QuickJS with concurrency=1 (no deadlock, shared budget)", async () => {
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 << 20 });
	const catalog = [fakeModel("anthropic", "claude-fable-5-2")];
	const observedToolsByPrompt: Record<string, string[]> = {};
	const models = fakeModels(catalog, async (_model, ctx) => {
		const first = String(ctx.messages[0].content);
		observedToolsByPrompt[first] = (ctx.tools ?? []).map((t: any) => t.name);
		// If this child already received a codemode toolResult, distill and return it
		const toolRes = ctx.messages.find((m: any) => m.role === "toolResult");
		if (toolRes) {
			const body = toolRes.content.map((c: any) => c.text ?? "").join("\n");
			return {
				role: "assistant",
				content: [{ type: "text", text: `distilled[${first}]:${body}` }],
				stopReason: "stop",
				usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
			};
		}
		if (first === "level-1") {
			return {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc_l1",
						name: "codemode",
						arguments: { code: `const r = await tools.llm_query({ prompt: "level-2", recursive: true }); return r.text;` },
					},
				],
				stopReason: "toolUse",
				usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
			};
		}
		if (first === "level-2") {
			return {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc_l2",
						name: "codemode",
						arguments: { code: `const r = await models.complete("level-3", { recursive: true }); return r.text;` },
					},
				],
				stopReason: "toolUse",
				usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
			};
		}
		// level-3 leaf settles directly without needing another codemode turn
		return {
			role: "assistant",
			content: [{ type: "text", text: "leaf-answer-42" }],
			stopReason: "stop",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
		};
	});

	// concurrency=1 proves releasing semaphore before executing child codemode prevents deadlock at depth 3!
	const llmQuery = createLlmQuery({ concurrency: () => 1, maxCalls: () => 16, maxUsd: () => 1.0 });
	const cmTool = createCodemodeTool({ sandbox, maxConcurrentModelCalls: 16, globals: [llmQuery.global] });

	const docs = new Map<string, any>();
	const initDoc = (kind: string) =>
		kind === "pi.codemode.journal" ? { entries: [] } : kind === "pi.codemode.store" ? { values: {} } : {};
	const getDoc = (token: any, owner: any) => {
		const kind = token?.kind ?? token?.definition?.kind ?? String(token);
		const k = `${kind}:${owner}`;
		if (!docs.has(k)) docs.set(k, typeof token?.definition?.initial === "function" ? token.definition.initial() : initDoc(kind));
		return docs.get(k);
	};

	let nextTaskId = 100;
	const makeApi = (callId: string, taskId: number): any => ({
		taskId,
		conversationId: 1,
		callId,
		now: () => Date.now(),
		agent: async () => ({ callable: [llmQuery.tool, cmTool], extensions: [], model: { provider: "anthropic", modelId: "claude-fable-5-2" } }),
		models,
		commit: async (fn: any) => fn({ doc: async (token: any, owner: any) => getDoc(token, owner) }),
		snapshot: async () => undefined,
		watchDoc: async () => ({ value: { nestedTools: [] }, start: () => {}, stop: async () => {} }),
		executeTool: async (name: string, args: any, context: any, opts?: any) => {
			const childTaskId = ++nextTaskId;
			const childCallId = `${callId}/c${childTaskId}`;
			const childApi = makeApi(childCallId, childTaskId);
			if (name === LLM_QUERY_TOOL) {
				const out: any = await llmQuery.tool.execute(args, childApi, context);
				const res = {
					taskId: childTaskId,
					structured: true as const,
					structuredOutput: out.structuredOutput,
					output: out.output,
					isError: !!out.isError,
					diagnostics: [],
					usage: out.usage,
					durationMs: 5,
				};
				return opts?.wait === false ? { taskId: childTaskId, result: async () => res } : res;
			}
			if (name === "codemode") {
				const out: any = await cmTool.execute(args, childApi, context);
				// Match real pi-durable NestedToolExecutionResult: tools without structuredOutputSchema put their text output in `structuredOutput`!
				const textItems = (out.output ?? []).filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text);
				const structuredOutput = textItems.length === 1 ? textItems[0] : out.output;
				const res = {
					taskId: childTaskId,
					structuredOutput,
					isError: !!out.isError,
					diagnostics: out.diagnostics ?? [],
					durationMs: 5,
				};
				return opts?.wait === false ? { taskId: childTaskId, result: async () => res } : res;
			}
			throw new Error(`unexpected tool ${name}`);
		},
	});

	const rootOut: any = await cmTool.execute(
		{ code: `return await tools.llm_query({ prompt: "level-1", recursive: true });` },
		makeApi("cm_rec_root", 1),
		{} as any,
	);
	assert.equal(rootOut.isError, false, JSON.stringify(rootOut));
	const textOut = rootOut.output.map((b: any) => b.text).join("\n");
	assert.match(textOut, /distilled\[level-1\].*distilled\[level-2\].*leaf-answer-42/);
	assert.deepEqual(observedToolsByPrompt["level-1"], ["codemode"]);
	assert.deepEqual(observedToolsByPrompt["level-2"], ["codemode"]);
	assert.deepEqual(observedToolsByPrompt["level-3"], ["codemode"]);
	// Extension wrap unlocks callers: ["model", "tools"]
	const wrap = (llmQuery.extension() as any).wraps[0].wrap;
	const wrappedCm = wrap({ name: "codemode", callers: ["model"], description: "base" });
	assert.deepEqual(wrappedCm.callers, ["model", "tools"]);
	assert.match(wrappedCm.description, /recursive: true/);
});
