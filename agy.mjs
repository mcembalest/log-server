// Neon threads (briefs/BRIEF-neon-threads.md): a thread whose model is Neon runs each turn through the Antigravity CLI
// over ACP (`agy-pro acp` / `agy-key acp`), while pi-durable keeps the thread's history. Everything generic — the ACP
// protocol, sessions, prompts, MCP bridging of Log's tools, native tool recording and spans — is acp.mjs; this file is
// only Antigravity's preset (briefs/BRIEF-harness-adapter.md):
//
// - Effort: log_state "neon" (state.mjs) {"effort": "high"} (low, medium, high, xhigh), set via session/set_config_option
//   ("thought_level") before each prompt: no rebuild, no restart.
// - Plan: the same file's "plan" says what pays for Neon (the contact card's switch, POST /api/neon): "pro" runs
//   ~/.local/bin/agy-pro (the user's AI Pro sign-in, subscription quota, $0), "key" runs ~/.local/bin/agy-key (their paid
//   Gemini key, billed per token at NEON_KEY_PRICES; the answer's responseModel ends in "@key"). Read at each turn.
//   Each wrapper has its own agy home, so a conversation begun on one plan is not resumed on the other.
// - System instructions go into session/new's `_meta.antigravity.systemPrompt.append` (250 KB measured whole, outside
//   agy's 192,000-byte user message cut and its conversation history).
// - Usage is recorded as "agy/gemini-4-neon"; `usage_update.used` is the context size pi-durable compacts on.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import * as acp from "./acp.mjs";
import { harnessHooks } from "./harness.mjs";
import { appendQuota, readQuota } from "./quota.mjs";
import { getDoc, setDoc } from "./state.mjs";

export const AGY = "agy";
// Bytes of UTF-8, not characters: agy cuts a single user message at 192,000 bytes, end first.
export const PROMPT_MAX = 180_000;
export const NEON_ID = "gemini-4-neon";
// The contact card's Neon (log.mjs MODELS): the effort is not part of the stored model, so changing it needs no
// configure() of any thread.
export const NEON = { provider: AGY, modelId: NEON_ID };
export const EFFORTS = ["low", "medium", "high", "xhigh"];
export const DEFAULT_EFFORT = "high";
// Log's tools agy may call, when the thread offers them.
export const NEON_TOOLS = ["bash", "read", "write", "edit", "todo", "artifact", "history", "codemode"];

export const agyDir = (home) => join(home, "agy");
export const threadDir = (home, thread) => join(agyDir(home), String(thread).replace(/[^\w.-]/g, "_"));

export const PLANS = ["pro", "key"];
export const DEFAULT_PLAN = "pro";
const neonSettings = (home) => {
	try {
		const o = getDoc("neon", {}, home);
		return o && typeof o === "object" ? o : {};
	} catch {
		return {};
	}
};
export const neonPlan = (home) => {
	const p = neonSettings(home).plan;
	return PLANS.includes(p) ? p : DEFAULT_PLAN;
};
export const setNeonPlan = (home, plan) => {
	if (!PLANS.includes(plan)) throw new Error(`plan must be one of ${PLANS.join(", ")}`);
	const from = neonPlan(home);
	if (from !== plan) try { appendQuota(home, { at: Date.now(), provider: AGY, plan, kind: "plan", from, to: plan }); } catch {}
	setDoc("neon", { ...neonSettings(home), plan }, home);
	return plan;
};
export const neonEffort = (home) => {
	const e = neonSettings(home).effort;
	return EFFORTS.includes(e) ? e : DEFAULT_EFFORT;
};

// The plan's wrapper (agy-pro or agy-key) on PATH (the test's stub), else in ~/.local/bin (launchd's PATH may lack it).
// $LOG_AGY_BIN, when set, is used for both plans.
export const agyBin = (env = process.env, plan = DEFAULT_PLAN) => {
	if (env.LOG_AGY_BIN) return env.LOG_AGY_BIN;
	const name = plan === "key" ? "agy-key" : "agy-pro";
	for (const d of (env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, name))) return join(d, name);
	return join(homedir(), ".local/bin", name);
};

// ---- The MCP server config agy runs Log's tools through ----

// Written into <log home>/agy/plugin/ for backwards compatibility, and read as the source of url/tokenFile when the
// adapter is built without them.
export const pluginFiles = ({ home, url, tokenFile, node = process.execPath, shim = join(import.meta.dirname, "agy-mcp.mjs") }) => {
	const dir = join(agyDir(home), "plugin");
	const manifest = {
		name: acp.PLUGIN,
		version: "1.0.0",
		description: "Log's tools (bash, read, write, edit, todo, artifact, history, codemode) for Neon threads, run by log under the same rules as Opus's.",
	};
	const mcpConfig = { mcpServers: { [acp.SERVER]: { command: node, args: [shim], env: { LOG_AGY_URL: url, LOG_AGY_TOKEN_FILE: tokenFile, LOG_AGY_HOME: agyDir(home) } } } };
	return { dir, file: join(dir, "plugin.json"), manifest, mcpFile: join(dir, "mcp_config.json"), mcpConfig };
};
export const writePlugin = (opts) => {
	const p = pluginFiles(opts);
	mkdirSync(p.dir, { recursive: true });
	writeFileSync(p.file, `${JSON.stringify(p.manifest, null, 2)}\n`);
	writeFileSync(p.mcpFile, `${JSON.stringify(p.mcpConfig, null, 2)}\n`);
	return p;
};

// ---- Usage ----

// Gemini 4 Neon's published paid-API rates ($ per million tokens), used when plan is "key" (AI Pro stays $0 quota).
// Output includes thinking tokens; implicit caching has no write fee.
export const NEON_KEY_PRICES = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
const keyCost = ({ input, output, cacheRead }) => {
	const c = { input: (input * NEON_KEY_PRICES.input) / 1e6, output: (output * NEON_KEY_PRICES.output) / 1e6, cacheRead: (cacheRead * NEON_KEY_PRICES.cacheRead) / 1e6, cacheWrite: 0 };
	return { ...c, total: c.input + c.output + c.cacheRead };
};
export const usageOfAcp = (u, contextUsed = 0, plan = DEFAULT_PLAN) => acp.usageOfAcp(u, contextUsed, plan === "key" ? keyCost : undefined);
export const usageOf = acp.usageOf;

// "Resets in 47m34s" (also 4d2h, 1h5m) as ms; undefined when the text has no reset time.
export const parseReset = (text) => {
	const m = /resets?\s+in\s+((?:\d+(?:\.\d+)?\s*[dhms]\s*)+)/i.exec(String(text));
	if (!m) return undefined;
	const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
	return [...m[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)].reduce((t, [, n, u]) => t + Number(n) * unit[u.toLowerCase()], 0);
};
// Text that says the quota is used up: "Individual quota reached", RESOURCE_EXHAUSTED, or a 429 in the same message as
// "quota". A bare 429 is not enough ("line 429" of a stack trace).
export const isExhaustion = (text) => {
	const t = String(text);
	return /individual quota reached|resource_exhausted/i.test(t) || (/\b429\b/.test(t) && /quota/i.test(t));
};
const RETRY_MS = 10 * 60_000;
// An agy answer that says the quota is used up: one "exhausted" row per plan per reset window, with the reset time as
// an absolute ms. Retries (same plan, same reset time, or within 10 min) return the existing row. Returns the row, or
// undefined for any other text.
export const recordExhausted = (home, text, at = Date.now()) => {
	if (!isExhaustion(text)) return;
	const ms = parseReset(text);
	const plan = neonPlan(home);
	const resetsAt = ms !== undefined ? at + ms : undefined;
	const prior = readQuota(home).findLast((r) => r.kind === "exhausted" && r.plan === plan);
	if (prior) {
		const sameWindow = resetsAt !== undefined && prior.resetsAt !== undefined ? Math.abs(resetsAt - prior.resetsAt) < RETRY_MS : at - prior.at < RETRY_MS || (resetsAt === undefined && prior.resetsAt > at);
		if (sameWindow) return prior;
	}
	try {
		return appendQuota(home, { at, provider: AGY, plan, kind: "exhausted", ...(resetsAt !== undefined && { resetsAt }), raw: String(text).slice(0, 2000) });
	} catch {}
};

// ---- The preset ----

const isKey = ({ cost, responseModel } = {}) => (cost ?? 0) > 0 || String(responseModel ?? "").endsWith("@key");

export const agyPreset = {
	id: "acp:agy",
	providerId: AGY,
	providerName: "Antigravity (agy)",
	label: "Neon",
	alias: "Neon",
	api: "agy-acp",
	authName: "agy-pro (AI Pro sign-in)",
	dirName: "agy",
	legacyEnv: true,
	hostTools: NEON_TOOLS,
	capabilities: { loop: "external", ownsSession: true, caching: "implicit", measuresModelCalls: false, nativeTools: true },
	model: {
		id: NEON_ID,
		name: "Gemini 4 Neon (agy)",
		baseUrl: "agy://acp",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	},
	shim: join(import.meta.dirname, "agy-mcp.mjs"),
	mcpConfigFile: (home) => pluginFiles({ home }).mcpFile,
	resolveRun: (home, env) => {
		const plan = neonPlan(home);
		const effort = neonEffort(home);
		return {
			bin: agyBin(env, plan),
			args: ["acp"],
			modelId: `${NEON_ID}-${effort}${plan === "key" ? "@key" : ""}`,
			configOptions: { model: NEON_ID, thought_level: effort },
			meta: { plan, effort },
		};
	},
	sessionNewMeta: (systemAppend) => ({ antigravity: { systemPrompt: { append: systemAppend } } }),
	priceUsage: (raw, contextUsed, run) => usageOfAcp(raw, contextUsed, run.meta.plan),
	billing: (info) => (isKey(info) ? { kind: "metered", label: "Gemini API key" } : { kind: "quota", label: "AI Pro subscription quota" }),
	describe: (model, home) => {
		const plan = home ? neonPlan(home) : DEFAULT_PLAN;
		const on = plan === "key" ? "The user's paid Gemini API key (billed per token)" : "The user's AI Pro sign-in (subscription quota)";
		return (
			`Model: Gemini 4 Neon (${model?.modelId ?? NEON_ID}), run through the Antigravity CLI (agy acp) on ${on} (~/Code/log/agy.mjs, acp.mjs). ` +
			"Log's tools reach you via MCP (server log) and run in log's shell; agy's own shell, file and web tools run on the Mac itself. " +
			"Both are shown to the user as steps and recorded in this conversation's history (log.sqlite). "
		);
	},
	// A conversation begun on the other plan lives in the other wrapper's agy home.
	canResume: (known, run) => !known?.plan || known.plan === run.meta.plan,
	saveKnown: (base, run) => ({ ...base, plan: run.meta.plan }),
};

// Adapters made here, for agyHooks (callers that install it rather than the registry's extension).
const active = new Set();

// opts: { home, bin?, mcpUrl?, mcpTokenFile?, node?, shim?, idleMs?, log?, isRunning?(thread), env?, onPermission? }.
export const agyAdapter = (opts = {}) => {
	const a = acp.createAcpAdapter(agyPreset, { promptMax: PROMPT_MAX, ...opts });
	// An error answer is where the quota text surfaces (acp.mjs errorOut / finish): note it as it ends, whoever reads it.
	if (opts.home && a.provider) {
		for (const fn of ["stream", "streamSimple"]) {
			const inner = a.provider[fn];
			if (typeof inner !== "function") continue;
			a.provider[fn] = (...args) => {
				const s = inner.apply(a.provider, args);
				s.result?.().then((m) => m?.stopReason === "error" && recordExhausted(opts.home, m.errorMessage), () => {});
				return s;
			};
		}
	}
	const close = a.close;
	a.close = () => {
		active.delete(a);
		close();
	};
	active.add(a);
	return a;
};
export const agyProvider = agyAdapter;

// The registry's hooks (harness.mjs) for Neon alone: payload.thread for provider agy, and its native tool calls
// committed on afterResponse.
export const agyHooks = defineExtension({
	name: "agy-thread",
	hooks: [
		harnessHooks((providerId) =>
			providerId === AGY ? [{ capabilities: agyPreset.capabilities, drainOwnTools: (cid) => [...active].flatMap((a) => a.drainOwnTools(cid)) }] : [],
		),
	],
});

// ---- The ACP helpers, re-exported (older callers) ----

export const { PLUGIN, SERVER, allowOf, RESUME_MAX, systemOf, systemDigests, systemUpdate, strictSchema, isLogMcpTool, extractToolOutput } = acp;
export const renderMessage = (m, self = AGY) => acp.renderMessage(m, self);
export const buildPrompt = (o) => acp.buildPrompt({ self: AGY, max: PROMPT_MAX, ...o });
export const resumePoint = (messages, started, self = AGY) => acp.resumePoint(messages, started, self);
