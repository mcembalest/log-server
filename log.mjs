// The log: one durable Pi conversation in $REXCEL_HOME/log.sqlite, served to a web view at
// http://localhost:4747. It also keeps the engine running. It uses pi's own login and
// default model, and can read and drive cels with bash.
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";
import { homedir } from "node:os";
import { celCwd, LABELS, loadedLabel, logHome, placed } from "./server/places.mjs";
import { causeOf, docsCheck, endRun, health, holding, markRun, notice, quarantinedId, quarantineDocs, quarantineNews, startRun, takeWriterLock, watchWriters } from "./server/heal.mjs";
import { DatabaseSync } from "node:sqlite";
import { basename, extname, join, normalize } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc, section, wrapSection, wrapTool } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { COMPACT_AT, CONTEXT_LIMIT, compaction, recordUsageDaily, readSnapshots, stream, usageReport } from "./usage/cost.mjs";
import { compactionHook, compactionText, threadTodos } from "./harness/compaction.mjs";
import { incidentTool } from "./memory/incident.mjs";
import { standingSection, standingTool } from "./memory/standing.mjs";
import { keysSection, keysTool, openKeys } from "./memory/keys.mjs";
import { memoryDb, memoryTool } from "./memory/memtable.mjs";
import { explorer, explorerNode } from "./explorer/api.mjs";
import { keepFresh, semantic } from "./explorer/semantic.mjs";
import { openRecall, withRecall } from "./memory/recall.mjs";
import { readTopic, stringOf } from "./memory/memtable.mjs";
import { repeated } from "./server/nonce.mjs";
import { historyTool } from "./memory/history.mjs";
import { cuttable, interrupt } from "./server/steer.mjs";
import { alertNote, BACKUP_DIR } from "./server/backup.mjs";
import { startEvents } from "./workers/events.mjs";
import { handleJobs, handleWhy, openStore } from "./workers/jobs.mjs";
import { handleFiles } from "./ref/files.mjs";
import { freshPrompt, handleMemory, pinnedSection, pinSections } from "./memory/memory.mjs";
import { makeMentions } from "./ref/mentions.mjs";
import { filesFor, handleUpload, imagesFor, withFiles, withImages } from "./artifacts/media.mjs";
import { startSheet } from "./workers/sheet.mjs";
import { watchRex } from "./server/rexhealth.mjs";
import { openTelemetry } from "./usage/telemetry.mjs";
import { handleUse } from "./usage/use-api.mjs";
import { handleView } from "./server/view.mjs";
import { costHistory } from "./usage/costhistory.mjs";
import { claudeCodeCalls } from "./usage/claudecode.mjs";
import { costGates, ORGAN_THREADS, WORKERS_THREAD } from "./usage/cost-items.mjs";
import { instanceScript, localDay, MAIN, ORGANS } from "./server/organs.mjs";
import { closedPerDay, expirePending, overdueOf, gateConfig, gateCount, merge, openGates, ownerId, PENDING_MS, sharedList, sweepGates, todoLine, Todos, todoTool, todoView, withError, withPending, withPriority } from "./todos/todos.mjs";
import { startPush } from "./server/push.mjs";
import { secrets } from "./server/secrets.mjs";
import { createPluginRegistry } from "./server/plugins.mjs";
import { personalPlugins } from "./plugins/personal.mjs";
import { LISTENER_TOOL, listenerOp, openListenerStore, dailySource, softwareSource, startListeners } from "./server/listeners.mjs";
import { rawView } from "./artifacts/raw.mjs";
import { contextView } from "./harness/context.mjs";
import { CLI as TAILSCALE, startTailnet } from "./server/tailnet.mjs";
import { artifactExtension, artifactStep, startArtifacts, THIRD, thirdInput } from "./artifacts/artifacts.mjs";
import { get as getState } from "./server/state.mjs";
import { shareLine } from "./server/sharing.mjs";
import { configureOrigins, embedOrigin, embedPort, embedServe, ensureToken, frontDoor, readOriginsFile, rendersAsPage, tailnetOrigin, toEmbed, tokenFile, webOrigins } from "./server/origin.mjs";
import { drivers, setWorkerModel, WORKER_MODELS } from "./harness/drivers.mjs";
import { agyAdapter, NEON, NEON_KEY_PRICES, neonPlan, PLANS, setNeonPlan, writePlugin } from "./harness/agy.mjs";
import { quotaReport, recordQuota } from "./usage/quota.mjs";
import { migrate as migrateSideFiles } from "./scripts/one-record.mjs";
import { createHarnessRegistry, piAiAdapter } from "./harness/harness.mjs";

const PORT = Number(process.env.REXCEL_PORT) || 4747;
// The Rex session that holds the sheet (REXCEL_SESSION, default rexcel).
const SHEET = process.env.REXCEL_SESSION || "rexcel";
// The engine as its own launchd job: when it is loaded, log neither starts nor
// kills an engine, so a log restart keeps waiting formulas. Without it, log runs the engine itself as before.
// Its label is local.log.log.engine after the home-layout move, local.log.rexcel.engine before it (places.mjs).
const ENGINE_LABEL = loadedLabel("engine");
const ENGINE_JOB = !!ENGINE_LABEL;
const SERVER_LABEL = loadedLabel("server") ?? LABELS.server.at(-1);
// One log server, ever: whoever holds port 4747 is log. Take it before anything else starts (the engine, events,
// backups, the conversation), and exit 3 if it is taken, so a second copy (`rexcel serve` beside the launchd agent,
// or the reverse) does nothing at all. The HTTP handler is attached below.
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
const LAUNCHD = !!process.env.REXCEL_LAUNCHD;
const dir = import.meta.dirname;
const home = logHome();
const dbPath = `${home}/log.sqlite`;
const memDb = memoryDb(home);
// One writer on log.sqlite, ever (heal.mjs): pi-durable mints IDs from memory, so a second process on the same file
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
// ~/.log's side files, imported once into log_state (scripts/one-record.mjs, state.mjs) before anything reads a store.
migrateSideFiles(home);
// Origins (origin.mjs): the web view's own origins (origins.json, and the tailnet's
// https name once `tailscale status` answers), and the local token non-browser clients send (x-log-token) for a
// state-changing request; the file is outside ~/.log, which the contained shell can read.
configureOrigins({ file: readOriginsFile(home) });
const API_TOKEN = ensureToken(tokenFile());
// Tailscale may be stopped at boot (tailnet.mjs starts it): asked again every minute until it answers with a name.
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
// The run ledger (heal.mjs, log_state "heal"): each run's start, end and why it ended, for /api/health, the notice to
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
// Listeners (listeners.mjs, analysis/listeners/DESIGN.md): thread-defined outside streams, in log.sqlite's own tables
// `listeners` and `listener_runs`; the `listener` tool (script-only, like standing) and one 60 s tick below.
const listenerStore = openListenerStore(dbPath);
// Keys (keys.mjs): the `keys` table, its script-only tool and the keys section, in every thread.
const keysDb = openKeys(dbPath);
const listenerSources = { software: softwareSource(), daily: dailySource({ db: listenerStore.db }) };
const listenerTool = defineTool({
	...LISTENER_TOOL,
	execute: async (args, api) => ({ output: [{ type: "text", text: await listenerOp({ store: listenerStore, sources: listenerSources }, api.conversationId, args) }] }),
});
// A failed Session never recovers, so log doesn't keep serving it:
// heal() records why and exits, and launchd's KeepAlive (or `rexcel serve`'s loop) starts log on a fresh one.
let harnessRef; // set once the Harness is open
let healing = false;
// heal() may run before `push` (below) is set up: a push from there is skipped then, not a crash.
const tellPush = (line) => {
	try {
		push.notify(line, "log-heal");
	} catch {}
};
let held; // { cause, holdMs, at } while a braked run holds on its loop's cause (heal.mjs holding())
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
const piDir = `${homedir()}/.pi/agent`;
const authPath = `${piDir}/auth.json`;
// The models the view's toggle offers, by the alias it shows ("Opus or Neon"). Neon is Gemini 4 Neon
// through the Antigravity CLI (agy.mjs): its effort level and its plan (his AI Pro sign-in or his paid Gemini key, the
// contact card's "Neon runs on") are in log_state "neon" (state.mjs), read at each turn, so not part of the stored model.
const MODELS = {
	Opus: { provider: "anthropic", modelId: "claude-opus-5-5" },
	Neon: NEON,
};
const modelName = (m) =>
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
const envModel = parseModel(process.env.REXCEL_MODEL);

// Share pi's auth.json, so refreshed tokens reach pi too.
const loadAuth = () => JSON.parse(readFileSync(authPath, "utf8"));
const credentials = {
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

// The todo list (todos.mjs): the Todos doc, the todo tool, and each todo's detail for its modal.

const models = createModels({ credentials });
const provider = anthropicProvider();
// The harnesses that run turns (harness.mjs): Anthropic direct through pi-ai, and Neon (agy.mjs), an ACP agent CLI
// whose turns run in the thread's folder and whose calls of Log's tools come back as ordinary tool calls of the
// thread's run. Everything that differs between them (who loops, caching, billing, the harness section, MCP routing,
// mid-turn compaction, the trace timeline) is asked of the registry. isRunning is Neon's watchdog check (set once the
// Harness is open).
const harnesses = createHarnessRegistry();
harnesses.register(piAiAdapter({ provider, models: [{ alias: "Opus", provider: "anthropic", modelId: "claude-opus-5-5" }] }));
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
recordQuota(models); // Anthropic rate-limit headers onto each request span (quota.mjs); before cuttable, so compaction calls count
const cut = cuttable(models); // lets a steer cut the answer streaming now (steer.mjs)
const registry = createRegistry();
registry.install(CodingTools);
// Code mode: the model may write one JavaScript script that calls these same tools (await tools.bash({ command }), ...)
// in a QuickJS sandbox, so a fan-out over many cels or files returns a few lines instead of every output. Scripts
// survive a restart: each result a script got is journaled and replayed, and its unfinished calls follow their own
// replay policy. read and write may rerun after a crash (reading again, or writing the same content again, is
// harmless); bash and edit may not (a command could act twice, an edit apply twice), so an interrupted one is reported
// to the script, or the model, as interrupted. todo is replay-safe already.
registry.install(defineExtension({ name: "replay", wraps: ["read", "write"].map((name) => wrapTool({ name }, (tool) => ({ ...tool, replay: "safe" }))) }));
// The codemode section lists full declarations only within a small budget (the cheapest tools: read, write, bash, edit),
// then every other callable tool by name; scripts get any declaration with describeTool() (the
// default 3k budget would repeat declarations the model already has as tools).
const CODEMODE_BUDGET = 700;
registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 256 << 20 }), inlineBudget: CODEMODE_BUDGET }));
registry.install(
	defineExtension({
		name: "codemode-names",
		wraps: [
			wrapSection("codemode", (s) => ({
				...s,
				render: async (input, context) => {
					const text = await s.render(input, context);
					if (text === undefined) return text;
					const rest = input.agent.callable
						.filter((t) => !t.name.startsWith("pi.codemode.") && t.deferred !== true && !text.includes(`### \`${t.name}\``))
						.map((t) => t.name);
					return rest.length ? `${text}\n\nAlso callable, declarations not listed (get one with \`await describeTool(name)\`): ${rest.join(", ")}.` : text;
				},
			})),
		],
	}),
);
registry.install(
	defineExtension({
		name: "rexcel",
		tools: [todoTool, historyTool({ harness: () => harness }), standingTool({ harness: () => harness, home }), keysTool({ db: keysDb }), memoryTool({ db: memDb }), incidentTool({ harness: () => harness }), listenerTool],
		// Every compaction, in every thread, is lossless and makes no model call: pi's verbatim tail plus a fixed text of
		// the thread's open todos and the user's own messages from the replaced range (compaction.mjs); scripts search the
		// rest, verbatim in log.sqlite, with tools.history (history.mjs).
		hooks: [
			compactionHook({
				text: async (c, api) => {
					const todos = await openTodos(api.conversationId).catch((e) => (console.log(`log: compaction of ${api.conversationId}: todos not read: ${e?.message ?? e}`), []));
					return compactionText({ todos, entries: c.entries ?? [] });
				},
				midTurn: (cid) => harnesses.midTurn(cid),
			}),
		],
		sections: [
			section(
				"preamble",
				() =>
					"You are the user's Log: their personal log, and the agent they talk to. " +
					"Be brief.",
				{ tag: false },
			),
			section(
				"rexcel",
				() => placed(
					"Rexcel, where your work runs: a spreadsheet of terminals in Rex (session `rexcel`), a macro bar over a grid " +
					"of cels. The seam is formulas in, job records out. Give a cel a job with a formula: " +
					"`rexcel set ADDR '> what to do, with the context it needs' --cwd DIR` messages the agent in cel ADDR " +
					"(starting claude there if it is a shell); it runs contained (an Apple container, in a worktree of the repo DIR is " +
					"in, landed by whoever set it with `rexcel land JOB`) unless you add --uncontained, which jobs that use rex, rexcel, " +
					"the log server, launchd, the Keychain, the user's Google, Scan or the live web build need; a DIR outside a git repo " +
					"is refused unless --uncontained. `rexcel set ADDR 'command'` runs a shell command; `rexcel rm ADDR` " +
					"ends a job early and closes a cel a formula grew, once idle. A formula that reads a cel with -b ADDR reruns when " +
					"that cel settles. " +
					"Rexcel keeps one record per job in ~/.rexcel/jobs/ (`rexcel jobs` lists the latest): cel, brief (optional), todo, timing, " +
					"outcome, result line, tokens and cost. A job is heard only for a report (DONE:, FAILED:, " +
					"VERIFIED:) or a decision (blocked, stopped, exited, lease expired, #ERR), as a `[job · …]` note naming its " +
					`record; read the record for the rest. Job notes go to ${ORGANS.workers ? `the Workers thread (artifact ${ORGANS.workers})` : "the main chat"}, which keeps the sheet ` +
					"tidy, and to the thread that set the job, which follows it and lands it. " +
					"Tell a todo's owner; don't gate or set jobs for a todo you don't own. " +
					"Threads do their own work: the thread holding the context edits, tests (`node --check`, " +
					"`bun run build`, its own tests) and commits its own changes in ~/Code/log as small revertible commits, then restarts " +
					"what it changed; if another thread is restarting the same thing, wait a minute and check rather than going through " +
					"a middleman. No written briefs, no separate checkers, no relays. A worker job only for long or parallel work, " +
					"given the asking thread's own context in the formula (a brief file is optional). Use " +
					"formulas, not rex send or rex split, so the formula bar always says why a cel exists. To reuse a cel for a new job " +
					"just set it (--replace while its job still works): the engine restarts its own " +
					"agent in the new folder; never rex send /exit. rexcel set refuses a cel running a program no formula started " +
					"(the user's own session); --take only when the user says so. Addresses: x digits left " +
					"of the dot, y digits right of it, origin lower-left; a side-by-side split adds an x digit (left 0, right 1), a " +
					"stacked split a y digit (bottom 0, top 1), each further from the dot; a formula for an address one digit from " +
					"an existing cel grows the sheet there. Read a cel with `rex capture -b ADDR --trim`."),
				{ tag: false },
			),
			section(
				"harness",
				({ agent }) => placed(
					`Your harness: ~/Code/log/log.mjs, a small Node server built on Pi Durable ` +
					`(docs: ~/Code/log/node_modules/@earendil-works/pi-durable/README.md). ` +
					`${harnesses.describe(agent.model).trimEnd()} ` +
					`This conversation is one durable root conversation in SQLite at ${dbPath}; it outlives any view, ` +
					`and you can read your own history there (sqlite3 -readonly, table entries, JSON in record). ` +
					`People see it as a chat at http://localhost:${PORT}: your text and one line naming each tool ` +
					`call, never tool output, so report what you find. ` +
					`Secrets are in the Keychain by name (list: GET /api/secrets); use one only inline, e.g. TOKEN=$(security find-generic-password -s NAME -w) cmd, and never print it: tool output is saved. ` +
					(LAUNCHD
						? `The server runs under launchd (${SERVER_LABEL}, logs in ~/.rexcel/logs), outside Rex, so it survives a Rex server restart; your rex commands target session rexcel via REX_SESSION, except rex do, which needs -s rexcel. Never run rex server stop/start/restart. `
						: `The server runs in a detached block of the rexcel session labeled log. `) +
					(ENGINE_JOB
						? `The engine (~/Code/log/workers/engine.lua) runs as its own launchd job, ${ENGINE_LABEL} (logs ~/.rexcel/logs/engine.err); after editing engine.lua, restart it with \`launchctl kickstart -k gui/$(id -u)/${ENGINE_LABEL}\`. `
						: `It also runs the engine (~/Code/log/workers/engine.lua). `) +
					`You may change your own UI and server. The UI is a Vite + React + shadcn app in ~/Code/log/web/src ` +
					`(App.tsx); rebuild it with \`bun run build\` in ~/Code/log/web, and every open view reloads itself. ` +
					`The menu bar app that shows it is ~/Code/log/app/log.swift (rebuild with app/build). After editing ` +
					`log.mjs, restart it yourself, from a detached fork so your own turn survives (\`python3 -c 'import os,subprocess;os.fork() or (os.setsid(),subprocess.run(["sh","-c","sleep 2; launchctl kickstart -k gui/$(id -u)/${SERVER_LABEL}"]))'\`), and check it is up after. It restarts with ${LAUNCHD ? `\`launchctl kickstart -k gui/$(id -u)/${SERVER_LABEL}\`` : "Ctrl-C in the log block (rexcel serve starts it again)"}: the server comes back within a second ` +
					`and this durable conversation resumes where it was. Check \`node --check\` first; a broken log.mjs ` +
					`keeps you down until someone fixes it from a terminal. ` +
					`Rex docs: ~/Ref/software/rex/llms-full.txt. Other reference material: ~/Ref/README.md. ` +
					`Started in ${process.cwd()}. ` +
					`Codemode is the suggested interface for tools, MCP servers and other models: compose the steps in one script and keep intermediate results out of context until a judgment needs you; a single call can still go direct. ` +
					`Codemode replays the journaled tool results of a script whose text exactly matches an earlier one in this thread (seen 2026-11-15: a rerun read a stale file and reverted todos), so start every script with a unique comment (e.g. the time). Pass base on every todo write.`),
			),
			section(
				"memory",
				() => placed(
					"Long-term memory is the `memory` table in log.sqlite (tools.memory: list, read, search, write with cites). " +
					"List the topics (tools.memory {list}) before relying on older conversation. When the user states a durable preference, goal, deadline, " +
					"interest, decision, or fact about themselves, write the right small topic and cite their entry id. " +
					`The full verbatim history is ${dbPath} (sqlite3 -readonly; table entries; the user's messages are kind log.user ` +
					"with data.text/at/from; compaction markers are kind pi.compaction). Look things up there rather than guessing. " +
					`Backups (daily, ~/Code/log/server/backup.mjs): ${BACKUP_DIR}, mirrored to a Cloudflare R2 bucket (server/backup.mjs R2_BUCKET). ` +
					"Rex updates (the app build, the CLI and the docs) come from the Rex thread's `software` listener, as [event · listener …] notes; never install updates. " +
					"A message starting `[memory] correct the context: ` is the user correcting what you hold in context from the Memory modal: fix the right topic with tools.memory (cite their message), " +
					"and if the fix must hold, pin it with `node ~/Code/log/memory/pins.mjs add <topic>` (`rm` unpins, `list` shows them; pins are rows in log.sqlite) so it outranks the rest of your context. " +
					"If, after a compaction, you notice you asked the user something already answered, redid finished work, or broke a standing ask, record it with tools.incident({ what, entries }) citing the entry ids involved."),
			),
			// Latent messages: in every thread (the registry is shared), notes and drop-ins fold out
			// of the user's view, and so does a reply ending in exactly `·` (the view's quiet signal, web/src/App.tsx foldLatent).
			section(
				"latent",
				() =>
					"Latent messages: a job or event note (`[job · …]`, `[event · …]` and other watcher, timer and update notes) and a " +
					"third-person message from another thread are latent: the user's view folds them out of sight. When your turn answers " +
					"only latent messages and has nothing for the user (no gate or decision, no discovery, no failure you can't settle, no " +
					"answer they are waiting for), do what it needs without narrating and end the turn with a final text of exactly `·`: " +
					"the view folds that quiet turn, tool steps and all, with the messages that caused it. Otherwise write as usual, " +
					"and the turn shows. A message that asks for the user (a flag, a question or decision for them) always shows, and so " +
					"does anything you decide in their place. Never answer the user's own message with `·`.",
				{ tag: false },
			),
			// Pinned memory topics (memory.mjs), in full as of the conversation's last compaction, and what changed in them
			// since as a short diff (pinSections), so a change to a pinned topic no longer re-sends ~12k
			// tokens to every warm thread. Read before every model request.
			section("pinned", async (input) => pinSections({ shown: input.shown, current: await pinnedSection(), fresh: freshPrompt(dbPath, input.conversationId) }).pinned),
			section("pinned-changes", async (input) => pinSections({ shown: input.shown, current: await pinnedSection(), fresh: freshPrompt(dbPath, input.conversationId) }).changes, { tag: false }),
			// The user's standing asks for this thread's work, in their words (standing.mjs): rows of log.sqlite outside
			// compaction, read before every request; never omitted, so it never arrives later as a new section.
			section("standing", (input) => standingSection(home, input.conversationId)),
			// The keys (keys.mjs), in every thread; as of the newest compaction, so the cache holds between them.
			section("keys", (input) => keysSection(keysDb, input.conversationId)),
			// An artifact thread's share state, from the record (log_state "shares"), read each turn; empty for any other thread.
			section("share", (input) => { const l = shareLine(input.conversationId, home); return l ? `This artifact's share: ${l}. The record is the source; don't keep share versions in notes.` : ""; }, { tag: false }),
		],
	}),
);

// Artifacts (artifacts.mjs): the artifact tool, here and in each artifact's own thread.
registry.install(artifactExtension);
// The harnesses' one GenerationTask extension (harness.mjs): which thread a request is for, for a harness that keeps
// its own session (Neon), and that harness's own tool calls committed as entries after each response.
registry.install(harnesses.extension());

// One environment per thread, whose shell has REXCEL_THREAD=<its conversation id>: `rexcel set` records it as the job's
// setter (from), so the job's notes reach that thread too (events.mjs).
const envs = new Map();
const envFor = ({ conversationId } = {}) => {
	const key = String(conversationId ?? "");
	if (!envs.has(key))
		envs.set(key, new NodeExecutionEnv({ cwd: process.cwd(), ...(key && { shellEnv: { REXCEL_THREAD: key } }) }));
	return envs.get(key);
};
const storage = await openNodeSqliteStorage(dbPath);
// A document that won't replay is quarantined, not a failed Session (heal.mjs).
quarantineDocs(storage, home);
// Cost (cost.mjs): compaction starts at 400k tokens and keeps a 20k verbatim tail; the prompt cache lives 1h.
const settings = { compaction, stream };
// Telemetry (telemetry.mjs): pi's spans and metrics, IDs and numbers only, in telemetry.sqlite, kept 90 days.
// var, not const: heal() (above) may run before this line and flushes it if it is there.
// What a span means (who looped, what was billed) is asked of the harness registry; log.sqlite fills in native tool
// calls for traces recorded before harnesses wrote log.harness.tool spans.
var tel = await openTelemetry(`${home}/telemetry.sqlite`, { capabilitiesOf: (p) => harnesses.capabilitiesOf(p), billingOf: (x) => harnesses.billingOf(x), logDbPath: dbPath });
const harness = await Harness.open(storage, { models, registry, settings, env: envFor, telemetry: tel.telemetry }, ctx);
harnessRef = harness;
neonRunning = async (thread) => (await harness.snapshot(LiveDoc, Number(thread), ctx))?.run !== undefined;
// The Session's failure, the moment it happens (pi-durable: `failed` rejects then), and a 5 s look at it besides.
harness.failed.catch((e) => heal("session failed", e));
setInterval(() => harness.failure && heal("session failed", harness.failure.error), 5000).unref();
// Another process writing log.sqlite (one on code from before the writer lock): restart on a fresh Session and say so.
watchWriters(storage, dbPath, (stored, ours) => {
	const line = `Log found a second process writing its database (next id ${stored}, its own ${ours}) and restarted on a fresh session. Find and stop the other one.`;
	console.log(`log: ${line}`);
	tellPush(line);
	heal("second writer", new Error(`log.sqlite next_id ${stored} > ours ${ours}`));
}, 15_000);
const root = await harness.root(ctx, { agent: { model: envModel || MODELS.Opus } });
// A thread's open todos for its compaction text (compaction.mjs threadTodos): those it owns on the user's one list, and its
// own plan's.
const openTodos = async (cid) =>
	threadTodos({
		cid,
		rootId: root.id,
		main: (await harness.snapshot(Todos, root.id, ctx))?.items ?? [],
		own: Number(cid) === Number(root.id) ? [] : ((await harness.snapshot(Todos, cid, ctx).catch(() => undefined))?.items ?? []),
	});
if (envModel) await root.configure({ model: envModel }, ctx);
let model = (await root.agent(ctx)).model;

// A switch made while log is busy applies from its next model call.
const setModel = async (name) => {
	if (!MODELS[name]) return;
	await root.configure({ model: MODELS[name] }, ctx);
	model = (await root.agent(ctx)).model;
	await artifacts.setModel(MODELS[name]);
	broadcast({ type: "model", model: modelName(model) });
};

// ---- Inputs ----

// Each input is stamped with its local send time and sending device for the model ("[Fri 2030-01-04 11:36 EDT · iPhone]
// text"), so the system prompt stays static and cacheable. The entry keeps the clean text, time and device for the view.
// A reply to an earlier message says so after the stamp: (replying to log: "first line of it"). Attached images
// (media.mjs) follow the text as image content; any other attached file is named after it by path, for
// log to read with its tools. The entry keeps all their /media URLs, in `images` (the name predates documents).
const USER = "log.user";
// Notes from the cel event watcher (events.mjs), shown as system lines, never as the user's.
const EVENT = "log.event";
const stamp = (at) => {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
		})
			.formatToParts(new Date(at))
			.map((x) => [x.type, x.value]),
	);
	return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
};
// via "card": a live block's log.send, after the user's click in it (App.tsx LiveBlock): the words are the block's, which a
// thread wrote, so the model reads them marked "(via a card) " and the entry keeps data.via, for the standing ledger and
// the compaction's verbatim block to tell apart from his typing.
const VIA_CARD = "(via a card) ";
const userInput = (input, from, at = Date.now(), replyTo, images = [], docs = [], via) => ({
	type: "input",
	content: withImages(
		withFiles(
			`[${stamp(at)}${from ? ` · ${from}` : ""}] ${replyTo ? `(replying to ${replyTo.author}: ${JSON.stringify(replyTo.excerpt)}) ` : ""}${via === "card" ? VIA_CARD : ""}${input}`,
			docs,
		),
		images,
	),
	entry: {
		kind: USER,
		data: { text: input, at, ...(from && { from }), ...(via === "card" && { via }), ...(replyTo && { replyTo }), ...((images.length || docs.length) && { images: [...images, ...docs].map((i) => i.src) }) },
	},
});

// What a reply quotes: the first line of the message that says something (a live block is just "[live block]"),
// cut to about 120 characters.
const excerpt = (s) => {
	const line =
		s
			.replace(/^ {0,3}(`{3,}|~{3,})[ \t]*live\b[\s\S]*?^ {0,3}\1[ \t]*$/gm, "[live block]")
			.split("\n")
			.map((l) => l.replace(/^\s*(#+|>|[-*+]|\d+[.)]|`{3,}\S*|~{3,}\S*)\s*/, "").trim())
			.find(Boolean) ?? "";
	return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
};
// The message a reply points at, by its id in the view: who said it, and what. list: the conversation it is in (an
// artifact's thread passes its own).
const replyTarget = (id, list = messages) => {
	const m = list.find((m) => m.id === id);
	return m && { id, author: m.role === "user" ? "me" : m.role === "event" ? "event" : "log", excerpt: excerpt(m.text) || (m.images?.length ? (m.images.every((s) => /\.(jpe?g|png|gif|webp)$/i.test(s)) ? "[image]" : "[file]") : "") };
};

// The sending device. The menu bar panel talks to 127.0.0.1 directly; the phone comes through Tailscale serve, which
// adds Tailscale-User-Login and X-Forwarded-For (the client's tailnet IP). A tailnet IP resolves to its device name,
// cached; an iOS device reports no hostname, so its generated name (iphone183) reads as iPhone.
const devices = new Map();
const deviceName = (ip) => {
	if (!devices.has(ip))
		devices.set(
			ip,
			new Promise((resolve) =>
				execFile(TAILSCALE, ["whois", "--json", ip], { timeout: 3000 }, (_err, out) => {
					try {
						const node = JSON.parse(out).Node;
						const host = node.Hostinfo?.Hostname;
						const name = host && host !== "localhost" ? host : node.ComputedName;
						resolve(name.replace(/^iphone\d*$/i, "iPhone").replace(/^ipad\d*$/i, "iPad") || ip);
					} catch {
						devices.delete(ip); // not cached: try again next time
						resolve(ip);
					}
				}),
			),
		);
	return devices.get(ip);
};
let headersLogged = false;
const sender = async (req) => {
	const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim();
	if (!ip && !req.headers["tailscale-user-login"]) return "Mac (menu bar)";
	if (!headersLogged) {
		headersLogged = true;
		console.log("log: forwarded request headers", JSON.stringify(req.headers));
	}
	return ip ? deviceName(ip) : "tailnet";
};

// ---- What the web view sees ----

const text = (message) =>
	typeof message?.content === "string"
		? message.content
		: (message?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");

// A stopped run ends in an aborted answer (keeping what had streamed) or, when stopped mid-tool, in aborted tool results;
// either marks its turn stopped.
const ABORTED_TOOL = /^<harness>\n\[error\] Tool \S+ was aborted/;
// A message's id is its entry's id: stable, and increasing through the whole history.
// A compaction sits where it happened, as a grey line that opens to its text (todos, the user's messages, the history line).
const COMPACTION = "pi.compaction";
// pi-durable wraps the text in its own prefix and <summary> tags; the line shows only the text.
const SUMMARY = /^[\s\S]*?<summary>\n?|\n?<\/summary>[\s\S]*$/g;
// A model call that failed (out of credits, overloaded, ...): the provider's own sentence, for the view's "Couldn't reply".
const failure = (raw) => {
	const s = String(raw ?? "");
	try {
		const j = JSON.parse(s.slice(s.indexOf("{")));
		return j.error?.message ?? j.message ?? s;
	} catch {
		return s.split("\n")[0].slice(0, 200) || "the model call failed";
	}
};
const toMessage = (entry) => {
	const message = entry.model?.[0];
	const i = entry.id;
	if (entry.kind === COMPACTION)
		return { id: i, role: "event", text: `[event · context compacted: earlier history is verbatim and searchable]\n${text(message).replace(SUMMARY, "")}` };
	if (entry.kind === EVENT) return { id: i, role: "event", text: entry.data.text, at: entry.data.at };
	if (entry.kind === THIRD) return { id: i, role: "third", text: entry.data.text, at: entry.data.at, by: entry.data.by };
	if (entry.kind === USER)
		return { id: i, role: "user", text: entry.data.text, at: entry.data.at, from: entry.data.from, ...(entry.data.via && { via: entry.data.via }), replyTo: entry.data.replyTo, images: entry.data.images };
	if (message?.role === "user") return { id: i, role: "user", text: text(message) };
	if (message?.role === "toolResult" && ABORTED_TOOL.test(text(message))) return { id: i, role: "assistant", text: "", tools: [], stopped: true };
	if (message?.role !== "assistant") return undefined;
	const tools = (message.content ?? [])
		.filter((c) => c.type === "toolCall")
		.map((c) => {
			const args = c.arguments ?? {};
			if (c.name === "todo" && Array.isArray(args.items)) {
				const done = args.items.filter((t) => t.status === "done").length;
				const active = args.items.find((t) => t.status === "active");
				const summary = args.items.length ? `${done}/${args.items.length}${active ? ` · ${active.text}` : ""}` : "cleared";
				return { id: c.id, name: c.name, summary };
			}
			if (c.name === "artifact") return artifactStep(c);
			const what = String(args.command ?? args.CommandLine ?? args.path ?? args.Path ?? args.query ?? args.code ?? JSON.stringify(args));
			return { id: c.id, name: c.name, summary: what.split("\n").find((l) => l.trim()) ?? "" };
		});
	// at: when the step began, so the contact card can say how long the current tool has been running.
	return { id: i, role: "assistant", text: text(message), tools, at: message.timestamp, ...(message.usage?.cost?.total > 0 && { cost: message.usage.cost.total }), ...(message.stopReason === "aborted" && { stopped: true }), ...(message.stopReason === "error" && { error: failure(message.errorMessage) }) };
};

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
		...(call.name === "codemode" && { calls: codemodeCalls(result?.details?.calls, resultEntry?.byTaskId) }),
	};
};

// A codemode script's tool calls, for the wiring diagram under its step: the result's details (name, args cut for
// display, status, error) in call order, each with when it ran, from its nested pi.tool task (keyed c<id>, owned by
// the codemode call's task). Read-only, straight from log.sqlite: the harness keeps no API for a task's children.
let tasksDb;
const codemodeCalls = (calls, taskId) => {
	if (!Array.isArray(calls)) return undefined;
	const times = new Map();
	if (Number.isInteger(taskId)) {
		try {
			tasksDb ??= new DatabaseSync(dbPath, { readOnly: true });
			const rows = tasksDb
				.prepare(
					`SELECT json_extract(record, '$.input.key') AS key, json_extract(record, '$.startedAt') AS start, json_extract(record, '$.endedAt') AS end
					 FROM tasks WHERE id > ? AND json_extract(record, '$.input.kind') = 'nested' AND json_extract(record, '$.input.parent') = ?`,
				)
				.all(taskId, taskId);
			for (const r of rows) times.set(r.key, r);
		} catch (e) {
			console.log(`log: codemode call times: ${e.message}`);
		}
	}
	return calls.map((c) => {
		const t = times.get(`c${c.id}`);
		return { ...c, ...(t?.start != null && { start: t.start }), ...(t?.end != null && { end: t.end }) };
	});
};

// The view shows its last TURNS turns at first (web/src/App.tsx), so a new view is sent only those, and asks for
// older ones with GET /api/messages?before=<id> when Show earlier is tapped. A turn starts at a user message, or at
// the first assistant message after one, as the view's toTurns counts them.
const TURNS = 60;
const recent = (list, turns = TURNS) => {
	const starts = list.flatMap((m, i) => (i === 0 || m.role !== "assistant" || list[i - 1].role !== "assistant" ? [i] : []));
	const from = starts.length > turns ? starts[starts.length - turns] : 0;
	return { messages: list.slice(from), more: from > 0 };
};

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
let live = { busy: false, text: "" };
let restarting = false; // /api/restart is exiting
// Web Push to the Home Screen app, for each new gate (push.mjs).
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

const liveWatch = await harness.watchDoc(LiveDoc, root.id, ctx);
liveValue = liveWatch?.value; // the revision at acquisition: a compaction left from before a restart is in it
liveWatch.start(async (call) => {
	if (call.kind !== "value") return;
	const { value } = call;
	liveValue = value;
	runTask = value?.run?.taskId;
	const block = value?.generation?.message?.content?.find((c) => c.type === "text");
	const next = { busy: value?.run !== undefined, text: block?.text ?? "" };
	if (next.busy !== live.busy || next.text !== live.text) broadcast({ type: "live", ...next });
	live = next;
});

// watchDoc needs the document to exist, so create it (empty) on first run.
await root.commit(async (tx) => void (await tx.doc(Todos, root.id)), ctx);
const todoSnap = await harness.snapshot(Todos, root.id, ctx);
// Todos are served as the Todos document holds them.
const served = (items) => items;
let todos = served(todoSnap?.items ?? []);
push.todos(todos);
const todoWatch = await harness.watchDoc(Todos, root.id, ctx);
todoWatch.start(async (call) => {
	if (call.kind !== "value") return;
	const next = served(call.value?.items ?? []);
	if (JSON.stringify(next) !== JSON.stringify(todos)) broadcast({ type: "todos", todos: next });
	push.todos(next);
	todos = next;
});
harness.resume();

let mentions; // GET /api/mentions (mentions.mjs), made on first use

// Artifacts' list, threads, frames and bundle (artifacts.mjs); a thread's input is stamped like log's, its reply
// resolved within the thread's own messages, and its queue shaped like log's.
const artifacts = await startArtifacts({
	harness, root, ctx, dir, home, toMessage, queueOf,
	onStop: (id) => harnesses.stop(id),
	input: async (req, { text: raw, images: srcs, replyTo, via }, thread = [], id) => {
		const t = typeof raw === "string" ? raw.trim() : "";
		const images = await imagesFor(srcs, media);
		const docs = await filesFor(srcs, media);
		return recalled(t || images.length || docs.length ? userInput(t, await sender(req), Date.now(), replyTarget(replyTo, thread), images, docs, via === "card" ? "card" : undefined) : undefined, id);
	},
});

// ---- Cost ----

// A manual compaction (compaction.mjs builds its text, as for every other). One at a time, whoever asks (the startup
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
	// totalTokens first, as pi-durable measures it: a Neon answer's is its last model call's context (agy.mjs).
	const size = last ? last.totalTokens || last.input + last.cacheRead + last.cacheWrite + last.output : 0;
	if (size > COMPACT_AT) compact().done.catch((e) => console.log("log: startup compaction failed", e));
}

// Lifetime usage per model, snapshotted to log_state "usage" at startup and once a day; GET /api/usage adds per-day
// deltas. Kept beside telemetry: the snapshots hold lifetime totals from before telemetry began, which spans can't rebuild.
const lifetime = async () => (await harness.usage(ctx)).models;
recordUsageDaily(home, lifetime);
// Daily snapshots of log.sqlite (memory included) and this repo, kept locally and in R2 (backup.mjs). It runs in a child so
// the server never blocks: at startup, then hourly (a day already snapshotted and uploaded is skipped).
const runBackup = () =>
	execFile(process.execPath, [join(dir, "server", "backup.mjs")], { timeout: 1_800_000 }, (e, out, err) => {
		if (out.trim()) console.log(out.trim());
		if (e) console.log("log: backup failed", err.trim() || e.message);
		// One note a day to the main chat on a failure or a stale restic day (backup.mjs alertNote); a success sends nothing.
		const note = alertNote(e, err);
		if (note) root.submit({ ...thirdInput(note, "log backup"), whenBusy: "followUp" }, ctx).catch((x) => console.log("log: backup alert failed", x));
	});
runBackup();
setInterval(runBackup, 3_600_000).unref();
keepFresh({ dbPath, storePath: `${home}/semantic.sqlite` });
// Recall (recall.mjs): memory and the user's past words near a new message of their ride along with it, in the threads listed in
// <home>/recall.json.
const recaller = openRecall({ dbPath, home });
const recalled = async (draft, thread) => (draft ? { ...draft, content: withRecall(draft.content, await recaller.recall(draft.entry.data.text, thread)) } : draft);

// The daily flow reading (usage/flow.mjs): from 06:00, once a day, a child stores the last 30 days
// (log_state "flow"), redraws ~/.log/media/log-flow-30d.png and prints the triggers that tripped; each is posted to the Usage
// thread as a third-person note. Nothing tripped, nothing posted. Plain code: it wakes the thread only on a trip.
const USAGE_THREAD = ORGANS.usage ?? MAIN;
let flowRunning = false;
const runFlow = () => {
	const day = localDay();
	if (flowRunning || new Date().getHours() < 6 || getState("flow", day, undefined, home)) return;
	flowRunning = true;
	execFile(process.execPath, [join(dir, "usage/flow.mjs"), "--daily"], { timeout: 300_000, env: { ...process.env, LOG_HOME: home } }, async (e, out, err) => {
		flowRunning = false;
		if (e) return console.log("log: flow reading failed", err.trim() || e.message);
		try {
			const { notes } = JSON.parse(out.trim().split("\n").at(-1));
			if (!notes.length) return;
			const conv = await harness.conversation(USAGE_THREAD, ctx);
			if (!conv) throw new Error(`no thread ${USAGE_THREAD}`);
			for (const text of notes) await conv.submit({ ...thirdInput(text, "Usage (flow)"), whenBusy: "followUp" }, ctx);
		} catch (x) {
			console.log("log: flow notes failed", x.message);
		}
	});
};
runFlow();
setInterval(runFlow, 600_000).unref();

// ---- Cel events ----

// The job records (jobs.mjs, $REXCEL_HOME/jobs/): one per formula run on a cel, kept by events.mjs, the one watcher.
// log hears a job's report (DONE:, FAILED:, VERIFIED:) or a decision (blocked, stopped, exited, lease expired, #ERR)
// as one note per ~5s batch; everything else stays in the record. The note is an input, so it wakes log when idle and
// waits as a follow-up when log is busy; the view shows it as a grey system line.
// The Rex server, watched (rexhealth.mjs): the engine and the events stream wait for it and reconnect through it.
const rex = watchRex();

// While log is busy the notes wait in events.mjs (so a stuck note can still be dropped if the cel moves on). A worker
// that keeps failing marks its todo #ERR (withError, todos.mjs); a success clears it.
const setError = (id, error) =>
	root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		if ((doc.items ?? []).some((t) => t.id === id)) doc.items = withError(doc.items, id, error);
	}, ctx);
const jobStore = openStore(home);
// The Workers memo thread (the Workers thread, in the Log room) orchestrates the sheet: job notes and restarts are its.
const WORKERS_ROLE =
	"(You are the Workers thread: [job] notes come to you. Keep the sheet showing only work in flight (`rexcel rm` cels " +
	"whose work is reported); a job's own thread follows and lands it, and threads restart what they change themselves. " +
	`Outcome lines for todos go to the Todos thread (artifact tell {id: ${ORGANS.todos ?? MAIN}}). Tell the main chat (artifact tell {id: ${MAIN}}) ` +
	"only what is worth the user's attention. Otherwise end quietly with `·`.)";
const events = startEvents({
	home,
	session: SHEET,
	rex,
	// Claude Code's sessions, for the token join (REXCEL_CLAUDE_PROJECTS, else the default).
	claude: process.env.REXCEL_CLAUDE_PROJECTS,
	busy: () => live.busy,
	onError: (id, error) => setError(id, error),
	onOk: (id) => todos.some((t) => t.id === id && t.error) && setError(id, undefined),
	// The Workers thread orchestrates: it hears every
	// note, with its role appended; the main chat hears them only if that thread is gone. A job set from another thread
	// (its record's from) is told there too, in the third person; one set from the main chat goes to Workers only.
	deliver: async (note, notes, at) => {
		const workers = await harness.conversation(WORKERS_THREAD, ctx).catch(() => undefined);
		const text = workers ? `${note}\n${WORKERS_ROLE}` : note;
		await (workers ?? root).submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at } }, whenBusy: "followUp" }, ctx);
		const by = new Map();
		for (const n of notes ?? []) if (n.from && Number(n.from) !== root.id && Number(n.from) !== WORKERS_THREAD && n.line) by.set(n.from, [...(by.get(n.from) ?? []), n]);
		for (const [from, ns] of by) {
			const conv = await harness.conversation(Number(from), ctx).catch(() => undefined);
			if (!conv) {
				console.log(`log: job note for thread ${from}: no such thread; the main chat has it`);
				continue;
			}
			const text = `${ns.map((n) => n.line).join("\n")}\n(Rexcel jobs you set. Records: ${[...new Set(ns.map((n) => `jobs/${n.id}.json`))].join(", ")})`;
			await conv.submit({ ...thirdInput(text, "Rexcel jobs", at), whenBusy: "followUp" }, ctx);
		}
	},
});

// Gate time-out (todos.mjs sweepGates, GATES): every 10 minutes a gate older than parkDays (7) is parked
// silently (listed apart, out of the cap and the menu bar's count). The Sunday weekly review is the one asker.
const sweep = () =>
	root.commit(async (tx) => {
		const doc = await tx.doc(Todos, root.id);
		const r = sweepGates(doc.items ?? [], Date.now(), gateConfig(home));
		if (r.changed) doc.items = r.items;
	}, ctx);
// The user's taps the Todos thread left PENDING_MS without acting on turn into "not handled" (expirePending, todos.mjs).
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

// Tailnet guard (tailnet.mjs): every 5 min, if Tailscale is Stopped run `up` once and drop one [event] note into the main chat.
startTailnet({
	every: 300_000,
	tell: (note) => root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at: Date.now() } }, whenBusy: "followUp" }, ctx),
});
// The sheet viewer and remote control (sheet.mjs): layout, live cel streams, typing into a cel.
const sheetView = startSheet({ home, session: SHEET, stuck: (b) => events?.stuck(b), jobs: () => jobStore.all(), todos: () => todos });
// Lifetime cost per day and moments, for the Cost explorer (costhistory.mjs): GET /api/cost/daily.
// tell: cost-items.mjs's $100 alert, a third-person note into a thread (the Todos thread), as `artifact tell` sends it.
const costView = costHistory({
	home,
	...(process.env.REXCEL_CLAUDE_PROJECTS && { claude: process.env.REXCEL_CLAUDE_PROJECTS }),
	tell: async (id, text) => {
		const conv = await harness.conversation(Number(id), ctx);
		if (!conv) throw new Error(`no thread ${id}`);
		return conv.submit({ ...thirdInput(text, "Usage (cost alert)"), whenBusy: "followUp" }, ctx);
	},
});
// Each todo's modal (todos.mjs): GET /api/todos/<id>.
// "Give log a secret…" (secrets.mjs): the value goes to the Keychain only; the main chat is told the name.
const secretsView = secrets(home, {
	onStored: async (name) => {
		const note = `[event · secret stored] ${name} (value in Keychain, not here)`;
		const at = Date.now();
		await root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at } }, whenBusy: "followUp" }, ctx).catch((e) => console.log("log: secret note failed", e.message));
	},
});
const todoDetail = todoView({ todos: () => todos, messages: () => messages, threadMessages: () => artifacts.threadMessages(TODOS_THREAD), dbPath, jobs: () => jobStore.all(), stuck: (b) => events?.stuck(b) });
// The job records over time, for the Usage modal's Workers view: GET /api/jobs.
const jobsView = handleJobs(jobStore);
// The job behind a commit (its Job trailer): GET /api/why/<repo>/<commit>, what `rexcel why` prints, as JSON.
const whyView = handleWhy(home);
// The Todos memo thread (in the Log room) keeps the user's one list and gets the daily todo notes.
const TODOS_THREAD = ORGANS.todos ?? MAIN;
sharedList.root = root.id;
for (const id of ORGAN_THREADS) sharedList.threads.add(id); // the organ threads and the Log room write the same shared list
sharedList.ids = () => new Set(todos.map((t) => t.id));
const TODOS_ROLE =
	"(You are the Todos thread: this came to you, not the main chat. Your todo tool edits the user's one list. Handle it here: " +
	"for the user's answer to a gate, do what they chose if you can (the gate's detail says what), or else tell the main chat exactly what they chose. " +
	"Tell the main chat only what is worth it, case by case, with artifact tell {id: 1, text}; the main chat decides what to do " +
	`with it, including whether to tell the user. Workers' [job] notes go to the Workers thread (${ORGANS.workers ?? MAIN}). ` +
	"A message marked (via a card) is a live block's text after their click, not their typing.)";
// The user's word on todo `id` (draft: its input), to the Todos thread with the todo as it stands. mark: it shows on the todo
// at once (pending, todos.mjs), so every open view sees the tap landed; the Todos thread's next todo write clears it
// A card's words don't mark it: a live block can't take a gate off his list. note: what the
// server adds (an approval it wrote). false when there is no Todos thread (the word goes to the main chat).
const todoWord = async (id, said, draft, { mark = true, note } = {}) => {
	if (mark && todos.some((t) => t.id === id))
		await root
			.commit(async (tx) => {
				const doc = await tx.doc(Todos, root.id);
				if ((doc.items ?? []).some((t) => t.id === id)) doc.items = withPending(doc.items, id, said, Date.now(), todos.find((t) => t.id === id)?.request ? ["Not now"] : []);
			}, ctx)
			.catch((e) => console.log("log: pending write failed", e));
	const todosConv = await harness.conversation(TODOS_THREAD, ctx).catch(() => undefined);
	if (!todosConv) return false;
	const t = todos.find((x) => x.id === id);
	const about = `${note ? `\n\n${note}` : ""}${t ? `\n\n(The todo as it stands: ${JSON.stringify(t)})\n${TODOS_ROLE}` : `\n${TODOS_ROLE}`}`;
	const content = typeof draft.content === "string" ? draft.content + about : [...draft.content, { type: "text", text: about }];
	await todosConv.submit({ ...draft, content, whenBusy: "followUp" }, ctx);
	return true;
};
// Personal organs (plugins/personal.mjs: tweets, sharing + feedback, reading, scan, night), registered behind plugins.mjs;
// LOG_PLUGINS=none (or no plugins/personal.mjs) leaves core log alone.
const plugins = createPluginRegistry()
	.registerAll(personalPlugins)
	.start({
		home,
		dir,
		port: PORT,
		harness,
		thirdInput,
		ctx,
		token: API_TOKEN,
		submitUser: (text, from) => root.submit(userInput(text, from), ctx),
		note: (text) => root.submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx),
	});

// Listeners' one tick (listeners.mjs): every 60 s, each due listener polls its source and notes its matches to its own
// thread.
startListeners({
	store: listenerStore,
	sources: listenerSources,
	deliver: async (thread, text) => {
		const conv = await harness.conversation(thread, ctx).catch(() => undefined);
		if (!conv) throw new Error(`thread ${thread} is gone`);
		return conv.submit({ type: "input", content: text, entry: { kind: EVENT, data: { text, at: Date.now() } }, whenBusy: "followUp" }, ctx);
	},
});

// The cost gate (cost-items.mjs costGates): once a minute, a todo whose cost (GET /api/cost/items)
// first reaches $100, or reaches its cap, gets one "Still worth it?" gate, written like a todo write (the list's
// revision bumped and the item marked changed, so a writer from an older copy is refused rather than dropping it) and
// pushed like any gate (push.todos). The Todos thread is told once, so it knows how to handle the answer.
const costGate = async () => {
	const costs = costView.items.get().todos ?? {};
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

const TYPES = {
	".html": "text/html",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".wasm": "application/wasm",
	".png": "image/png",
	".webmanifest": "application/manifest+json",
};
// REXCEL_DIST: another build to serve in place of web/dist.
const dist = process.env.REXCEL_DIST ?? join(dir, "web", "dist");
// Files log shows in the chat, as ![](/media/name.jpg) or [notes](/media/notes.md): kept outside dist, which every
// build wipes. files.mjs serves them, and lets the view open any file under ~/.rexcel, ~/Ref.
const media = join(home, "media");
mkdirSync(media, { recursive: true });

// A rebuilt UI reloads every open view. A view that slept through the broadcast (a phone in a pocket) learns on
// reconnect: every reset carries the build (index.html's script name), and a view running another one reloads.
const buildId = () => {
	try {
		return readFileSync(join(dist, "index.html"), "utf8").match(/assets\/(index-[^"]+\.js)/)?.[1];
	} catch {}
};
let build = buildId();
let reloadTimer;
watch(dist, { recursive: true }, () => {
	clearTimeout(reloadTimer);
	reloadTimer = setTimeout(() => {
		files = new Map();
		build = buildId();
		broadcast({ type: "reload" });
		warm();
	}, 500);
});

// Responses go out brotli- or gzip-compressed when the client takes it (the bundle is ~470 KB as is, ~120 KB as
// brotli). Built files are read and compressed once, at the highest level, and kept until the next build.
let files = new Map();
const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json)|image\/svg\+xml)/;
const encoding = (req) => {
	const accept = req.headers["accept-encoding"] ?? "";
	return /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : undefined;
};
const compress = (data, enc, best) =>
	enc === "br"
		? brotliCompressSync(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: best ? 11 : 5, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length } })
		: gzipSync(data, { level: best ? 9 : 6 });
// `cache` (a built file's entry) keeps the compressed bytes for next time.
const send = (req, res, headers, data, cache) => {
	const compressible = COMPRESSIBLE.test(headers["content-type"]);
	const enc = compressible && data.length > 1024 ? encoding(req) : undefined;
	if (compressible) headers = { ...headers, vary: "accept-encoding" };
	if (enc) {
		data = cache ? (cache[enc] ??= compress(data, enc, true)) : compress(data, enc, false);
		headers["content-encoding"] = enc;
	}
	res.writeHead(200, { ...headers, "content-length": data.length }).end(data);
};
const json = (req, res, value) => send(req, res, { "content-type": "application/json" }, Buffer.from(JSON.stringify(value)));
// A built file's bytes; index.html carries this instance's organ threads and time zone (organs.mjs) as window.__log.
const readBuilt = async (file) =>
	basename(file) === "index.html" ? Buffer.from(String(await readFile(file)).replace("</head>", `${instanceScript()}</head>`)) : readFile(file);
// Compress the build ahead of the first view (brotli at its best takes about a second on the bundle).
const warm = async () => {
	const fresh = files;
	try {
		for (const name of await readdir(dist, { recursive: true })) {
			const file = join(dist, name);
			if (!COMPRESSIBLE.test(TYPES[extname(file)] ?? "")) continue;
			const entry = fresh.get(file) ?? { data: await readBuilt(file) };
			if (entry.data.length > 1024) for (const enc of ["br", "gzip"]) entry[enc] ??= compress(entry.data, enc, true);
			fresh.set(file, entry);
			await new Promise((r) => setImmediate(r)); // let requests through between files
		}
	} catch {} // a build in progress; the next reload warms again
};
setTimeout(warm, 1000);

const body = (req) =>
	new Promise((resolve) => {
		let s = "";
		req.on("data", (d) => (s += d));
		req.on("end", () => resolve(s));
	});

const serve = async (req, res) => {
	const url = new URL(req.url, "http://localhost");
	// origin.mjs frontDoor, before any route: what others wrote is served on the embed origin only (a 302 there); a
	// state-changing request comes from the web view itself (sameOrigin) or carries the local token, or is refused
	// (another site, a page on the embed origin, a sandboxed frame's "null", a script without the token).
	// A plugin route that checks its own caller (voice.mjs: the user's tailnet login) comes before the page-origin check.
	if (plugins.ownsAuth(url.pathname) && (await plugins.handle(req, res, url, { json, body, send }))) return;
	if (frontDoor(req, res, url, API_TOKEN)) return;
	// Health (heal.mjs): the Session ok or failed, the last error, uptime, restarts today.
	if (url.pathname === "/api/health") {
		const h = health(home, { startedAt, failure: harness.failure });
		res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
		return res.end(JSON.stringify({ ...h, plugins: plugins.names() }));
	}
	// A failed Session (log is about to restart, or holds): a send is answered now, not left hanging until the process
	// ends. The client's one retry (lib/send.ts) takes a 503 as the gateway errors.
	if (harness.failure && req.method === "POST" && /^\/api\/(send|dispatch|retry|steer|stop)$/.test(url.pathname)) {
		res.writeHead(503, { "content-type": "application/json", "retry-after": "5" });
		return res.end('{"error":"log is restarting after a storage error"}');
	}
	if (url.pathname === "/api/events") {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		// Not compressed: each event must reach the view the moment it's written.
		res.write(`data: ${JSON.stringify({ type: "reset", ...recent(messages), model: modelName(model), models: Object.keys(MODELS), neonPlan: neonPlan(home), ...live, todos, queue, build })}\n\n`);
		clients.add(res);
		const leaveArtifacts = artifacts.attach(res, url); // artifact events ride this stream too (artifacts.mjs)
		req.on("close", () => (clients.delete(res), leaveArtifacts()));
		return;
	}
	// The raw durable view of the main chat: every entry as stored (raw.mjs). Read-only.
	if (url.pathname === "/api/raw") {
		const out = await rawView(root, ctx, url.searchParams).catch(() => undefined);
		return out ? json(req, res, out) : res.writeHead(404).end();
	}
	// What fills the main chat's context, live (context.mjs). Read-only.
	if (url.pathname === "/api/context") {
		const out = await contextView(root, ctx, { compactAt: COMPACT_AT, limit: CONTEXT_LIMIT }).catch((e) => (console.log(`log: context: ${e?.message ?? e}`), undefined));
		return out ? json(req, res, out) : res.writeHead(404).end();
	}
	if (url.pathname === "/api/messages") {
		// For Show earlier: the TURNS turns before message `before`, or all of them with turns=all.
		const before = Number(url.searchParams.get("before"));
		const end = messages.findIndex((m) => m.id >= before);
		const older = messages.slice(0, end < 0 ? messages.length : end);
		return json(req, res, recent(older, url.searchParams.get("turns") === "all" ? Infinity : TURNS));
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
		if (!dryRun && repeated(nonce)) return res.writeHead(204).end();
		const draft = await recalled(userInput(input, await sender(req), Date.now(), replyTarget(replyTo), images, docs, via), root.id);
		if (dryRun) {
			const content = typeof draft.content === "string" ? draft.content : draft.content.map((c) => (c.type === "image" ? { type: "image", mimeType: c.mimeType, bytes: c.data.length } : c));
			return json(req, res, { content, entry: draft.entry });
		}
		// The user's word on a todo ([todo <id>] …, from a gate's buttons or the todo modal) goes to the Todos thread, which keeps
		// their list (an approval is not a main-chat message when todos have their own thread). The thread gets the todo as it stands, acts, and tells the main chat if needed.
		const tagged = /^\[todo ([^\]\s]+)\]/.exec(input);
		const said = tagged && input.slice(tagged[0].length).trim();
		// Timed: a slow tap is logged so the cause shows next time.
		const t0 = Date.now();
		if (tagged && (await todoWord(tagged[1], said, draft, { mark: !!said && !via }))) {
			if (Date.now() - t0 > 400) console.log(`log: slow todo tap ${tagged[1]}: ${Date.now() - t0} ms`);
			return res.writeHead(204).end();
		}
		await root.submit(draft, ctx);
		res.writeHead(204).end();
		return;
	}
	// A harness's MCP shim (mcp-shim.mjs) during its turn, routed by the registry: the local token only, never a page.
	// /api/agy/mcp is the name Neon's plugin used first, kept as an alias.
	if ((url.pathname === "/api/mcp" || url.pathname === "/api/agy/mcp") && req.method === "POST") {
		if (req.headers["x-log-token"] !== API_TOKEN) return void res.writeHead(403, { "content-type": "application/json" }).end('{"error":"the local token only"}');
		return json(req, res, await harnesses.mcp(JSON.parse((await body(req)) || "{}")));
	}
	if (url.pathname === "/api/model" && req.method === "POST") {
		const { model: name } = JSON.parse(await body(req));
		await setModel(name);
		res.writeHead(204).end();
		return;
	}
	// The contact card's two driver rows (drivers.mjs): the options as finished phrases, and the Workers choice.
	if (url.pathname === "/api/drivers" && req.method === "GET")
		return json(req, res, drivers({ home, models: MODELS, model: modelName(model), neonPlan: neonPlan(home), plans: PLANS, authPath }));
	if (url.pathname === "/api/drivers" && req.method === "POST") {
		const { workers } = JSON.parse(await body(req));
		if (!WORKER_MODELS.some((w) => w.id === workers)) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":"unknown worker model"}');
		setWorkerModel(home, workers);
		console.log(`log: workers default model: ${workers}`);
		res.writeHead(204).end();
		return;
	}
	// The contact card's Neon plan switch (agy.mjs): what pays for Neon, from each thread's next turn.
	if (url.pathname === "/api/neon" && req.method === "POST") {
		const { plan } = JSON.parse(await body(req));
		if (!PLANS.includes(plan)) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":"plan must be pro or key"}');
		setNeonPlan(home, plan);
		console.log(`log: Neon plan: ${plan}`);
		broadcast({ type: "neon", plan });
		res.writeHead(204).end();
		return;
	}
	if (url.pathname === "/api/steer" && req.method === "POST") {
		const { id } = JSON.parse(await body(req));
		await steer(id);
		res.writeHead(204).end();
		return;
	}
	if (url.pathname === "/api/compact" && req.method === "POST") {
		// Answers once the compaction has started; it is placed when log is next idle. If one is already going, its
		// taskId with already: true. The text is fixed (compaction.mjs), so a body's instructions are not used.
		await body(req);
		const c = compact();
		const taskId = await c.taskId;
		return json(req, res, { taskId, ...(c.already && { already: true }) });
	}
	// Quota state per provider and plan (quota.mjs).
	if (url.pathname === "/api/usage/quota") {
		// ?since=<ms> (the day's start) adds `today`: turns, tokens and dollars per provider/plan, Claude Code included.
		const since = Number(url.searchParams.get("since")) || undefined;
		return json(req, res, quotaReport({ home, prices: NEON_KEY_PRICES, since, ...(since && { claudeCode: claudeCodeCalls({ since }) }) }));
	}
	// Numbers as views (usage/views.sql, usage/view.mjs; the records behind every number): GET /api/q/<name>
	// ?day=YYYY-MM-DD (default today, local) &rows=1 → { value, sql, rowsView, rowsSql, rows }. Read-only, in a child so a
	// 0.4 s query never blocks the server.
	if (url.pathname.startsWith("/api/q/")) {
		const name = decodeURIComponent(url.pathname.slice("/api/q/".length)), day = url.searchParams.get("day");
		if (!/^[\w-]+$/.test(name) || (day && !/^\d{4}-\d\d-\d\d$/.test(day))) return json(req, res, { error: "bad name or day" });
		// ?thread= digits, ?from= ?to= ms or a local day (YYYY-MM-DD), ?todo= a todo id: passed through as :thread :from :to :todo.
		const pass = [["thread", /^\d+$/], ["from", /^(\d+|\d{4}-\d\d-\d\d)$/], ["to", /^(\d+|\d{4}-\d\d-\d\d)$/], ["todo", /^[\w.-]{1,80}$/]].flatMap(([k, re]) => (re.test(url.searchParams.get(k) ?? "") ? [`--${k}`, url.searchParams.get(k)] : []));
		const args = [join(dir, "usage/view.mjs"), name, "--api", ...(day ? ["--day", day] : []), ...pass, ...(url.searchParams.get("rows") ? ["--rows"] : [])];
		return execFile(process.execPath, args, { timeout: 30_000, maxBuffer: 64 << 20, env: { ...process.env, LOG_HOME: home } }, (e, out, err) =>
			json(req, res, e ? { error: (err || e.message).trim().split("\n").at(-1) } : JSON.parse(out.trim().split("\n").at(-1))));
	}
	// Snapshot deltas (log_state "usage") and, under `telemetry`, the roll-ups from spans: today / 7 / 30 days and per day.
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
	// those are log's to handle (events.mjs wakes log), and only become the user's as a gate.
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
	if (url.pathname.startsWith("/api/sheet") || url.pathname.startsWith("/api/cel/")) if (await sheetView.handle(req, res, url, { json })) return;
	// "Something's wrong" from a screen (the routing map is web/src/lib/dispatch.ts):
	// {to, screen, item?, tab?, title?, text, url, at} lands in the owner thread `to` as a third-person message, and a
	// one-line copy goes to the Log room, which watches for repeats and drift. Answers {to, name, copy?}.
	if (url.pathname === "/api/dispatch" && req.method === "POST") {
		const LOG_ROOM = ORGANS.room ?? MAIN;
		const r = JSON.parse((await body(req)) || "{}");
		const said = typeof r.text === "string" ? r.text.trim() : "";
		const to = Number(r.to);
		const name = to === root.id ? "the main chat" : artifacts.title(to);
		const conv = name && (to === root.id ? root : await harness.conversation(to, ctx).catch(() => undefined));
		if (!said || typeof r.screen !== "string" || !conv) return res.writeHead(400, { "content-type": "text/plain" }).end(!said ? "no text" : `no thread ${r.to}`);
		if (repeated(r.nonce)) return json(req, res, { to, name });
		const at = Number(r.at) || Date.now();
		const screen = r.screen === "an artifact" ? `artifact ${to} "${name}"` : r.title && r.title !== r.screen ? `${r.screen}, ${r.title}` : r.screen;
		const on = `${screen}${r.item && r.screen !== "an artifact" ? ` (${r.item})` : ""}${r.tab ? `, tab ${r.tab}` : ""}`;
		const where = `\n\n(Screen: ${r.url ?? "?"}. Answer the user there; pass it to the Log room ${LOG_ROOM} with artifact tell when it isn't yours or spans systems.)`;
		await conv.submit({ ...thirdInput(`From the user, on ${on}: ${said}${to === root.id ? "" : where}`, "Something's wrong", at), whenBusy: "followUp" }, ctx);
		const copy = to !== root.id && to !== LOG_ROOM && (await harness.conversation(LOG_ROOM, ctx).catch(() => undefined));
		if (copy) await copy.submit({ ...thirdInput(`Copy: the user on ${on} → ${name} (${to}): ${said.replace(/\s+/g, " ").slice(0, 160)}`, "Something's wrong", at), whenBusy: "followUp" }, ctx);
		return json(req, res, { to, name, ...(copy && { copy: LOG_ROOM }) });
	}
	if (url.pathname === "/api/explorer" && req.method === "GET")
		return json(req, res, explorer({ dbPath, rooms: artifacts.rooms(), items: artifacts.list(), since: Number(url.searchParams.get("since") ?? NaN), decisions: stringOf(readTopic(memDb, "decisions")?.text ?? "") }));
	if (url.pathname === "/api/explorer/semantic" && req.method === "GET") {
		const thread = Number(url.searchParams.get("thread") ?? 1);
		if (!Number.isInteger(thread)) return res.writeHead(400, { "content-type": "text/plain" }).end("thread: a thread id"), undefined;
		return json(req, res, await semantic({ dbPath, storePath: `${home}/semantic.sqlite`, thread }));
	}
	if (url.pathname === "/api/explorer/node" && req.method === "GET") {
		const id = Number(url.searchParams.get("id"));
		if (!Number.isInteger(id)) return res.writeHead(400, { "content-type": "text/plain" }).end("id: a thread id"), undefined;
		return json(req, res, explorerNode({ dbPath, id, todos: await openTodos(id).catch(() => []) }));
	}
	if (await artifacts.handle(req, res, url, { json, body, send })) return;
	if (await handleUpload(req, res, url, { media, json })) return;
	if (await plugins.handle(req, res, url, { json, body, send })) return; // personal organs (plugins/personal.mjs)
	if (await push.handle(req, res, url, { json, body })) return;
	if (await handleFiles(req, res, url, { media, send, pageOnEmbed: (q, r) => rendersAsPage(q) && (toEmbed(q, r), true) })) return;
	if (await handleMemory(req, res, url, { json, dbPath, body })) return;
	if (await (mentions ??= makeMentions({ dbPath, title: artifacts.title }))(req, res, url, { json })) return; // which threads mention a file (mentions.mjs)
	if (await handleView(req, res, url, { json, body, home })) return; // every view's remembered state, to log_state "view" (view.mjs)
	if (await handleUse(req, res, url, { home, sender })) return; // how the user uses the view, to log_state "use" (use.mjs)
	const file = normalize(join(dist, url.pathname === "/" || plugins.isSpaPath(url.pathname) ? "index.html" : url.pathname));
	if (!file.startsWith(dist)) return res.writeHead(403).end();
	try {
		let entry = files.get(file);
		if (!entry) files.set(file, (entry = { data: await readBuilt(file) }));
		// Vite names what's under /assets by its content hash, so it never changes. index.html is checked every time,
		// or a phone would keep an old build; the icons and manifest can be a day stale.
		const cache = url.pathname.startsWith("/assets/")
			? "public, max-age=31536000, immutable"
			: extname(file) === ".html"
				? "no-cache"
				: "public, max-age=86400";
		send(req, res, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": cache }, entry.data, entry);
	} catch {
		res.writeHead(404).end();
	}
};
// A request that throws answers with its error instead of taking log down: the handlers await storage reads, and a
// quarantined document's read rejects (heal.mjs quarantineDocs; uncaught,
// every read of one would exit log). A quarantined doc answers 503 with why; anything else 500.
server.on("request", (req, res) =>
	serve(req, res).catch((e) => {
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
// The embed origin (origin.mjs): GET/HEAD of /api/artifacts/embed, /api/artifacts/<id>/frame and active /media files,
// with the sandbox CSP as a header. Bound like the main port. Taken or failing, log goes on without it (embeds then
// fail to load; nothing falls back to the main port).
{
	const embedHandle = async (req, res, url) =>
		url.pathname.startsWith("/media/") || url.pathname === "/api/file" ? handleFiles(req, res, url, { media, send }) : artifacts.handle(req, res, url, { json, body, send });
	const embedServer = createServer();
	const onEmbed = embedServe(embedHandle);
	embedServer.on("request", (req, res) =>
		onEmbed(req, res).catch((e) => {
			console.log(`log: embed ${req.method} ${req.url} failed: ${e?.stack ?? e}`);
			if (res.headersSent) res.destroy();
			else res.writeHead(500, { "content-type": "text/plain" }).end("failed");
		}),
	);
	embedServer.once("error", (e) => console.log(`log: the embed port ${embedPort()} failed (${e.code ?? e.message}); embeds won't load`));
	embedServer.listen(embedPort(), "127.0.0.1", () => console.log(`log: embed origin http://localhost:${embedPort()}`));
}

// One row in the main chat (written, not sent: it doesn't wake log) and one push.
function tellUser(line, tag = "restarted") {
	if (!harness.failure)
		Promise.resolve(root.submit({ type: "write", entry: { kind: EVENT, data: { text: `[event · ${tag}] ${line}`, at: Date.now() } } }, ctx)).catch((e) => console.log("log: note failed", e?.message ?? e));
	push.notify(line, "log-heal");
}
// Quarantined documents (heal.mjs quarantineDocs): each told once.
setInterval(() => {
	if (healing || harness.failure) return;
	for (const d of quarantineNews(home))
		tellUser(
			d.served
				? `Log set aside ${d.skipped.length} change${d.skipped.length === 1 ? "" : "s"} to document ${d.id} (${d.kind}) that wouldn't load (${d.error}) and kept going; the rest of it is intact.`
				: `Document ${d.id} (${d.kind}) won't load (${d.error}); log skips it and kept going. What uses it fails until it is repaired (node heal.mjs check).`,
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

// ---- Engine ----

// One engine per server: an engine left over from a killed server would run every macro twice.
if (!ENGINE_JOB) spawnSync("pkill", ["-f", `${dir}/workers/engine.lua`]);
// The engine ends when the Rex server goes away. It starts again once Rex answers, backing off while it keeps failing,
// and says so once when it has held for a while again. A new Rex server ends the old engine at once.
let engine;
let engineDelay = 5000;
let engineLost = false;
const runEngine = async () => {
	await rex.ready();
	const started = Date.now();
	engine = spawn("rex", ["do", "-s", SHEET, `${dir}/workers/engine.lua`, "--args", JSON.stringify({ macros: `${home}/macros` })], {
		stdio: "inherit",
	});
	const held = setTimeout(() => {
		engineDelay = 5000;
		if (engineLost) console.log("engine: reconnected to Rex");
		engineLost = false;
	}, 15_000);
	engine.on("exit", (code) => {
		clearTimeout(held);
		if (!engineLost) console.log(`engine exited (${code}); restarting when Rex answers`);
		engineLost = true;
		if (Date.now() - started < 15_000) engineDelay = Math.min(engineDelay * 2, 60_000);
		setTimeout(runEngine, engineDelay);
	});
};
if (!ENGINE_JOB) runEngine();

// ---- After a Rex server restart ----

// Rex restores its sessions, but every block comes back as a plain login shell: the macro bar
// and worker cels are no longer running. open.lua retypes the macro bar (or, if session rexcel is gone,
// builds the sheet again: macro bar over the cel grid), never the log block when log runs under launchd. Then log hears
// one note, so it knows its workers are plain shells now.
rex?.on("up", ({ restarted, from, version }) => {
	if (!restarted) return;
	engineDelay = 5000;
	engine?.kill();
	const args = JSON.stringify({ dir, cwd: celCwd(), nolog: LAUNCHD, select: false });
	const reopen = (tries) =>
		execFile("rex", ["do", `${dir}/workers/open.lua`, "--args", args], { timeout: 30_000 }, (e, _out, err) => {
			if (e && tries > 1) return void setTimeout(() => reopen(tries - 1), 5000);
			const what = e ? `open.lua failed (${(err || e.message).trim().split("\n").at(-1)})` : "macro bar retyped by open.lua";
			console.log(`rex: after restart, ${what}`);
			const note = `[event · Rex server restarted${from ? ` ${from} -> ${version}` : ""}] Every block came back as a plain shell; ${what}. Worker cels are plain shells now: restart any whose task isn't done. (Rexcel, not the user.)`;
			const at = Date.now();
			Promise.resolve(root.submit({ type: "input", content: note, entry: { kind: EVENT, data: { text: note, at } }, whenBusy: "followUp" }, ctx)).catch((x) =>
				console.log("log: restart note failed", x),
			);
		});
	// Give the restored shells a moment to start, so open.lua sees them idle.
	setTimeout(() => reopen(3), 3000);
});
