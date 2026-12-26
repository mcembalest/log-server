import { observe } from "../server/observe.ts";
import { defineTool, defineExtension, wrapTool } from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byteLen } from "../server/codemode-calls.ts";
import { conf } from "../server/config.ts";
export { createLlmQuery, LLM_QUERY_TOOL } from "./llm-query.ts";

// Code mode: the model may write one JavaScript script that calls these same tools (await tools.bash({ command }), ...)
// in a QuickJS sandbox, so a fan-out over many cels or files returns a few lines instead of every output. Scripts
// survive a restart: each result a script got is journaled and replayed, and its unfinished calls follow their own
// replay policy. Only `read` may rerun after a crash (reading again is side-effect-free); `write`, `edit`, and `bash`
// may not (a replayed write would overwrite intervening edits, an edit apply twice, a command act twice), so an
// interrupted one is reported to the script, or the model, as interrupted. todo is replay-safe already.
export const observeTool = defineTool({
	name: "observe", callers: ["tools"], replay: "safe",
	description: "Local metadata. Omit all for snapshot, or select threads/workers (true or up to four IDs), release, congestion, orphans. Check partial.",
	parameters: { type: "object", additionalProperties: false, properties: {
		threads: { anyOf: [{ type: "boolean" }, { type: "array", maxItems: 4, items: { type: "integer" } }] },
		workers: { anyOf: [{ type: "boolean" }, { type: "array", maxItems: 4, items: { type: "string" } }] },
		release: { type: "boolean" }, congestion: { type: "boolean" }, orphans: { type: "boolean" },
	} },
	structuredOutputSchema: { type: "object", additionalProperties: true },
	execute: async (args, api, context) => {
		// Never widen a restricted tool set to include cross-thread or filesystem metadata.
		const enabled = new Set((await api.agent(context)).callable.map(t => t.name));
		if (!enabled.has("sql") || !enabled.has("bash")) throw new Error("observe requires local SQL and bash access");
		const structuredOutput = observe(args);
		return { structuredOutput, output: [{ type: "text", text: JSON.stringify(structuredOutput) }] };
	},
});

export const replaySafe = defineExtension({ name: "replay", tools: [observeTool], wraps: ["read"].map((name) => wrapTool({ name } as any, (tool: any) => ({ ...tool, replay: "safe" }))) });

// Context-boundary membrane for direct top-level tool calls (nested calls inside codemode keep full output out of
// context — up to 1 MiB for bash — so scripts can filter without extra round-trips).
// Byte/line/time caps are codemode.bashInlineBytes, codemode.bashInlineLines, codemode.readInlineBytes and
// codemode.bashTimeoutSec in server/config.ts, read live.
export const READ_INLINE_LINES = 400;
export const CODEMODE_MAX_OUTPUT_TOKENS = 4_000;
export const CODEMODE_MODEL_CONCURRENCY_DEFAULT = 16;
export const CODEMODE_MODEL_CONCURRENCY_MAX = 24;

export const codemodeModelConcurrency = (raw = process.env.LOG_CODEMODE_MODEL_CONCURRENCY): number => {
	const base = conf("codemode.modelConcurrency");
	const n = raw !== undefined && raw.trim() !== "" ? Number(raw) : base;
	if (!Number.isFinite(n)) return base;
	return Math.max(1, Math.min(CODEMODE_MODEL_CONCURRENCY_MAX, Math.floor(n)));
};
export const codemodeMaxOutputTokens = (): number => conf("codemode.maxOutputTokens");

export const capTail = (text: string, maxBytes = conf("codemode.bashInlineBytes"), maxLines = conf("codemode.bashInlineLines")) => {
	const lines = text.split("\n");
	let out = lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text;
	if (Buffer.byteLength(out, "utf8") > maxBytes) {
		const slice = out.slice(-maxBytes);
		const nl = slice.indexOf("\n");
		out = nl >= 0 && nl < slice.length - 1 ? slice.slice(nl + 1) : slice;
	}
	return { text: out, truncated: out.length < text.length, totalBytes: Buffer.byteLength(text, "utf8"), totalLines: lines.length };
};

export const capHead = (text: string, maxBytes = conf("codemode.readInlineBytes"), maxLines = READ_INLINE_LINES) => {
	const lines = text.split("\n");
	const kept: string[] = [];
	let bytes = 0;
	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const b = Buffer.byteLength(lines[i], "utf8") + (i ? 1 : 0);
		if (kept.length > 0 && bytes + b > maxBytes) break;
		kept.push(lines[i]);
		bytes += b;
	}
	const out = kept.join("\n");
	return { text: out, truncated: kept.length < lines.length, shownLines: kept.length, totalLines: lines.length };
};

// A thread's bash stops at codemode.bashTimeoutSec whatever timeout it asks for: the user's message waits behind a running tool
// And an unbounded grep held main for 2.4 h. Longer work goes to a durable job.
export const bashCap = defineExtension({
	name: "bash-cap",
	wraps: [
		wrapTool({ name: "bash" } as any, (tool: any) => ({
			...tool,
			description: `${tool.description ?? ""} Inline commands block this thread for up to ${conf("codemode.bashTimeoutSec")}s; submit long work via rexcel.`,
			subject: (args: any): Record<string, string> => {
				const raw = typeof args?.command === "string" ? args.command : "";
				const line =
					raw
						.split("\n")
						.map((l: string) => l.trim())
						.find((l: string) => l && !l.startsWith("#") && !/^export\s+PATH=/.test(l) && !/^cd\s+\S+$/.test(l)) ??
					raw.trim();
				return { command: line.slice(0, 160) };
			},
			execute: async (args: Record<string, any>, api: any, context: any) => {
				const cap = conf("codemode.bashTimeoutSec");
				const timeout = Math.min(args?.timeout ?? cap, cap);
				try {
					const res = await tool.execute({ ...args, timeout }, api, context);
					if (api?.caller !== "tools" && typeof res?.structuredOutput?.output === "string") {
						const raw: string = res.structuredOutput.output;
						const maxBytes = conf("codemode.bashInlineBytes"), maxLines = conf("codemode.bashInlineLines");
						const capped = capTail(raw, maxBytes, maxLines);
						if (capped.truncated) {
							let spill = res.structuredOutput.fullOutputPath as string | undefined;
							if (!spill) {
								try {
									spill = join(tmpdir(), `log-bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
									writeFileSync(spill, raw, "utf8");
								} catch {
									spill = undefined;
								}
							}
							const msg = `Inline bash output capped to ${maxLines} lines / ${Math.round(maxBytes / 1000)}KB (${capped.totalLines} lines, ${capped.totalBytes} bytes total).${spill ? ` Full output: ${spill} — inspect with codemode or read.` : " Use codemode to filter large output out of context."}`;
							return {
								...res,
								output: [{ type: "text", text: capped.text }],
								diagnostics: [...(res.diagnostics ?? []), { severity: "info", code: "inline_cap", message: msg }],
							};
						}
					}
					return res;
				} catch (e: unknown) {
					const msg = e instanceof Error ? e.message : String(e);
					if (!/timed out/.test(msg)) throw e;
					throw new Error(`${msg}. Check partial results and active jobs before retrying. Submit remaining work with rexcel run 'command' --key STAGE-VERSION. Add --heavy for CPU-intensive jobs.`);
				}
			},
		})),
		wrapTool({ name: "read" } as any, (tool: any) => ({
			...tool,
			execute: async (args: Record<string, any>, api: any, context: any) => {
				const res = await tool.execute(args, api, context);
				if (api?.caller !== "tools" && args?.limit === undefined && Array.isArray(res?.output) && res.output.length === 1 && res.output[0]?.type === "text") {
					const raw: string = res.output[0].text;
					const maxBytes = conf("codemode.readInlineBytes");
					const capped = capHead(raw, maxBytes);
					if (capped.truncated) {
						const start = Math.max(1, Number(args?.offset ?? 1));
						const end = start + capped.shownLines - 1;
						const msg = `Inline read capped to ${capped.shownLines} lines / ${Math.round(maxBytes / 1000)}KB (showing lines ${start}-${end}). Use offset=${end + 1} with limit, or tools.read inside codemode to filter out of context.`;
						return {
							...res,
							output: [{ type: "text", text: capped.text }],
							diagnostics: [...(res.diagnostics ?? []), { severity: "info", code: "inline_cap", message: msg }],
						};
					}
				}
				return res;
			},
		})),
	],
});

export const SYS1_CAPABILITY_SPEC = [
	"System One (`models.classify`): zero-output-token, single-prefill typed evaluator (`state` + named `questions` -> calibrated `answers`). It does not generate free-form text or drive control flow; your script owns loops, branching, composition, and side effects while System One supplies calibrated judgments over unstructured text and images faster than an LLM.",
	"- `state`: any structured JSON object (multi-record trees, pairs to compare) and/or `images` (multi-image supported; e.g. up to 32/req on Clef-2, 262k multimodal tokens on Gemini Decision 2). Point questions at nested fields via backticked dot/index paths (e.g. `items[0].body`).",
	"- `questions`: independent typed primitives evaluated in parallel over one shared input prefill (asking many atomic questions on the same state adds almost no extra latency or input cost; answers do not condition one another): `bool`/`noul` (calibrated P(yes)), `choice` (explicit `{ label: meaning }` criteria with boundaries/examples -> `choice`, full `probabilities`, `confidence`; act on `probabilities[choice]`), `score` (ordinal scale -> level + full per-level probability distribution, exposing split/bimodal uncertainty). Backends outside the core schema may also expose spatial `box`/`boxes` (`jev-1.16.0`, `d1-2B`), `estimate` (median + [p10, p90]), or `read` (calibrated span extraction).",
	"- Compose in code: combine probabilities into arithmetic composites, rank/filter/group across collections, feed into classical models, or branch/escalate uncertain items to `llm_query` / `models.complete`.",
	"- Per-block UI display hint (optional line 1-2 comment): `// @show: both | diagram | code | none` (or `\"show\"` in `// @options:`). Use `none` for routine plumbing (git, tests, builds, quick file reads) so the chat stays clean; use `diagram` or `both` when the dataflow, SQL plan, or model orchestration is worth visualizing; user toggles always override.",
].join("\n");

// Appends the unified multi-vendor System One specification to codemode's tool description without patching pi-durable.
export const sys1Description = defineExtension({
	name: "sys1-description",
	wraps: [
		wrapTool({ name: "codemode" } as any, (tool: any) => ({
			...tool,
			description: typeof tool.description === "string" && !tool.description.includes("System One (`models.classify`)")
				? `${tool.description}\n\n${SYS1_CAPABILITY_SPEC}`
				: tool.description,
		})),
	],
});

// Records the out-of-context output size of every nested codemode tool call (`api.caller === "tools"`)
// so the Context-Boundary Execution Strip shows exact out -> in byte compression even after pi-durable prunes temp docs.
const METERED_TOOLS = ["read", "write", "edit", "bash", "history", "memory", "standing", "keys", "todo", "artifact", "sql", "tracepress", "llm_query", "pi.codemode.models.classify"];
export const codemodeMeter = (
	record: (nestedCallId: string, outBytes: number) => void,
	recordSys1?: (nestedCallId: string, result: unknown) => void,
	recordSys2?: (nestedCallId: string, result: unknown) => void,
) =>
	defineExtension({
		name: "codemode-meter",
		wraps: METERED_TOOLS.map((name) =>
			wrapTool({ name } as any, (tool: any) => ({
				...tool,
				execute: async (args: any, api: any, context: any) => {
					const res = await tool.execute(args, api, context);
					const cid = (api as any)?.callId;
					if (api?.caller === "tools" && typeof cid === "string") {
						const payload = (res as any)?.structuredOutput ?? (res as any)?.content ?? res;
						const sz = byteLen(payload);
						record(cid, sz);
						if (name === "pi.codemode.models.classify" && recordSys1 && (res as any)?.structuredOutput) {
							recordSys1(cid, (res as any).structuredOutput);
						}
						if (name === "llm_query" && recordSys2 && (res as any)?.structuredOutput) {
							recordSys2(cid, (res as any).structuredOutput);
						}
					}
					return res;
				},
			})),
		),
	});
