// The log: one durable Pi conversation in $REXCEL_HOME/log.sqlite, served to a web view at
// http://localhost:4747. It uses pi's own login and
// default model, and can read and drive cels with bash.
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, watch } from "node:fs";
import { createServer } from "node:http";
import { qCached } from "./usage/qcache.ts";
import { celCwd, LABELS, loadedLabel, logHome } from "./server/places.ts";
import { docsCheck, endRun, holding, markRun, notice, quarantinedId, quarantineDocs, quarantineNews, startRun, takeWriterLock, watchWriters } from "./server/heal.ts";
import { DatabaseSync } from "node:sqlite";
import { extname, join, normalize } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc, section } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { COMPACT_AT, CONTEXT_LIMIT, compaction, recordUsageDaily, readSnapshots, stream, usageReport } from "./usage/cost.ts";
import { compactionHook, compactionText, handoffTool, threadTodos } from "./harness/compaction.ts";
import { createFailoverController, resolveModelChoice } from "./harness/failover.ts";
import { createSignalBroker } from "./harness/signals.ts";
import { viewHook } from "./harness/view.ts";
import { mailer } from "./harness/mail.ts";
import { incidentTool } from "./memory/incident.ts";
import { standingForPrompt, standingSection, standingTool } from "./memory/standing.ts";
import { keysSection, keysTool, openKeys } from "./memory/keys.ts";
import { memoryDb, memoryTool, readTopic, stringOf } from "./memory/memtable.ts";
import { handleExplorer, hear } from "./explorer/http.ts";
import { createMeshStream } from "./server/mesh-stream.ts";
import { openRecall, withRecall } from "./memory/recall.ts";
import { dispatchFeedback } from "./server/dispatch.ts";
import { senderScope, submitOnce } from "./server/nonce.ts";
import { historyTool } from "./memory/history.ts";
import { cuttable, interrupt } from "./server/steer.ts";
import { loadOptionalModules } from "./server/optional.ts";
import { AP_GEMINI_KEY_ITEM, AP_KEY_ITEM, hasKey, PERSONAL_GEMINI_KEY_ITEM, PERSONAL_KEY_ITEM, startSweep } from "./workers/runner.ts";
import { handleJobs, handleWhy, openStore } from "./workers/jobs.ts";
import { handleFiles } from "./ref/files.ts";
import { freshPrompt, handleMemory, pinnedSection, pinSections } from "./memory/memory.ts";
import { makeRefTrace } from "./ref/provenance.ts";
import { filesFor, handleUpload, imagesFor } from "./artifacts/media.ts";
import { startSheet } from "./workers/sheet.ts";
import { landRoutine, quietNight } from "./server/night.ts";
import { watchRex } from "./server/rexhealth.ts";
import { openTelemetry } from "./usage/telemetry.ts";
import { handleOtel, handleUse } from "./usage/use-api.ts";
import { handleView } from "./server/view.ts";
import { costHistory } from "./usage/costhistory.ts";
import { claudeCodeCalls } from "./usage/claudecode.ts";
import { costGates, ORGAN_THREADS, WORKERS_THREAD } from "./usage/cost-items.ts";
import { MAIN, ORGANS } from "./server/organs.ts";
import { errorAfter, closedPerDay, expirePending, overdueOf, gateConfig, gateCount, openGates, ownerId, PENDING_MS, sharedList, sweepGates, todoLine, todoNamespace, Todos, todoTool, todoView, withError, withPending, withPriority } from "./todos/todos.ts";
import { startPush } from "./server/push.ts";
import { secrets } from "./server/secrets.ts";
import { createPluginRegistry } from "./server/plugins.ts";
import { scopedMcp } from "./server/scoped-mcp.ts";
import { LISTENER_TOOL, listenerOp, openListenerStore, dailySource, softwareSource, startListeners } from "./server/listeners.ts";
import { rawView } from "./artifacts/raw.ts";
import { contextView } from "./harness/context.ts";
import { CLI as TAILSCALE, startTailnet } from "./server/tailnet.ts";
import { startArtifacts } from "./artifacts/artifacts.ts";
import { ownersKeepTodos } from "./todos/owners.ts";
import { Artifact, THIRD, thirdInput } from "./artifacts/docs.ts";
import { artifactExtension } from "./artifacts/tool.ts";
import { roomScopes } from "./artifacts/rooms.ts";
import { configureOrigins, embedOrigin, ensureToken, frontDoor, readOriginsFile, rendersAsPage, tailnetOrigin, toEmbed, tokenFile, webOrigins } from "./server/origin.ts";
import { drivers, notReady, signedIn, warmAccounts } from "./harness/drivers.ts";
import { isThreadMuted } from "./server/activity.ts";
import { conf, importOld } from "./server/config.ts";
import { configRoutes } from "./server/config-api.ts";
import { agyAdapter, NEON_KEY_PRICES, neonPlan, PLANS, writePlugin } from "./harness/agy.ts";
import { quotaReport, recordQuota } from "./usage/quota.ts";
import { createOverview } from "./usage/overview.ts";
import { buildShadowRoutingSnapshot } from "./usage/shadow-routing.ts";
import { ownerCongestionSignal, readCongestion } from "./usage/congestion.ts";
import { createCodemodeInspector, createCodemodeMeterStore, createSqlPlanStore, createSys1ResultStore, createSys2ResultStore, sqlTool, tracepressTool } from "./server/codemode-calls.ts";
import { createHarnessRegistry } from "./harness/harness.ts";
import { makeDecisionClassifier } from "./harness/google-decisions.ts";
import { authPath, credentials, modelName, MODELS, piAdapters } from "./harness/models.ts";
import { bashCap, codemodeMaxOutputTokens, codemodeMeter, codemodeModelConcurrency, createLlmQuery, replaySafe, sys1Description } from "./harness/codemode.ts";
import { harnessText, latentText, memoryText, preambleText, rexcelText, OWNER_ROLE, TODOS_ROLE, WORKERS_ROLE } from "./harness/prompt.ts";
import { EVENT, excerpt, sender, USER, userInput } from "./server/inputs.ts";
import { COMPACTION, liveThinking, initialTurns, recent, text, toMessage } from "./server/messages.ts";
import { startFlow } from "./usage/daily-flow.ts";
import { body, buildId, json, readBuilt, send, TYPES } from "./server/http.ts";
import { serveHealth } from "./server/health.ts";
import { startEmbed } from "./server/embed.ts";

export const PORT = Number(process.env.REXCEL_PORT) || conf("system.port");
// The Rex session that holds the sheet (REXCEL_SESSION, else config system.rexSession).
const SHEET = process.env.REXCEL_SESSION || conf("system.rexSession");
export const SERVER_LABEL = loadedLabel("server") ?? LABELS.server.at(-1);
// One log server, ever: take PORT before anything starts and exit 3 if taken, so a second copy does nothing.
// The HTTP handler is attached below.
const server = createServer();
await new Promise((resolve) => {
	server.once("error", (e) => {
		if (e.code !== "EADDRINUSE") throw e;
		console.log(`log: port ${PORT} is taken (another log server is running); exiting`);
		process.exit(3);
	});
	server.listen(PORT, "127.0.0.1", resolve);
});
// Under launchd (rexcel daemon) log outlives Rex server restarts; under `rexcel serve` it runs in a Rex block and
// ends with it.
export const LAUNCHD = !!process.env.REXCEL_LAUNCHD;
export const dir = realpathSync(import.meta.dirname);
const { alertNote, backupScript, instanceDir, personalPlugins, shareLine, migrateSideFiles } = await loadOptionalModules(dir);
export const home = logHome();
export const dbPath = `${home}/log.sqlite`;
const memDb = memoryDb(home);
// One writer on log.sqlite, ever (heal.ts): pi-durable mints IDs from memory, so a second process on the same file
// collides with this one's IDs and fails its Session ("ID N already belongs to entry"). Any second process on a home
// already served refuses to start, by the kernel's lock, not the port.
{
	// On the file's real path: a log.sqlite reached through a symlink shares the lock of the file it names.
	const lock = takeWriterLock(existsSync(dbPath) ? realpathSync(dbPath) : dbPath, { port: PORT });
	if (!lock.ok) {
		const o = lock.owner;
		console.log(`log: ${dbPath} already has a writer${o ? ` (pid ${o.pid}${o.port ? `, port ${o.port}` : ""})` : ""}; exiting`);
		process.exit(3);
	}
}
// ~/.log's side files, imported once into log_state (scripts/one-record.ts, state.ts) before anything reads a store.
migrateSideFiles(home);
// Origins (origin.ts): the web view's own origins (origins.json, and the tailnet's
// https name once `tailscale status` answers), and the local token non-browser clients send (x-log-token) for a
// state-changing request; the file is outside ~/.log, which the contained shell can read.
configureOrigins({ file: readOriginsFile(home) });
const API_TOKEN = ensureToken(tokenFile());
// Tailscale may be stopped at boot (tailnet.ts starts it): asked again every minute until it answers with a name.
{
	let tries = 0;
	const learn = () =>
		execFile(TAILSCALE, ["status", "--json"], { timeout: 10_000, maxBuffer: 8e6 }, (e, out) => {
			const t = tailnetOrigin(out ?? e?.stdout ?? "");
			if (t) configureOrigins({ tailnet: t });
			else if (++tries < 60) return void setTimeout(learn, 60_000).unref();
			console.log(`log: web-view origins ${[...webOrigins()].join(" ")}; embed ${embedOrigin() ?? "(none for the tailnet: set EMBED_ORIGIN)"}`);
		});
	learn();
}
// The run ledger (heal.ts, log_state "heal"): each run's start, end and why it ended, for /api/health, the notice to
// The user after an unplanned restart, and the crash-loop brake: after 3 fast unplanned exits in a row, check that every
// live document replays before opening the Session, and set aside a broken pi.live tail (copied to repair/ first).
const startedAt = Date.now();
let settleMs; // how long this run holds before telling the user about the exits before it (startRun: past the last run's length)
{
	const run = startRun(home, startedAt, 15_000);
	settleMs = run.settleMs;
	if (run.brake) {
		const why = run.fastExits >= 3 ? `${run.fastExits} fast exits in a row` : `${run.sameCause.n} exits in a row on the same cause (${run.sameCause.cause})`;
		console.log(`log: ${why}; checking the live documents before opening the session`);
		let r;
		try {
			r = docsCheck(dbPath, { repair: true, repairDir: `${home}/repair` });
		} catch (e) {
			r = { error: String(e?.message ?? e) };
		}
		markRun(home, { brake: { fastExits: run.fastExits, sameCause: run.sameCause.n, cause: run.sameCause.cause, ...r } });
		console.log(`log: documents check: ${JSON.stringify(r)}`);
	}
}
process.on("exit", (code) => endRun(home, code === 0 ? "exit" : `exit ${code}`));
// Listeners (listeners.ts): thread-defined outside streams in log.sqlite; script-only tool + 60 s tick.
const listenerStore = openListenerStore(dbPath, { busyTimeout: 0 });
const keysDb = openKeys(dbPath);
const congestionContext = () => {
	const titles = new Map<number, string>([[root?.id ?? MAIN, "Main"]]);
	try {
		for (const r of artifacts.rooms()) if (typeof r?.id === "number" && r.title) titles.set(r.id, r.title);
		for (const a of artifacts.list()) if (typeof a?.id === "number" && a.title) titles.set(a.id, a.title);
	} catch {}
	const todoOwners = new Map<string, number | string>();
	try {
		for (const t of todos ?? []) {
			if (t?.id && t.owner != null && t.owner !== "") todoOwners.set(t.id, t.owner);
		}
	} catch {}
	return { titles, todoOwners, root: root?.id ?? MAIN };
};
const listenerSources = {
	software: softwareSource(),
	daily: dailySource({
		db: listenerStore.db,
		congestionFor: (thread) => {
			const c = congestionContext();
			return ownerCongestionSignal(thread, { home, dbPath, root: c.root, titles: c.titles, todoOwners: c.todoOwners }).signal;
		},
	}),
};
const listenerTool = defineTool({
	...LISTENER_TOOL,
	subject: (a: any) => ({ action: a?.action ?? "list", ...(a?.name ? { name: a.name } : {}), ...(a?.id != null ? { id: a.id } : {}) }),
	execute: async (args, api) => ({ output: [{ type: "text", text: await listenerOp({ store: listenerStore, sources: listenerSources }, api.conversationId, args) }] }),
});
let harnessRef;
let healing = false;
const tellPush = (line) => { try { push.notify(line, "log-heal"); } catch {} };
let held;
const heal = (reason, error) => {
	if (healing) return;
	healing = true;
	const cause = error?.cause ?? error;
	const said = `${reason}: ${cause?.name && cause.name !== "Error" ? `${cause.name}: ` : ""}${cause?.message ?? cause}`;
	// A braked run that fails on its loop's cause again would only come back to it: it stays up (health says failed),
	// tells the user once, and exits after HOLD_MS to try again, so a loop is a restart every 15 min, not every minute.
	const h = holding(home, said);
	if (h) {
		held = { ...h, at: Date.now() };
		const line = `Log is stuck: it failed the same way again after restarting (${said.slice(0, 160)}). It stopped restarting and tries again every ${Math.round(h.holdMs / 60_000) || 1} min; the main chat can't answer until then.`;
		console.log(`log: holding instead of exiting (${Math.round(h.holdMs / 1000)}s): ${said}`);
		if (h.first) tellPush(line);
		setTimeout(() => {
			endRun(home, "heal", said);
			process.exit(75);
		}, h.holdMs);
		return;
	}
	console.log(`log: ${said}; exiting so log starts again on a fresh session`);
	endRun(home, "heal", said);
	server.close();
	Promise.race([tel?.telemetry.flush().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]).finally(() => process.exit(75));
};
process.on("uncaughtException", (e) => {
	// A quarantined document's read that nothing caught (a stream, a timer): that read failed, log stays up.
	if (quarantinedId(e) !== undefined && !harnessRef?.failure) return console.log(`log: uncaught read of quarantined document ${quarantinedId(e)}; staying up: ${e?.message}`);
	if (e?.name === "SessionFailed" || harnessRef?.failure) return heal("session failed", e);
	console.error(e);
	endRun(home, "crash", e?.stack ?? e);
	process.exit(1);
});

// The todo list (todos.ts): the Todos doc, the todo tool, and each todo's detail for its modal.

const models = createModels({ credentials });
const decide = makeDecisionClassifier(models);
// Harnesses (harness.ts): direct pi-ai (models.ts piAdapters) and Neon via agy ACP (agy.ts).
export const harnesses = createHarnessRegistry();
const mail = mailer({ askOwners: conf("threads.askOwners", home), askMode: conf("threads.askMode", home), conversation: (cid) => harness.conversation(cid, ctx), kind: THIRD, home, ctx, classify: decide });
for (const a of piAdapters(home)) harnesses.register(a);
let neonRunning = async () => true;
harnesses.register(
	agyAdapter({
		home,
		mcpUrl: `http://127.0.0.1:${PORT}/api/mcp`,
		mcpTokenFile: tokenFile(),
		isRunning: (thread) => neonRunning(thread),
	}),
);
harnesses.installModels(models);
try {
	writePlugin({ home, url: `http://127.0.0.1:${PORT}/api/mcp`, tokenFile: tokenFile() });
} catch (e) {
	console.log(`log: agy plugin not written: ${e.message}`);
}
recordQuota(models); // Anthropic rate-limit headers onto each request span (quota.ts); before cuttable, so compaction calls count
const cut = cuttable(models); // lets a steer cut the answer streaming now (steer.ts)
const registry = createRegistry();
const images = await createNodePiImages(), llmQuery = createLlmQuery({ isTripped: (p) => failover?.isTripped(p) ?? false });
for (const e of [createCodingTools({ images }), createFitImagesExtension(images), replaySafe, bashCap, createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 256 << 20 }), maxOutputTokens: codemodeMaxOutputTokens(), maxConcurrentModelCalls: codemodeModelConcurrency(), globals: [llmQuery.global] }), sys1Description, llmQuery.extension()]) registry.install(e);
const scopes = (cid: number) => roomScopes(harness, ctx, cid), liveSections = async (cid: number) => { const p = await pinnedSection(await scopes(cid)); return { ...(p ? { pinned: `<pinned>\n${p}\n</pinned>`, "pinned-changes": null } : {}), standing: `<standing>\n${standingSection(home, cid)}\n</standing>`, keys: `<keys>\n${keysSection(keysDb, cid, { live: true })}\n</keys>` }; };
registry.install(defineExtension({
		name: "rexcel", namespaces: [todoNamespace],
		tools: [todoTool, handoffTool(), historyTool({ harness: () => harness }), standingTool({ harness: () => harness, home }), keysTool({ db: keysDb }), memoryTool({ db: memDb }), incidentTool({ harness: () => harness }), listenerTool, sqlTool({ defaultDb: dbPath, recordPlan: createSqlPlanStore(dbPath) }), tracepressTool()],
		// Every compaction, in every thread, is lossless and makes no model call: pi's verbatim tail plus a fixed text of
		// the thread's open todos and the user's own messages from the replaced range (compaction.ts); scripts search the
		// rest, verbatim in log.sqlite, with tools.history (history.ts).
		hooks: [
			compactionHook({
				text: async (c, api) => {
					const todos = await openTodos(api.conversationId).catch((e) => (console.log(`log: compaction of ${api.conversationId}: todos not read: ${e?.message ?? e}`), []));
					return compactionText({ todos, entries: c.entries ?? [] });
				},
				midTurn: (cid) => harnesses.midTurn(cid),
			}),
			// Each call reads a view of the record (harness/view.ts): append-only while warm, collapsed across cold gaps.
			viewHook({ leanSections: liveSections }),
			mail.hook, // tells wait in a mailbox until a natural wake or policy sweep (harness/mail.ts)
		],
		sections: [
			section("preamble", preambleText, { tag: false }),
			section("rexcel", rexcelText, { tag: false }),
			section("harness", ({ agent }) => harnessText({ agent, harnesses, dbPath, PORT, LAUNCHD, SERVER_LABEL })),
			section("memory", () => memoryText(dbPath)),
			// Latent: notes, drop-ins and a reply of exactly `·` fold out of the user's view (web/src/App.tsx foldLatent).
			section("latent", latentText, { tag: false }),
			// Pinned memory topics (global + room-scoped ancestors) in full as of the last compaction, then short diff (pinSections).
			section("pinned", async (input) => pinSections({ shown: input.shown, current: await pinnedSection(await scopes(input.conversationId)), fresh: freshPrompt(dbPath, input.conversationId) }).pinned),
			section("pinned-changes", async (input) => pinSections({ shown: input.shown, current: await pinnedSection(await scopes(input.conversationId)), fresh: freshPrompt(dbPath, input.conversationId) }).changes, { tag: false }),
			// Standing asks (standing.ts): frozen between compactions so mid-epoch writes don't bust Gemini's KV cache.
			section("standing", (input) => standingForPrompt({ home, cid: input.conversationId, shown: input.shown, fresh: freshPrompt(dbPath, input.conversationId) })),
			// The keys (keys.ts), in every thread; as of the newest compaction, so the cache holds between them.
			section("keys", (input) => keysSection(keysDb, input.conversationId)),
			// An artifact thread's share state, from the record (log_state "shares"), read each turn; empty for any other thread.
			section("share", (input) => { const l = shareLine(input.conversationId, home); return l ? `This artifact's share: ${l}. The record is the source; don't keep share versions in notes.` : ""; }, { tag: false }),
		],
	}),
);

const signals = createSignalBroker({ home, harness: () => harness, ctx });
for (const e of [artifactExtension, signals.extension(), codemodeMeter(createCodemodeMeterStore(dbPath), createSys1ResultStore(dbPath), createSys2ResultStore(dbPath))]) registry.install(e);
registry.install(harnesses.extension());

// One environment per thread; its shell's REXCEL_THREAD=<conversation id> makes `rexcel run` route job notes back here.
const envs = new Map();
const envFor = ({ conversationId } = {}) => {
	const key = String(conversationId ?? "");
	if (!envs.has(key))
		envs.set(key, new NodeExecutionEnv({
			cwd: process.cwd(),
			...(process.platform === "darwin" && { shellPath: `${dir}/harness/background-shell.sh` }),
			...(key && { shellEnv: { REXCEL_THREAD: key } }),
		}));
	return envs.get(key);
};
const storage = await openNodeSqliteStorage(dbPath);
// A document that won't replay is quarantined, not a failed Session (heal.ts).
quarantineDocs(storage, home);
// Cost (cost.ts): compaction starts at 400k tokens and keeps a 20k verbatim tail; the prompt cache lives 1h.
const settings = { compaction, stream };
// Telemetry (telemetry.ts): pi's spans and metrics, IDs and numbers only, in telemetry.sqlite, kept 90 days.
// var, not const: heal() (above) may run before this line and flushes it if it is there.
// What a span means (who looped, what was billed) is asked of the harness registry; log.sqlite fills in native tool
// calls for traces recorded before harnesses wrote log.harness.tool spans.
var tel = await openTelemetry(`${home}/telemetry.sqlite`, { capabilitiesOf: (p) => harnesses.capabilitiesOf(p), billingOf: (x) => harnesses.billingOf(x), logDbPath: dbPath });
export const harness = await Harness.open(storage, { models, registry, settings, env: envFor, telemetry: tel.telemetry }, ctx);
harnessRef = harness;
neonRunning = async (thread) => (await harness.snapshot(LiveDoc, Number(thread), ctx))?.run !== undefined;
// The Session's failure, the moment it happens (pi-durable: `failed` rejects then), and a 5 s look at it besides.
harness.failed.catch((e) => heal("session failed", e));
setInterval(() => harness.failure && heal("session failed", harness.failure.error), 5000).unref(), mail.start();
// Another process writing log.sqlite (one on code from before the writer lock): restart on a fresh Session and say so.
watchWriters(storage, dbPath, (stored, ours) => {
	const line = `Log found a second process writing its database (next id ${stored}, its own ${ours}) and restarted on a fresh session. Find and stop the other one.`;
	console.log(`log: ${line}`);
	tellPush(line);
	heal("second writer", new Error(`log.sqlite next_id ${stored} > ours ${ours}`));
}, 15_000);
const root = await harness.root(ctx, { agent: { model: MODELS.Opus } });
// A thread's open todos for its compaction text (compaction.ts threadTodos): those it owns on the user's one list, and its
// own plan's.
const openTodos = async (cid) =>
	threadTodos({
		cid,
		rootId: root.id,
		main: (await harness.snapshot(Todos, root.id, ctx))?.items ?? [],
		own: Number(cid) === Number(root.id) ? [] : ((await harness.snapshot(Todos, cid, ctx).catch(() => undefined))?.items ?? []),
	});
let model = (await root.agent(ctx)).model;
importOld(home, modelName(model));

const applyModelRef = async (ref: any) => {
	await root.configure({ model: ref }, ctx);
	model = (await root.agent(ctx)).model;
	await artifacts.setModel(ref);
	broadcast({ type: "config" }); // the contact card shows what threads run on
};
const setModel = async (name: string) => { const r = resolveModelChoice(name, { authPath, home }); if (!r.ok) return r; await applyModelRef(r.ref); failover.resetProvider(r.ref.provider); return r; };
const failover = createFailoverController({
	home, authPath, currentModel: () => model, switchAll: applyModelRef,
	switchThread: async (tid, ref) => { const c = await harness.conversation(tid, ctx).catch(() => undefined); if (!c) return false; await c.configure({ model: ref }, ctx); if (Number(tid) === Number(root.id)) model = (await root.agent(ctx)).model; return true; },
	continueThread: async (tid) => { const c = await harness.conversation(tid, ctx).catch(() => undefined); if (c) await c.submit({ type: "continue" }, ctx); },
	notify: async (text) => { tellPush(text); await root.submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx).catch(() => {}); },
});
registry.install(failover.extension());

// ---- Inputs ----

// The message a reply points at, by its id in the view: who said it, and what. list: the conversation it is in (an
// artifact's thread passes its own).
const replyTarget = (id, list = messages) => {
	const m = list.find((m) => m.id === id);
	return m && { id, author: m.role === "user" ? "me" : m.role === "event" ? "event" : "log", excerpt: excerpt(m.text) || (m.images?.length ? (m.images.every((s) => /\.(jpe?g|png|gif|webp)$/i.test(s)) ? "[image]" : "[file]") : "") };
};

// ---- What the web view sees ----

// One tool call in full, fetched when someone opens it in the view: its arguments and, once it has run, its result.
// Images come back as data URLs.
// The server keeps only where each call is (toolEntries), and reads the two entries when asked.
const entryById = async (id, conv = root) => (await conv.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, ctx)).items[0];
// A step of log's, or of an open artifact thread's (artifacts.toolWhere: its conversation and entries).
const toolCall = async (id) => {
	const where = toolEntries.get(id) ?? artifacts.toolWhere(id);
	if (!where) return undefined;
	const conv = where.conv ?? root;
	const call = (await entryById(where.call, conv))?.model?.[0]?.content?.find((c) => c.type === "toolCall" && c.id === id);
	const resultEntry = where.result === undefined ? undefined : await entryById(where.result, conv);
	const result = resultEntry?.model?.[0];
	if (!call) return undefined;
	return {
		id,
		name: call.name,
		arguments: call.arguments ?? {},
		result: result && {
			isError: !!result.isError,
			durationMs: result.durationMs,
			content: (result.content ?? []).map((c) =>
				c.type === "image" ? { type: "image", src: `data:${c.mimeType};base64,${c.data}` } : { type: "text", text: c.text ?? "" },
			),
		},
		...(call.name === "codemode" && inspectCodemode(id, result, resultEntry?.byTaskId, where.call)),
	};
};
const inspectCodemode = createCodemodeInspector(dbPath);

const clients = new Set();
const broadcast = (event) => {
	const data = `data: ${JSON.stringify(event)}\n\n`;
	for (const res of clients) res.write(data);
};

// The whole history (pi's fork-aware entries, compactions in place), oldest first, read once at startup and then
// followed through the conversation watch. pi 1.5's watch holds only a window of the newest 50-100 entries, so the
// server keeps the messages itself, keyed by entry id, and only where each tool call is (toolEntries).
let messages = [];
let lastEntry = 0; // the newest entry folded in
const toolEntries = new Map(); // tool call id -> { call, result } entry ids
let lastUsage; // the newest answer's usage, unless a compaction came after it (the startup check below)
let queue = [];
let live = { busy: false, text: "", thinking: "" };
let restarting = false; // /api/restart is exiting
// Web Push to the Home Screen app, for each new gate (push.ts).
const push = startPush({ home });
const addEntry = (entry) => {
	if (entry.id <= lastEntry) return undefined;
	lastEntry = entry.id;
	const message = entry.model?.[0];
	if (entry.kind === COMPACTION) lastUsage = undefined;
	if (message?.role === "assistant") {
		if (message.usage) lastUsage = message.usage;
		for (const c of message.content ?? []) if (c.type === "toolCall") toolEntries.set(c.id, { call: entry.id });
	} else if (message?.role === "toolResult") {
		const where = toolEntries.get(message.toolCallId);
		if (where) where.result = entry.id;
	}
	const m = toMessage(entry);
	if (m) messages.push(m);
	return m;
};
// Entries after `after` (to `until`, when given), oldest first.
const entriesAfter = async (after, until) => {
	const out = [];
	let cursor;
	do {
		const page = await root.entries({ minEntryId: after + 1, ...(until !== undefined && { maxEntryId: until }), order: "ascending" }, 500, cursor, ctx);
		out.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return out;
};
// The watch first, so nothing committed during the history read is missed; addEntry skips what it already has.
const view = await root.watch(ctx);
for (const entry of await entriesAfter(0)) addEntry(entry);
let viewValue = view.value;
// Inputs sent while log is busy wait in pi.inbox until placed: follow-ups when the run answers, steers after
// the current tool round (a Steer click also ends the current step at once, see steer()).
const inbox = (value) => (value.docs["pi.inbox"]?.items ?? []).filter((item) => item.mode !== "write");
// What waits in a conversation's inbox, as the view shows it (QueuedBubble); an artifact's thread uses it too.
const queueOf = (value) =>
	inbox(value).map((item) => {
		const data = item.entry?.kind === USER || item.entry?.kind === EVENT || item.entry?.kind === THIRD ? item.entry.data : undefined;
		return {
			id: item.id,
			mode: item.mode,
			text: data ? data.text : text(item),
			...(data?.replyTo && { replyTo: data.replyTo }),
			...(data?.images && { images: data.images }),
			...(item.entry?.kind === EVENT && { event: true }),
			...(item.entry?.kind === THIRD && { by: data.by }),
		};
	});
const update = async (value) => {
	viewValue = value;
	// A window that starts past what we have (many entries at once) leaves a gap: read it from the history.
	const gap = value.before !== undefined && value.before > lastEntry ? await entriesAfter(lastEntry, value.before) : [];
	for (const entry of [...gap, ...value.entries]) {
		const m = addEntry(entry);
		if (m) broadcast({ type: "message", message: m });
		if (m && viewReady) onAnswer(entry);
		lastActivity = Date.now();
	}
	const nextQueue = queueOf(value);
	if (JSON.stringify(nextQueue) !== JSON.stringify(queue)) broadcast({ type: "queue", queue: nextQueue });
	queue = nextQueue;
};
let viewReady = false; // past the history read: entries from here on are new
let lastActivity = Date.now(); // the last new entry in the main chat (the held-message watch)
await update(view.value);
viewReady = true;
view.start(async (call) => {
	if (call.kind === "value") await update(call.value);
});

// An empty answer (stopReason "stop", no content, a few output tokens: the user would otherwise wait for nothing) is
// retried once; a second one, or a retry that fails, says so plainly in the chat.
// Aborted answers are not empty answers (Stop, a steer, a restart), and an error has its own Retry.
let emptyRetry; // the empty answer's entry id while its retry runs
let retryPlaced = false; // the retry's input is in the chat: the next answer is the retry's
const RETRY_NOTE = "[event · retry] Your last answer came back empty";
function onAnswer(entry) {
	if (entry.kind === EVENT && emptyRetry !== undefined && entry.data?.text?.startsWith(RETRY_NOTE)) return void (retryPlaced = true);
	const m = entry.model?.[0];
	if (m?.role !== "assistant" || m.stopReason === "aborted") return;
	const said = (m.content ?? []).some((c) => (c.type === "text" && c.text?.trim()) || c.type === "toolCall");
	if (said) {
		emptyRetry = undefined;
		retryPlaced = false;
		return;
	}
	const how = `${m.stopReason}${m.errorMessage ? `: ${String(m.errorMessage).slice(0, 120)}` : ""}, ${m.usage?.output ?? "?"} output tokens${m.responseId ? `, ${m.responseId}` : ""}`;
	if (m.stopReason === "error" && !retryPlaced) return; // a plain error: its own Retry button
	if (emptyRetry !== undefined && !retryPlaced) return; // another turn answered before the retry: it covers this too
	if (emptyRetry === undefined) {
		emptyRetry = entry.id;
		retryPlaced = false;
		console.log(`log: empty answer ${entry.id} (${how}); retrying once`);
		// An input, not a "continue": after a finished turn pi has nothing to continue (it sends no request).
		const note = `${RETRY_NOTE} (${how}). Answer the user's last message again.`;
		setTimeout(() => Promise.resolve(root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at: Date.now() } }, whenBusy: "followUp" }, ctx)).catch((e) => console.log("log: empty-answer retry failed", e?.message ?? e)), 300);
		return;
	}
	emptyRetry = undefined;
	retryPlaced = false;
	const line = `Log's answer came back empty twice (last: ${how}). Nothing was said; send your message again or tap Retry.`;
	console.log(`log: ${line}`);
	tellUser(line, "failed");
}

// Turn a queued follow-up into a steer: withdraw it, submit it again as a steer, and interrupt the run's current step
// (a running tool call, or the answer streaming) so the steer is placed now rather than after the tool round.
const steer = async (id) => {
	const item = inbox(viewValue).find((i) => i.id === id);
	if (item?.mode !== "followUp") return;
	if ((await harness.abortSubmission(id, ctx, root.id)) !== "aborted") return; // placed meanwhile
	// Keeps the original send time; an item queued before inputs were stamped is stamped now.
	const input = item.entry ? { type: "input", content: item.content, entry: item.entry } : userInput(text(item));
	await root.submit({ ...input, whenBusy: "steer" }, ctx);
	await interrupt(harness, liveValue, cut, ctx);
};

// Stop aborts only the current run, not the conversation: root.abort() would also withdraw the queued inputs, and
// they stay queued. What had streamed is kept as an aborted answer.
let runTask;
let liveValue;
const stop = async () => {
	if (runTask !== undefined) await harness.abortTask(runTask, ctx);
	harnesses.stop(root.id);
};

const meshStream = createMeshStream({ home, rootId: root.id });

const liveWatch = await harness.watchDoc(LiveDoc, root.id, ctx);
liveValue = liveWatch?.value; // the revision at acquisition: a compaction left from before a restart is in it
liveWatch.start(async (call) => {
	if (call.kind !== "value") return;
	const { value } = call;
	liveValue = value;
	runTask = value?.run?.taskId;
	const block = value?.generation?.message?.content?.find((c) => c.type === "text");
	const next = { busy: value?.run !== undefined, text: block?.text ?? "", thinking: liveThinking(value) };
	if (next.busy !== live.busy || next.text !== live.text || next.thinking !== live.thinking) {
		broadcast({ type: "live", ...next });
		meshStream.pushThinking(root.id, next.thinking, next.busy);
	}
	live = next;
});

// watchDoc needs the document to exist, so create it (empty) on first run.
await root.commit(async (tx) => void (await tx.doc(Todos, root.id)), ctx);
const todoSnap = await harness.snapshot(Todos, root.id, ctx);
// Todos are served as the Todos document holds them.
const served = (items) => items;
let todos = served(todoSnap?.items ?? []);
const keepTodos = ownersKeepTodos({ root, ctx, todos: () => todos });
keepTodos(todos);
push.todos(todos);
const todoWatch = await harness.watchDoc(Todos, root.id, ctx);
todoWatch.start(async (call) => {
	if (call.kind !== "value") return;
	const next = served(call.value?.items ?? []);
	if (JSON.stringify(next) !== JSON.stringify(todos)) broadcast({ type: "todos", todos: next });
	push.todos(next);
	todos = next;
	keepTodos(next);
});
harness.resume();

let refTrace; // GET /api/mentions and GET /api/ref/provenance, made on first use

// Artifacts' list, threads, frames and bundle (artifacts.ts); a thread's input is stamped like log's, its reply
// resolved within the thread's own messages, and its queue shaped like log's.
export const artifacts = await startArtifacts({
	harness, root, ctx, dir, home, toMessage, queueOf, leanSections: liveSections,
	onStop: (id) => harnesses.stop(id),
	onLive: (id, next) => meshStream.pushThinking(id, next.thinking, next.busy),
	input: async (req, { text: raw, images: srcs, replyTo, via }, thread = [], id) => {
		const t = typeof raw === "string" ? raw.trim() : "";
		const images = await imagesFor(srcs, media);
		const docs = await filesFor(srcs, media);
		return recalled(t || images.length || docs.length ? userInput(t, await sender(req), Date.now(), replyTarget(replyTo, thread), images, docs, via === "card" ? "card" : undefined) : undefined, id);
	},
});

// ---- Cost ----

// A manual compaction (compaction.ts builds its text, as for every other). One at a time, whoever asks (the startup
// check, POST /api/compact): an ask while one is starting, running or placed (also one left from before a restart) gets
// that one, { taskId, done, already }.
let compacting;
const manualCompactions = () => (liveValue?.compactions ?? []).filter((c) => c.trigger === "manual");
const compact = () => {
	if (compacting) return { ...compacting, already: true };
	const mine = {};
	mine.taskId = (async () => {
		const placed = manualCompactions()[0];
		if (placed) return ((mine.already = true), placed.taskId);
		return root.compact(undefined, ctx);
	})();
	mine.done = mine.taskId.then((id) => harness.waitForTask(id, ctx)).finally(() => compacting === mine && (compacting = undefined));
	mine.done.catch(() => {});
	compacting = mine;
	return mine;
};
// Over the band at startup (the last request's context, as the provider counted it, unless a compaction came since),
// compact now rather than send the next request at full size.
{
	const last = lastUsage;
	// totalTokens first, as pi-durable measures it: a Neon answer's is its last model call's context (agy.ts).
	const size = last ? last.totalTokens || last.input + last.cacheRead + last.cacheWrite + last.output : 0;
	if (size > COMPACT_AT) compact().done.catch((e) => console.log("log: startup compaction failed", e));
}

// Lifetime usage per model, snapshotted to log_state "usage" at startup and once a day; GET /api/usage adds per-day
// deltas. Kept beside telemetry: the snapshots hold lifetime totals from before telemetry began, which spans can't rebuild.
const lifetime = async () => (await harness.usage(ctx)).models;
recordUsageDaily(home, lifetime);
// Daily snapshots of log.sqlite (memory included) and this repo, kept locally and in R2 (backup.ts). It runs in a child so
// the server never blocks: at startup, then hourly (a day already snapshotted and uploaded is skipped).
const runBackup = () => !process.env.LOG_CANARY && backupScript && existsSync(backupScript) &&
	execFile(process.execPath, [backupScript], { timeout: 1_800_000, env: { ...process.env, LOG_CORE_DIR: dir, LOG_HOME: home, LOG_INSTANCE: instanceDir } }, (e, out, err) => {
		if (out.trim()) console.log(out.trim());
		if (e) console.log("log: backup failed", err.trim() || e.message);
		const note = alertNote(e, err);
		if (note) root.submit({ ...thirdInput(note, "log backup"), whenBusy: "followUp" }, ctx).catch((x) => console.log("log: backup alert failed", x));
	});
runBackup();
setInterval(runBackup, 3_600_000).unref();
// Recall (recall.ts): memory and the user's past words near a new message of their ride along with it, in the threads listed in
// <home>/recall.json.
const recaller = openRecall({ dbPath, home, classify: decide, scopesOf: scopes });
const recalled = async (draft, thread) => (draft ? { ...draft, content: withRecall(draft.content, await recaller.recall(draft.entry.data.text, thread)) } : draft);

startFlow({ dir, home, harness, ctx });

// ---- Jobs ----

// The Rex server, watched (rexhealth.ts).
const rex = watchRex({ onChange: () => broadcast({ type: "sheet" }) });

const jobStore = openStore(home);
// A job (workers/runner.ts) writes its own record. How it ended is one note to the thread that ran it (its from); the
// Workers thread hears the rest, or the main chat if either is gone. The view shows it as a grey system line.
const tellJob = async (job) => {
	const line = `[job · ${new Date(job.end).toTimeString().slice(0, 5)} · ${job.name}${job.todo ? ` · todo ${job.todo}` : ""}] ${job.outcome}: ${job.result}`;
	signals.deliverJob(job.id, { cel: job.name, outcome: job.outcome, result: line, at: Date.now() }).catch(() => {});
	if (!job.from && quietNight(job)) return;
	const find = (id) => harness.conversation(Number(id), ctx).catch(() => undefined);
	const own = job.from && (Number(job.from) === root.id ? root : await find(job.from));
	const workers = !own && (await find(WORKERS_THREAD));
	const text = `${line}\n(A job, not the user. Record: jobs/${job.id}.json)`;
	await (own || workers || root).submit({ type: "input", content: workers ? `${text}\n${WORKERS_ROLE}` : text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx);
};
// A todo whose jobs keep failing is marked #ERR, and a success clears it (errorAfter, todos.ts).
const markTodo = async (job) => {
	const error = errorAfter(todos, job.todo && job.outcome === "FAILED" ? jobStore.all() : [], job);
	if (error !== undefined) await root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		doc.items = withError(doc.items ?? [], job.todo, error ?? undefined);
	}, ctx);
};
startSweep(async (job) => {
	await tellJob(job);
	if (job.outcome === "DONE") landRoutine(job, home);
	await markTodo(job);
}, home);

// Gate time-out (todos.ts sweepGates): every 10 minutes a gate older than parkDays (7) is parked
// silently (listed apart, out of the cap and the menu bar's count). The Sunday weekly review is the one asker.
const sweep = () =>
	root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		const r = sweepGates(doc.items ?? [], Date.now(), gateConfig(home));
		if (r.changed) doc.items = r.items;
	}, ctx);
// The user's taps the Todos thread left PENDING_MS without acting on turn into "not handled" (expirePending, todos.ts).
const expire = () =>
	todos.some((t) => t.pending) &&
	root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		const r = expirePending(doc.items ?? []);
		if (r.changed) doc.items = r.items;
	}, ctx);
setInterval(() => Promise.resolve(expire()).catch((e) => console.log("log: pending expiry failed", e)), Math.min(60_000, Math.max(1000, PENDING_MS / 3))).unref();
setTimeout(() => sweep().catch((e) => console.log("log: gate sweep failed", e)), 60_000).unref();
setInterval(() => sweep().catch((e) => console.log("log: gate sweep failed", e)), 600_000).unref();

// Tailnet guard (tailnet.ts): every 5 min, if Tailscale is Stopped run `up` once and drop one [event] note into the main chat.
startTailnet({
	every: 300_000,
	tell: (note) => root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at: Date.now() } }, whenBusy: "followUp" }, ctx),
});
// The sheet viewer and remote control (sheet.ts): layout, live cel streams, typing into a cel.
const sheetView = startSheet({ home, session: SHEET, jobs: () => jobStore.all(), todos: () => todos, threadTitle: (id) => (id === root.id ? "main" : artifacts.title(id)) });
const usageOverview = createOverview({ home, getTree: () => workspaceTree(), getQuota: (since?: number) => quotaReport({ home, prices: NEON_KEY_PRICES, since, claudeCode: since ? claudeCodeCalls({ since }) : undefined }) });
let congestionCache: { key: string; at: number; value: ReturnType<typeof readCongestion> } | null = null;
const usageCongestion = (owner: string | null, fresh: boolean) => {
	const key = owner ?? "*";
	if (!fresh && congestionCache && congestionCache.key === key && Date.now() - congestionCache.at < 5_000) return congestionCache.value;
	const c = congestionContext();
	const value = readCongestion({
		home,
		dbPath,
		root: c.root,
		titles: c.titles,
		todoOwners: c.todoOwners,
		...(owner !== null && { owner }),
	});
	congestionCache = { key, at: Date.now(), value };
	return value;
};
// Lifetime cost per day and moments, for the Cost explorer (costhistory.ts): GET /api/cost/daily.
// tell: cost-items.ts's $100 alert, a third-person note into a thread (the Todos thread), as `artifact tell` sends it.
const costView = costHistory({
	home,
	...(process.env.REXCEL_CLAUDE_PROJECTS && { claude: process.env.REXCEL_CLAUDE_PROJECTS }),
	tell: async (id, text) => {
		const conv = await harness.conversation(Number(id), ctx);
		if (!conv) throw new Error(`no thread ${id}`);
		return conv.submit({ ...thirdInput(text, "Usage (cost alert)"), whenBusy: "followUp" }, ctx);
	},
});
// Each todo's modal (todos.ts): GET /api/todos/<id>.
// "Give log a secret…" (secrets.ts): the value goes to the Keychain only; the main chat is told the name.
const secretsView = secrets(home, {
	onStored: async (name) => {
		const note = `[event · secret stored] ${name} (value in Keychain, not here)`;
		const at = Date.now();
		await root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at } }, whenBusy: "followUp" }, ctx).catch((e) => console.log("log: secret note failed", e.message));
	},
});
const workspaceTree = () => ({ root: root.id, rooms: artifacts.rooms(), artifacts: artifacts.list() });
const configApi = configRoutes({
	home, json, body, sender, watchers: listenerStore, tree: workspaceTree, threadTitle: (id) => (id === root.id ? "main" : artifacts.title(id)), currentModel: () => modelName(model),
	picks: async () => (await warmAccounts(authPath), drivers({ home, models: MODELS, model: modelName(model), neonPlan: neonPlan(home), plans: PLANS, authPath, workerReady: { ap: hasKey(AP_KEY_ITEM), personal: hasKey(PERSONAL_KEY_ITEM) }, geminiReady: { ap: hasKey(AP_GEMINI_KEY_ITEM), personal: hasKey(PERSONAL_GEMINI_KEY_ITEM) } })),
	refuse: (set) => {
		const m = set["threads.model"] === undefined ? undefined : resolveModelChoice(String(set["threads.model"]), { authPath, home });
		return m && !m.ok ? m.error : notReady(set, authPath, (a) => hasKey(a === "personal" ? PERSONAL_KEY_ITEM : AP_KEY_ITEM), (a) => hasKey(a === "personal" ? PERSONAL_GEMINI_KEY_ITEM : AP_GEMINI_KEY_ITEM), home);
	},
	effects: async (paths) => { const r = paths.includes("threads.model") ? await setModel(conf("threads.model", home)) : { ok: true as const }; if (!r.ok) throw new Error(r.error); broadcast({ type: "config" }); },
});
await configApi.reconcileStartup().then((r) => !r.ok && console.log(`log: startup config reconciliation skipped (${r.stage}): ${r.error}`));
const todoDetail = todoView({ todos: () => todos, messages: () => messages, threadMessages: (id) => artifacts.threadMessages(id ?? TODOS_THREAD), dbPath, jobs: () => jobStore.all() });
// The job records over time, for the Usage modal's Workers view: GET /api/jobs.
const jobsView = handleJobs(jobStore);
// The job behind a commit (its Job trailer): GET /api/why/<repo>/<commit>, what `rexcel why` prints, as JSON.
const whyView = handleWhy(home);
// The Todos memo thread (in the Log room) keeps the user's one list and gets the daily todo notes.
const TODOS_THREAD = ORGANS.todos ?? MAIN;
sharedList.root = root.id;
for (const id of ORGAN_THREADS) sharedList.threads.add(id); // the organ threads and the Log room write the same shared list
sharedList.ids = () => new Set(todos.map((t) => t.id));
// The user's word on todo `id` (draft: its input), to the Todos thread with the todo as it stands. mark: it shows on the todo
// at once (pending, todos.ts), so every open view sees the tap landed; the Todos thread's next todo write clears it
//. A card's words don't mark it: a live block can't take a gate off his list. note: what the
// server adds (an approval it wrote). false when there is no Todos thread (the word goes to the main chat).
const todoWord = async (id, said, draft, { mark = true, note, idempotency }: any = {}) => {
	signals.deliverGate(id, { choice: said, by: "max" }).catch(() => {});
	if (mark && todos.some((t) => t.id === id))
		await root
			.commit(async (tx) => {
				const doc = await tx.doc(Todos, root.id);
				if ((doc.items ?? []).some((t) => t.id === id)) doc.items = withPending(doc.items, id, said, Date.now(), todos.find((t) => t.id === id)?.request ? ["Not now"] : []);
			}, ctx)
			.catch((e) => console.log("log: pending write failed", e));
	const t = todos.find((x) => x.id === id);
	// A todo owned by a thread goes straight to that thread
	// thread); one owned by main, or by a thread that's gone, goes to the Todos thread as before.
	const owner = typeof t?.owner === "number" && t.owner !== TODOS_THREAD && t.owner !== root.id ? await harness.conversation(t.owner, ctx).catch(() => undefined) : undefined;
	const conv = owner ?? (await harness.conversation(TODOS_THREAD, ctx).catch(() => undefined));
	if (!conv) return false;
	const about = `${note ? `\n\n${note}` : ""}${t ? `\n\n(The todo as it stands: ${JSON.stringify(t)})\n${owner ? OWNER_ROLE : TODOS_ROLE}` : `\n${owner ? OWNER_ROLE : TODOS_ROLE}`}`;
	const content = typeof draft.content === "string" ? draft.content + about : [...draft.content, { type: "text", text: about }];
	const next = { ...draft, content, whenBusy: "followUp" };
	if (idempotency && (await submitOnce(conv, next, { ...idempotency, ctx })).status === "conflict") return "conflict";
	if (!idempotency) await conv.submit(next, ctx);
	return true;
};
const plugins = createPluginRegistry()
	.registerAll(process.env.LOG_MCP_PORT ? [scopedMcp(workspaceTree)] : [])
	.registerAll(personalPlugins)
	.start({ home, dir, port: PORT, harness, thirdInput, ctx, token: API_TOKEN, submitUser: (text, from) => root.submit(userInput(text, from), ctx), note: (text) => root.submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx) });
for (const ext of plugins.extensions()) registry.install(ext);

// Listeners' one tick (listeners.ts): every 60 s, each due listener polls its source and notes its matches to its own
// thread.
startListeners({
	store: listenerStore,
	sources: listenerSources,
	shouldSkip: (l) => isThreadMuted(l.thread, workspaceTree(), home).muted,
	deliver: async (thread, text) => {
		const conv = await harness.conversation(thread, ctx).catch(() => undefined);
		if (!conv) throw new Error(`thread ${thread} is gone`);
		return conv.submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx);
	},
});

// The cost gate (cost-items.ts costGates): once a minute, a todo whose cost (GET /api/cost/items)
// first reaches $100, or reaches its cap, gets one "Still worth it?" gate, written like a todo write (the list's
// revision bumped and the item marked changed, so a writer from an older copy is refused rather than dropping it) and
// pushed like any gate (push.todos). The Todos thread is told once, so it knows how to handle the answer.
const costGate = async () => {
	const costs = (await costView.refresh()).todos ?? {};
	const explain = (id) => costView.items.explain(id, "todo");
	if (!costGates(todos, costs, Date.now()).opened.length) return;
	let opened = [];
	await root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		const r = costGates(doc.items ?? [], costs, Date.now(), explain);
		if (!r.opened.length) return;
		const rev = (doc.rev ?? 0) + 1;
		doc.items = r.items;
		doc.rev = rev;
		doc.revs = { ...(doc.revs ?? {}), ...Object.fromEntries(r.opened.map((o) => [o.id, rev])) };
		opened = r.opened;
	}, ctx);
	for (const o of opened) {
		const note =
			`cost gate opened on todo ${o.id} "${o.text}": $${o.usd.toFixed(2)}${o.cap ? `, past its cap of $${o.cap}` : ", past $100"}. ` +
			`The user answers [todo ${o.id}] Keep going / Cap at $N / Stop. Keep going: remove the gate. Cap at $N: remove it and send cap: N. ` +
			`Stop: stop its work and close it with an outcome saying so.\n${TODOS_ROLE}`;
		console.log(`log: ${note.split("\n")[0]}`);
		const conv = await harness.conversation(TODOS_THREAD, ctx).catch(() => undefined);
		const at = Date.now();
		await (conv ?? root).submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at } }, whenBusy: "followUp" }, ctx);
	}
};
{
	const tick = () => costGate().catch((e) => console.log("log: cost gate failed", e));
	setTimeout(tick, 90_000).unref();
	setInterval(tick, 60_000).unref();
}

// ---- Server ----

let closedCache = {};

// REXCEL_DIST: another build to serve in place of web/dist.
export const dist = process.env.REXCEL_DIST ?? join(dir, "web", "dist");
// Files log shows in the chat, as ![](/media/name.jpg) or [notes](/media/notes.md): kept outside dist, which every
// build wipes. files.ts serves them, and lets the view open any file under ~/.rexcel, ~/Ref.
export const media = join(home, "media");
mkdirSync(media, { recursive: true });

// Rebuilt UI: notify open views once per real hash change (never mid-build or on pdfjs copies).
let build = buildId(dist), reloadTimer;
watch(dist, { recursive: true }, () => {
	clearTimeout(reloadTimer);
	reloadTimer = setTimeout(() => {
		const next = buildId(dist);
		if (!next || !existsSync(join(dist, "assets", next))) return;
		files = new Map();
		if (next !== build) broadcast({ type: "reload", build: (build = next) });
	}, 1200);
});

// Cache only requested assets and encodings. Never compress the entire build at startup.
let files = new Map();

const serve = async (req, res) => {
	const url = new URL(req.url, "http://localhost");
	// origin.ts frontDoor, before any route: what others wrote is served on the embed origin only (a 302 there); a
	// state-changing request comes from the web view itself (sameOrigin) or carries the local token, or is refused
	// (another site, a page on the embed origin, a sandboxed frame's "null", a script without the token).
	// A plugin route that checks its own caller (voice.ts: the user's tailnet login) comes before the page-origin check.
	if (plugins.ownsAuth(url.pathname) && (await plugins.handle(req, res, url, { json, body, send }))) return;
	if (frontDoor(req, res, url, API_TOKEN)) return;
	if (url.pathname === "/api/health") return serveHealth(res, { dir, home, build, startedAt, failure: harness.failure, plugins });
	// A failed Session (log is about to restart, or holds): a send is answered now, not left hanging until the process
	// ends. The client's one retry (lib/send.ts) takes a 503 as the gateway errors.
	if (harness.failure && req.method === "POST" && /^\/api\/(send|dispatch|retry|steer|stop)$/.test(url.pathname)) {
		res.writeHead(503, { "content-type": "application/json", "retry-after": "5" });
		return res.end('{"error":"log is restarting after a storage error"}');
	}
	if (url.pathname === "/api/events") {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		// Not compressed: each event must reach the view the moment it's written.
		res.write(`data: ${JSON.stringify({ type: "reset", ...recent(messages), ...live, todos, queue, build })}\n\n`);
		clients.add(res);
		const leaveArtifacts = artifacts.attach(res, url); // artifact events ride this stream too (artifacts.ts)
		req.on("close", () => (clients.delete(res), leaveArtifacts()));
		return;
	}
	if (meshStream.handle(req, res, url, { json })) return;
	// The raw durable view of the main chat: every entry as stored (raw.ts). Read-only.
	if (url.pathname === "/api/raw") {
		const out = await rawView(root, ctx, url.searchParams).catch(() => undefined);
		return out ? json(req, res, out) : res.writeHead(404).end();
	}
	// What fills the main chat's context, live (context.ts). Read-only.
	if (url.pathname === "/api/context") {
		const out = await contextView(root, ctx, { compactAt: COMPACT_AT, limit: CONTEXT_LIMIT, leanSections: liveSections }).catch((e) => (console.log(`log: context: ${e?.message ?? e}`), undefined));
		return out ? json(req, res, out) : res.writeHead(404).end();
	}
	if (url.pathname === "/api/messages") {
		// For Show earlier: the threads.initialTurns turns before message `before`, or all of them with turns=all.
		const before = Number(url.searchParams.get("before"));
		const end = messages.findIndex((m) => m.id >= before);
		const older = messages.slice(0, end < 0 ? messages.length : end);
		return json(req, res, recent(older, url.searchParams.get("turns") === "all" ? Infinity : initialTurns()));
	}
	if (url.pathname === "/api/send" && req.method === "POST") {
		// With dryRun it answers the input it would submit (images as their size), and submits nothing.
		// via "card": from a live block, after the user's click in it (App.tsx LiveBlock); marked for the model and kept on the
		// entry (userInput).
		const { text: raw, replyTo, images: srcs, dryRun, nonce, via: how } = JSON.parse(await body(req));
		const via = how === "card" ? "card" : undefined;
		const input = typeof raw === "string" ? raw.trim() : "";
		const images = await imagesFor(srcs, media);
		const docs = await filesFor(srcs, media);
		if (!input && !images.length && !docs.length) return res.writeHead(204).end();
		const idemp = { scope: "send", sender: senderScope(req), nonce, payload: { text: input, replyTo: replyTo ?? null, images: srcs ?? [], via: via ?? null } };
		const draft = await recalled(userInput(input, await sender(req), Date.now(), replyTarget(replyTo), images, docs, via), root.id);
		if (dryRun) {
			const content = typeof draft.content === "string" ? draft.content : draft.content.map((c) => (c.type === "image" ? { type: "image", mimeType: c.mimeType, bytes: c.data.length } : c));
			return json(req, res, { content, entry: draft.entry });
		}
		const tagged = /^\[todo ([^\]\s]+)\]/.exec(input), said = tagged && input.slice(tagged[0].length).trim(), t0 = Date.now();
		if (tagged) {
			const routed = await todoWord(tagged[1], said, draft, { mark: !!said && !via, idempotency: idemp });
			if (routed === "conflict") return void res.writeHead(409, { "content-type": "text/plain" }).end("nonce reused with different payload");
			if (routed) return void (Date.now() - t0 > 400 && console.log(`log: slow todo tap ${tagged[1]}: ${Date.now() - t0} ms`), res.writeHead(204).end());
		}
		res.writeHead((await submitOnce(root, draft, { ...idemp, ctx })).status === "conflict" ? 409 : 204).end();
		return;
	}
	// A harness's MCP shim (mcp-shim.ts) during its turn, routed by the registry: the local token only, never a page.
	// /api/agy/mcp is the name Neon's plugin used first, kept as an alias.
	if ((url.pathname === "/api/mcp" || url.pathname === "/api/agy/mcp") && req.method === "POST") {
		if (req.headers["x-log-token"] !== API_TOKEN) return void res.writeHead(403, { "content-type": "application/json" }).end('{"error":"the local token only"}');
		return json(req, res, await harnesses.mcp(JSON.parse((await body(req)) || "{}")));
	}
	if (await configApi(req, res, url)) return; // every setting (server/config.ts), the contact card's
	if (url.pathname === "/api/steer" && req.method === "POST") {
		const { id } = JSON.parse(await body(req));
		await steer(id);
		res.writeHead(204).end();
		return;
	}
	if (url.pathname === "/api/compact" && req.method === "POST") {
		// Answers once the compaction has started; it is placed when log is next idle. If one is already going, its
		// taskId with already: true. The text is fixed (compaction.ts), so a body's instructions are not used.
		await body(req);
		const c = compact();
		const taskId = await c.taskId;
		return json(req, res, { taskId, ...(c.already && { already: true }) });
	}
	if (url.pathname === "/api/usage/overview") return json(req, res, usageOverview(url.searchParams.get("day") ?? undefined));
	if (url.pathname === "/api/usage/routing-shadow") {
		const rawThread = url.searchParams.get("thread");
		const threadId = rawThread && /^\d+$/.test(rawThread) ? Number(rawThread) : undefined;
		return json(req, res, buildShadowRoutingSnapshot({ home, tree: workspaceTree(), ...(threadId !== undefined && { threadId }), quota: quotaReport({ home, prices: NEON_KEY_PRICES, since: undefined, claudeCode: undefined }) }));
	}
	if (url.pathname === "/api/usage/congestion") {
		try {
			return json(req, res, usageCongestion(url.searchParams.get("owner"), url.searchParams.get("fresh") === "1"));
		} catch {
			res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "congestion unavailable" }));
			return;
		}
	}
	if (url.pathname === "/api/usage/quota") {
		const since = Number(url.searchParams.get("since")) || undefined;
		return json(req, res, quotaReport({ home, prices: NEON_KEY_PRICES, since, ...(since && { claudeCode: claudeCodeCalls({ since }) }) }));
	}
	if (url.pathname.startsWith("/api/q/")) {
		const name = decodeURIComponent(url.pathname.slice("/api/q/".length)), day = url.searchParams.get("day");
		if (!/^[\w-]+$/.test(name) || (day && !/^\d{4}-\d\d-\d\d$/.test(day))) return json(req, res, { error: "bad name or day" });
		const pass = [["thread", /^\d+$/], ["from", /^(\d+|\d{4}-\d\d-\d\d)$/], ["to", /^(\d+|\d{4}-\d\d-\d\d)$/], ["todo", /^[\w.-]{1,80}$/], ["job", /^(run-\d{8}-\d{6}-[0-9a-f]+|\d{8}-\d{6}-[.\d]+)$/]].flatMap(([k, re]) => (re.test(url.searchParams.get(k) ?? "") ? [`--${k}`, url.searchParams.get(k)] : []));
		const args = [join(dir, "usage/view.ts"), name, "--api", ...(day ? ["--day", day] : []), ...pass, ...(url.searchParams.get("rows") ? ["--rows"] : [])];
		return json(req, res, await qCached(args, { day, to: url.searchParams.get("to"), home }));
	}
	if (url.pathname === "/api/usage") return json(req, res, { ...usageReport(readSnapshots(home), await lifetime()), telemetry: await tel.rollup() });
	// One answer's trace, for the timeline under its steps: ?entry=<id>[,<id>...] (the turn's first and last message).
	if (url.pathname === "/api/trace") {
		const ids = (url.searchParams.get("entry") ?? "").split(",").map(Number).filter(Number.isInteger);
		const at = (messages.find((m) => m.id === ids[0]) ?? artifacts.message(ids[0]))?.at;
		return json(req, res, (ids.length && (await tel.traceFor(ids, at))) || null);
	}
	// Retry after a failed reply: continue the conversation without a new message (409 while it's busy).
	if (url.pathname === "/api/retry" && req.method === "POST") {
		const ok = await root.submit({ type: "continue" }, ctx).then(() => true, () => false);
		res.writeHead(ok ? 204 : 409).end();
		return;
	}
	if (url.pathname === "/api/stop" && req.method === "POST") {
		await stop();
		res.writeHead(204).end();
		return;
	}
	// The contact card's Restart: answer, then exit; launchd's KeepAlive (or `rexcel serve`'s loop) starts log again.
	// While a run is going it answers 409 unless forced: the conversation and the queue survive in log.sqlite, but the
	// running tool call is cut off. A second request while one is pending just answers 202 again.
	// log.app's menu has a restart of its own (launchctl kickstart) for when this server can't answer at all.
	if (url.pathname === "/api/restart" && req.method === "POST") {
		const { force } = JSON.parse((await body(req)) || "{}");
		if (live.busy && !force && !restarting) return res.writeHead(409, { "content-type": "application/json" }).end('{"busy":true}');
		res.writeHead(202).end();
		if (!restarting) {
			restarting = true;
			console.log(`log: restart asked from the view${live.busy ? " (interrupting a run)" : ""}`);
			endRun(home, "restart");
			setTimeout(() => tel.telemetry.flush().catch(() => {}).finally(() => process.exit(0)), 300);
		}
		return;
	}
	if (await secretsView(req, res, url, { json })) return;
	if (url.pathname.startsWith("/api/tool/")) {
		const call = await toolCall(decodeURIComponent(url.pathname.slice("/api/tool/".length)));
		if (!call) return res.writeHead(404).end();
		return json(req, res, call);
	}
	// What waits on the user, for the menu bar: open todos with a gate (their decision), newest last. Cel states aren't here;
	// those are log's to handle (events.ts wakes log), and only become the user's as a gate.
	// Parked gates aren't counted. count is what the cap is about; closedPerDay, the user's rate over
	// the last 7 days, from the todo tool's history (cached 10 min), so the cap can be judged against it (L = λW).
	// overdue: open items whose due day has passed.
	if (url.pathname === "/api/needs") {
		const gates = openGates(todos).map(({ id, text, gate, choices }) => ({ id, text, gate, ...(choices && { choices }) }));
		if (!(closedCache.at > Date.now() - 600_000)) closedCache = { at: Date.now(), value: closedPerDay(dbPath) };
		return json(req, res, { needs: gates.length, gates, count: gateCount(todos), overdue: overdueOf(todos).length, cap: gateConfig(home).cap, closedPerDay: closedCache.value ?? null });
	}
	// The user's star on a todo: instant, no LLM turn. On notes the owner thread once; off is silent.
	const star = url.pathname.match(/^\/api\/todos\/([^/]+)\/priority$/);
	if (star && req.method === "POST") {
		const id = decodeURIComponent(star[1]);
		let want;
		try {
			const b = JSON.parse((await body(req)) || "{}");
			if (typeof b.priority === "boolean") want = b.priority;
		} catch {
			return res.writeHead(400).end();
		}
		const cur = todos.find((t) => t.id === id);
		if (!cur) return res.writeHead(404).end();
		if (cur.status === "done") return res.writeHead(409).end();
		let out;
		await root.commit(async (tx) => {
			const doc = await tx.doc(Todos, root.id);
			const r = withPriority(doc.items ?? [], id, want ?? !(doc.items ?? []).find((t) => t.id === id)?.priority);
			if (!r.changed) return void (out = { changed: false });
			const rev = (doc.rev ?? 0) + 1;
			doc.items = r.items;
			doc.rev = rev;
			doc.revs = { ...(doc.revs ?? {}), [id]: rev };
			// Copy plain values before tx settles (chord proxies throw outside commit).
			out = { changed: true, prevPriority: !!r.prev?.priority, wasSomeday: !!r.wasSomeday, item: JSON.parse(JSON.stringify(r.item)) };
		}, ctx);
		if (!out?.changed) return res.writeHead(409).end();
		const { item, prevPriority, wasSomeday } = out;
		let notified = false;
		if (item.priority && !prevPriority) {
			const target = ownerId(item.owner, root.id);
			const note = `The user starred todo ${item.id} ("${item.text}") as priority.${wasSomeday ? " (Unparked from Someday.)" : ""}\n${todoLine(item)}`;
			try {
				const conv = await harness.conversation(target, ctx);
				await conv.submit({ ...thirdInput(note, "The user (Todos star)"), whenBusy: "followUp" }, ctx);
				notified = true;
			} catch (e) {
				console.log("log: priority note failed", e.message);
			}
		}
		return json(req, res, { id, priority: !!item.priority, someday: !!item.someday, notified });
	}
	if (url.pathname === "/api/todos" || url.pathname.startsWith("/api/todos/")) if (await todoDetail.handle(req, res, url, { json })) return;
	if (url.pathname.startsWith("/api/cost/")) if (await costView.handle(req, res, url, { json })) return;
	if (jobsView(req, res, url)) return;
	if (whyView(req, res, url)) return;
	if (url.pathname.startsWith("/api/sheet") || url.pathname.startsWith("/api/cel/") || url.pathname === "/api/runs" || url.pathname.startsWith("/api/runs/") || url.pathname === "/api/blackboard") if (await sheetView.handle(req, res, url, { json })) return;
	if (url.pathname === "/api/dispatch" && req.method === "POST") {
		const result = await dispatchFeedback(JSON.parse((await body(req)) || "{}"), {
			root, room: ORGANS.room ?? MAIN, ctx, sender: senderScope(req),
			home, indexMode: conf("threads.feedbackIndex", home) === "passive" ? "passive" : "copy",
			title: (id) => artifacts.title(id),
			find: (id) => harness.conversation(id as typeof root.id, ctx).catch(() => undefined),
		});
		if (result.status !== 200) return void res.writeHead(result.status, { "content-type": "text/plain" }).end(result.error);
		return json(req, res, result.value);
	}
	const allTodos = async () => (await harness.snapshot(Todos, root.id, ctx))?.items ?? [];
	const decisions = () => stringOf(readTopic(memDb, "decisions")?.text ?? "");
	if (await handleExplorer(req, res, url, { dbPath, home, rooms: artifacts.rooms, items: artifacts.list, decisions, openTodos, allTodos, root: root.id, json })) return;
	if (await artifacts.handle(req, res, url, { json, body, send })) return;
	if (await handleUpload(req, res, url, { media, json })) return;
	if (await plugins.handle(req, res, url, { json, body, send })) return; // personal organs (plugins/personal.ts)
	if (await signals.handle(req, res, url, { json, body }) || await failover.handle(req, res, url, { json, body })) return;
	if (await push.handle(req, res, url, { json, body })) return;
	if (await handleFiles(req, res, url, { media, send, pageOnEmbed: (q, r) => rendersAsPage(q) && (toEmbed(q, r), true) })) return;
	if (await handleMemory(req, res, url, { json, dbPath, body })) return;
	if (await (refTrace ??= makeRefTrace({ dbPath, title: artifacts.title, artifacts: artifacts.list, readSnapshot: async (id) => (await harness.snapshot(Artifact, id as typeof root.id, ctx).catch(() => undefined))?.source, allTodos }))(req, res, url, { json })) return; // mentions & Library provenance (mentions.ts, provenance.ts)
	if (await handleView(req, res, url, { json, body, home })) return; // every view's remembered state, to log_state "view" (view.ts)
	if ((await handleUse(req, res, url, { home, sender })) || (await handleOtel(req, res, url, { home }))) return; // how the user uses the view (log_state "use"); the laptops' Claude Code, OTLP logs (log_state "cc-otel")
	const file = normalize(join(dist, url.pathname === "/" || plugins.isSpaPath(url.pathname) ? "index.html" : url.pathname));
	if (!file.startsWith(dist)) return res.writeHead(403).end();
	try {
		let entry = files.get(file);
		if (!entry) files.set(file, (entry = { data: await readBuilt(file) }));
		// /assets are content-hashed; index.html uses no-store so iOS Safari never serves a stale build.
		const cache = url.pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : extname(file) === ".html" ? "no-store, no-cache, must-revalidate" : "public, max-age=86400";
		send(req, res, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": cache }, entry.data, entry);
	} catch {
		res.writeHead(404).end();
	}
};
// A request that throws answers with its error instead of taking log down: the handlers await storage reads, and a
// quarantined document's read rejects (heal.ts quarantineDocs; uncaught, every read of one would exit log). A
// quarantined doc answers 503 with why; anything else 500. hear() counts each request by caller (server/services.ts).
server.on("request", (req, res) =>
	(hear(req, home), serve(req, res)).catch((e) => {
		const q = quarantinedId(e);
		console.log(`log: ${req.method} ${req.url} failed: ${q !== undefined ? `document ${q} is quarantined` : (e?.stack ?? e)}`);
		const failed = q === undefined && (e?.name === "SessionFailed" || !!harnessRef?.failure);
		if (res.headersSent) res.destroy();
		else {
			const out = { error: String(e?.message ?? e).slice(0, 500), ...(q !== undefined && { quarantined: q }) };
			res.writeHead(q !== undefined || failed ? 503 : 500, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(out));
		}
		if (failed) heal("session failed", e); // as the uncaught path did: a failed Session restarts log
	}),
);
console.log(`log: http://localhost:${PORT}`);
startEmbed({ media, artifacts });

// One row in the main chat (written, not sent: it doesn't wake log) and one push.
function tellUser(line, tag = "restarted") {
	if (!harness.failure)
		Promise.resolve(root.submit({ type: "write", entry: { kind: EVENT, data: { text: `[event · ${tag}] ${line}`, at: Date.now() } } }, ctx)).catch((e) => console.log("log: note failed", e?.message ?? e));
	push.notify(line, "log-heal");
}
// Quarantined documents (heal.ts quarantineDocs): each told once.
setInterval(() => {
	if (healing || harness.failure) return;
	for (const d of quarantineNews(home))
		tellUser(
			d.served
				? `Log set aside ${d.skipped.length} change${d.skipped.length === 1 ? "" : "s"} to document ${d.id} (${d.kind}) that wouldn't load (${d.error}) and kept going; the rest of it is intact.`
				: `Document ${d.id} (${d.kind}) won't load (${d.error}); log skips it and kept going. What uses it fails until it is repaired (bun server/heal.ts check).`,
			"quarantined",
		);
}, 5000).unref();
// A message that waits too long (and two
// copies of the 14:11 choice to 17:15, while the Session was dead): after HELD_MS in the inbox, the user is told once, with why.
const HELD_MS = 5 * 60_000;
const heldTold = new Set();
setInterval(() => {
	const now = Date.now();
	// Only while the chat is silent too: a long run that is working keeps its queue, as it should.
	if ((healing && !held) || now - lastActivity < HELD_MS) return; // a hold keeps watching: the user hears by push
	for (const item of inbox(viewValue)) {
		const at = item.entry?.data?.at;
		if (item.entry?.kind !== USER || !at || now - at < HELD_MS || heldTold.has(item.id)) continue;
		heldTold.add(item.id);
		const t = item.entry.data.text ?? "";
		const why = harness.failure
			? "log's storage failed and it is restarting; it goes out when log is back"
			: live.busy
				? "log is still on an earlier answer; Stop it to send this now"
				: "log hasn't picked it up; send it again";
		const line = `Not delivered yet: "${t.length > 80 ? t.slice(0, 80) + "…" : t}" (sent ${new Date(at).toTimeString().slice(0, 5)}, waiting ${Math.round((now - at) / 60_000)} min): ${why}.`;
		console.log(`log: held: ${item.id}: ${line}`);
		tellUser(line, "held");
	}
}, 30_000).unref();

// After an unplanned exit (a heal, a crash, a crash loop), once this run has held for a while: one row in the main
// chat (written, not sent: it doesn't wake log) and one push, not silence. In a crash loop no run holds, so it's one
// notice when it ends, not one per restart.
{
	const readyAt = Date.now();
	setTimeout(() => {
		if (healing || harness.failure) return;
		const line = notice(home, readyAt);
		if (!line) return;
		console.log(`log: ${line}`);
		const text = `[event · restarted] ${line}`;
		Promise.resolve(root.submit({ type: "write", entry: { kind: EVENT, data: { text, at: Date.now() } } }, ctx)).catch((e) => console.log("log: restart note failed", e?.message ?? e));
		push.notify(line, "log-heal");
	}, settleMs).unref();
}

// launchd stops log with SIGTERM (kickstart -k, unload, logout), and Ctrl-C under `rexcel serve` is SIGINT. Telemetry
// is flushed first, as /api/restart does, so the spans of calls that just ended are kept: a compaction call is in the
// cost history only through its span. Two seconds at most, then exit either way.
let exiting = false;
for (const signal of ["SIGTERM", "SIGINT"])
	process.on(signal, () => {
		if (exiting) return;
		exiting = true;
		console.log(`log: ${signal}, flushing telemetry before exit`);
		endRun(home, signal);
		Promise.race([Promise.all([plugins.stop().catch(() => {}), tel.telemetry.flush().catch(() => {})]), new Promise((r) => setTimeout(r, 2000))]).finally(() => process.exit(0));
	});
