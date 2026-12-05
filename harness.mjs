// Log's harness seam (briefs/BRIEF-harness-adapter.md): what runs a thread's model turns, declared once, so the rest of
// log (log.mjs, telemetry.mjs, compaction.mjs, the view) asks capabilities instead of comparing provider strings.
//
// A HarnessAdapter grafts one way of running turns onto pi-durable:
//   { id, providerId, provider (a pi-ai provider for Models), models?, capabilities, billing(info), describe(model),
//     midTurn(thread), stop?(thread), mcp?(req), drainOwnTools?(thread), beforeProviderRequest?(req, runtime), close?() }
// HarnessCapabilities:
//   {
//     loop: "pi-durable" | "external",   // who runs the tool loop: pi-durable's tasks, or the harness itself
//     ownsSession: boolean,               // the harness keeps its own session per thread (needs the thread id)
//     caching: "explicit" | "implicit" | "none", // explicit: Log's cache_control prefixes are read back
//     measuresModelCalls: boolean,        // each pi.ai.request span is one real model call
//     nativeTools: boolean,               // the harness runs tools of its own (recorded as log.harness.tool spans)
//   }
// Two kinds today: piAiAdapter (a direct-API pi-ai provider: Anthropic) and acp.mjs's createAcpAdapter (an ACP agent
// CLI: agy.mjs's Neon). The registry routes by provider id and gives pi-durable one extension for all of them.
import { AssistantEntry, defineExtension, GenerationTask, hook, LiveDoc, ToolResultEntry } from "@earendil-works/pi-durable";

export const DEFAULT_PI_AI_CAPABILITIES = Object.freeze({ loop: "pi-durable", ownsSession: false, caching: "explicit", measuresModelCalls: true, nativeTools: false });

export const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

const genericDescribe = (model) => `Model: ${model?.provider}/${model?.modelId}.`;

// A direct-API pi-ai provider (anthropicProvider(), a faux one in tests): pi-durable runs its loop and its tools.
export const piAiAdapter = ({ id = "pi-ai", provider, models = [], capabilities = DEFAULT_PI_AI_CAPABILITIES, billing, describe } = {}) => ({
	id,
	providerId: provider?.id,
	provider,
	models,
	capabilities,
	billing: billing ?? (() => ({ kind: "metered" })),
	describe: describe ?? ((model) => `Model: ${model?.provider}/${model?.modelId}, signed in through pi's ~/.pi/agent/auth.json.`),
	midTurn: () => false,
});

// The paired entries a harness's own tool call becomes in log.sqlite: a pi.assistant with the tool call (no usage: the
// model call that asked for it is counted on the answer) and its pi.tool-result. `t`: { id, name, args, output, isError,
// startedAt, endedAt, durationMs }; `message`: the answer they belong to (its api, provider and model are reused).
export const commitOwnTools = (runtime, context, message, own) =>
	runtime.commit(async (tx) => {
		for (const t of own) {
			const call = {
				role: "assistant",
				content: [{ type: "toolCall", id: t.id, name: t.name, arguments: t.args }],
				api: message.api,
				provider: message.provider,
				model: message.model,
				usage: ZERO(),
				stopReason: "toolUse",
				timestamp: t.startedAt,
			};
			const result = {
				role: "toolResult",
				toolCallId: t.id,
				toolName: t.name,
				content: [{ type: "text", text: t.output }],
				isError: t.isError,
				durationMs: t.durationMs,
				timestamp: t.endedAt,
			};
			await tx.appendEntry(AssistantEntry, runtime.conversationId, { model: [call] });
			await tx.appendEntry(ToolResultEntry, runtime.conversationId, { model: [result] });
		}
		return undefined;
	}, context);

// GenerationTask hooks over whatever adapters `adaptersFor(providerId)` returns:
// - beforeProviderRequest: an adapter that owns its session learns the thread (payload.thread), since pi-ai passes a
//   provider only the conversation's session UUID, and which run asks (payload.run: pi.live's run.first, the run's
//   first entry, fixed while its generation is handed from one tool round to the next), so a turn left live by a
//   stopped run is never continued by the next one; an adapter's own beforeProviderRequest replaces that.
// - afterResponse: the adapter's own tool calls of this thread that finished (acp.mjs spools each as it ends, so those of
//   a response cut by a restart are drained by the reopened run's answer) become durable entries.
export const harnessHooks = (adaptersFor) =>
	hook(GenerationTask, {
		beforeProviderRequest: async (req, runtime, context) => {
			const { model, payload } = req;
			for (const a of adaptersFor(model?.provider)) {
				if (a.beforeProviderRequest) return a.beforeProviderRequest(req, runtime);
				if (a.capabilities?.ownsSession && payload && typeof payload === "object") {
					const run = (await runtime.snapshot?.(LiveDoc, runtime.conversationId, context)?.catch(() => undefined))?.run?.first;
					return { payload: { ...payload, thread: runtime.conversationId, ...(run === undefined ? {} : { run }) } };
				}
			}
			return undefined;
		},
		afterResponse: async (message, runtime, context) => {
			const own = adaptersFor(message?.provider).flatMap((a) => a.drainOwnTools?.(runtime.conversationId) ?? []);
			if (own.length) await commitOwnTools(runtime, context, message, own);
		},
	});

export const createHarnessRegistry = () => {
	const byId = new Map();
	const byProvider = new Map();
	const fallbackCaps = { id: "pi-ai", ...DEFAULT_PI_AI_CAPABILITIES };
	const registry = {
		register(adapter) {
			if (!adapter?.id) throw new Error("a harness adapter needs an id");
			byId.set(adapter.id, adapter);
			const pid = adapter.providerId ?? adapter.provider?.id;
			if (pid) byProvider.set(pid, adapter);
			return adapter;
		},
		all: () => [...byId.values()],
		forId: (id) => byId.get(id),
		forProvider: (providerId) => byProvider.get(providerId),
		installModels(models) {
			for (const a of byId.values()) if (a.provider) models.setProvider(a.provider);
			return models;
		},
		// Historical providers in telemetry.sqlite (no adapter now) read as direct-API pi-ai calls.
		capabilitiesOf: (providerId) => {
			const a = byProvider.get(providerId);
			return a ? { id: a.id, ...DEFAULT_PI_AI_CAPABILITIES, ...a.capabilities } : fallbackCaps;
		},
		billingOf: (info = {}) => byProvider.get(info.provider)?.billing?.(info) ?? { kind: "metered" },
		describe: (model) => {
			const a = byProvider.get(model?.provider);
			return a?.describe ? a.describe(model) : genericDescribe(model);
		},
		midTurn: (cid) => [...byId.values()].some((a) => a.capabilities?.ownsSession && a.midTurn?.(cid)),
		// Stop pressed in a conversation (after its run was aborted): a harness turn waiting on one of Log's tools is not
		// told by pi (the run never calls the provider again), so each adapter ends and cancels it here.
		stop: (cid) => {
			for (const a of byId.values()) a.stop?.(cid);
		},
		// POST /api/mcp from a harness's MCP shim: { harness?, thread, turn?, method, params }.
		mcp: async (req = {}) => {
			const all = [...byId.values()];
			const named = req.harness ? (byId.get(req.harness) ?? byProvider.get(req.harness)) : undefined;
			const a = (named?.mcp && named) ?? all.find((x) => x.mcp && x.midTurn?.(req.thread)) ?? all.find((x) => x.mcp);
			if (!a) return { error: "no harness serves MCP" };
			return a.mcp(req);
		},
		extension: () =>
			defineExtension({
				name: "log-harnesses",
				hooks: [
					harnessHooks((providerId) => {
						const a = byProvider.get(providerId);
						return a ? [a] : [];
					}),
				],
			}),
		close() {
			for (const a of byId.values()) a.close?.();
		},
	};
	return registry;
};
