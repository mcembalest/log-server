// The contact card's two driver rows (briefs/BRIEF-model-plan-select.md): what log's threads run on, and what a job's
// agent runs on when its formula doesn't say. Each option is one model + harness + payer, read here and sent to the UI as
// finished phrases; the UI hardcodes none of it.
//
// A choice already lives in three places, and the card writes exactly those (no store of its own):
//   Threads  log.mjs MODELS (POST /api/model, the conversation's stored model) and log_state "neon" {plan} (agy.mjs,
//            POST /api/neon, only for a Neon row);
//   Workers  log_state "models" key "default" {model}: the worker models record rexcel set writes per cel
//            (address -> {formula, model}), plus this one non-address key that workers/engine.lua reads when a formula
//            gives no --model (default_model). An address is never "default", so renames and rexcel set don't touch it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { get, set } from "./state.mjs";

// Full names by model id; an id not listed shows as itself.
const NAMES = { "claude-opus-5-5": "Claude Opus 5.5", "gemini-4-neon": "Gemini 4 Neon" };
// The harness a thread's model runs through (log.mjs: pi-durable's anthropic provider; agy.mjs for Neon).
const HARNESS = { anthropic: "pi", agy: "agy" };
// What pays for Neon, by agy.mjs plan: "pro" is the user's AI Pro sign-in (cost.mjs QUOTA.agy), "key" their Gemini key.
const NEON_PAYER = { pro: "AI Pro", key: "API key" };

// Claude Code's models for a worker (workers/engine.lua passes the id as --model), and the one it falls back to.
export const WORKER_MODELS = [
	{ id: "sonnet", name: "Sonnet 5.5" },
	{ id: "opus", name: "Opus 5.5" },
	{ id: "haiku", name: "Haiku 5.5" },
];
export const WORKER_DEFAULT = "sonnet";
export const WORKER_HARNESS = "Claude Code";

export const workerModel = (home) => {
	try {
		const m = get("models", "default", null, home)?.model;
		return WORKER_MODELS.some((w) => w.id === m) ? m : WORKER_DEFAULT;
	} catch {
		return WORKER_DEFAULT;
	}
};
export const setWorkerModel = (home, id) => {
	if (!WORKER_MODELS.some((w) => w.id === id)) throw new Error(`worker model must be one of ${WORKER_MODELS.map((w) => w.id).join(", ")}`);
	set("models", "default", { model: id }, home);
	return id;
};

const readJson = (p) => {
	try {
		return JSON.parse(readFileSync(p, "utf8"));
	} catch {
		return {};
	}
};
// Who pays for a provider's pi sign-in: pi's auth.json entry type, "oauth" (a subscription sign-in) or "api_key".
export const piPayer = (authPath, provider) => {
	const t = readJson(authPath)[provider]?.type;
	return t === "oauth" ? "Claude plan" : t === "api_key" ? "API key" : "Claude plan?";
};
// Claude Code's own: ~/.claude.json's oauthAccount (a signed-in plan, its billingType the subscription) else a key.
export const claudeCodePayer = (claudeJson = `${homedir()}/.claude.json`) => {
	const a = readJson(claudeJson).oauthAccount;
	return a ? "Claude plan" : "API key";
};

// models: log.mjs MODELS; current: the thread model's alias and the Neon plan; authPath: pi's auth.json.
export const drivers = ({ home, models, model, neonPlan, plans, authPath, claudeJson }) => {
	const threads = [];
	for (const [alias, m] of Object.entries(models)) {
		const name = NAMES[m.modelId] ?? m.modelId;
		const harness = HARNESS[m.provider] ?? m.provider;
		if (m.provider === "agy") {
			for (const plan of plans) threads.push({ id: `${alias}:${plan}`, model: alias, plan, label: `${name} · ${harness} · ${NEON_PAYER[plan] ?? plan}` });
		} else threads.push({ id: alias, model: alias, label: `${name} · ${harness} · ${piPayer(authPath, m.provider)}` });
	}
	const cur = threads.find((o) => o.model === model && (!o.plan || o.plan === neonPlan));
	const payer = claudeCodePayer(claudeJson);
	return {
		threads: { label: "Threads", current: cur?.id ?? "", options: threads, unlisted: cur ? "" : model },
		workers: {
			label: `Workers · ${WORKER_HARNESS}`,
			current: workerModel(home),
			options: WORKER_MODELS.map((w) => ({ id: w.id, label: `${w.name} · ${payer}` })),
		},
	};
};
