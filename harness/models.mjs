import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { NEON } from "./agy.mjs";

const piDir = `${homedir()}/.pi/agent`;
export const authPath = `${piDir}/auth.json`;
// The models the view's toggle offers, by the alias it shows ("Opus or Neon"). Neon is Gemini 4 Neon
// through the Antigravity CLI (agy.mjs): its effort level and its plan (his AI Pro sign-in or his paid Gemini key, the
// contact card's "Neon runs on") are in log_state "neon" (state.mjs), read at each turn, so not part of the stored model.
export const MODELS = {
	Opus: { provider: "anthropic", modelId: "claude-opus-5-5" },
	Neon: NEON,
};
export const modelName = (m) =>
	Object.keys(MODELS).find((k) => MODELS[k].provider === m?.provider && MODELS[k].modelId === m?.modelId) ?? m?.modelId ?? "";
// REXCEL_MODEL, when set, overrides the conversation's stored model at startup; otherwise the stored one (the
// toggle's last choice) stays, and Opus is only the first run's default.
// It names a MODELS key (Opus, Neon), "<provider>/<modelId>", or a bare model id of Opus's provider.
const parseModel = (s) => {
	if (!s) return undefined;
	if (Object.hasOwn(MODELS, s)) return MODELS[s];
	const i = s.indexOf("/");
	return i > 0 ? { provider: s.slice(0, i), modelId: s.slice(i + 1) } : { provider: MODELS.Opus.provider, modelId: s };
};
export const envModel = parseModel(process.env.REXCEL_MODEL);

// Share pi's auth.json, so refreshed tokens reach pi too.
const loadAuth = () => JSON.parse(readFileSync(authPath, "utf8"));
export const credentials = {
	read: async (id) => loadAuth()[id],
	list: async () => Object.entries(loadAuth()).map(([providerId, c]) => ({ providerId, type: c.type })),
	modify: async (id, fn) => {
		const auth = loadAuth();
		const next = await fn(auth[id]);
		if (next === undefined) delete auth[id];
		else auth[id] = next;
		writeFileSync(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
		return next;
	},
	delete: async (id) => credentials.modify(id, async () => undefined),
};
