// A harness over ACP (Agent Client Protocol: JSON-RPC 2.0 on stdio) for any agent CLI that speaks it — an
// agent CLI behind a Neon-style preset (see the presets beside this file), Claude Code's or Codex's ACP adapters, a test stub. Each CLI is a small preset
// (createAcpAdapter(preset, opts)); everything here is the protocol and Log's side of it (briefs/BRIEF-harness-adapter.md,
// first written for Neon in briefs/BRIEF-neon-threads.md).
//
// The hook: the harness is a pi-ai provider installed in log's Models like the Anthropic one. pi-durable's generation
// task calls it for each model request exactly as it calls Anthropic, so the turn is a durable step: the answer is an
// ordinary pi.assistant entry (text, usage) and the view draws it the same way. pi-ai passes a provider only the
// conversation's session UUID, so the registry's beforeProviderRequest hook (harness.mjs) tells it which thread it is
// serving (payload.thread); its afterResponse hook commits the CLI's own tool calls (run_command, read_file, ...) into
// log.sqlite as pi.assistant (toolCall) + pi.tool-result entries, so every action is durable.
//
// One session per active thread: spawn `<bin> <args>` lazily in the thread's own folder <log home>/<dirName>/<thread>/,
// keep it warm between turns (IDLE_MS), and resume across restarts or idle closes with `session/load`. The ACP session
// id is the answer's responseId, so it survives restarts, follows forks, and is gone after a reset or a compaction that
// replaced it (then the next turn starts a fresh `session/new` from the compaction text and kept messages).
//
// System instructions and prompt bounds:
// - On `session/new`, the folded system instructions go where the preset puts them (sessionNewMeta, e.g. a
//   `_meta` field); a CLI without such a slot gets them as a <system> block in the prompt.
// - On a resumed turn, only changed system sections (<thread folder>/system.json holds per-part digests) are sent as
//   `<system-update>`, usually none. Prompts stay within promptMax (opts; DEFAULT_PROMPT_MAX bytes of UTF-8, newest kept).
// - After Log compacts the thread, or once a session's last model call exceeded RESUME_MAX, the next turn starts a new
//   session from the compaction text (compaction.mjs: todos, the user's verbatim messages, the history line) and kept
//   messages rather than resuming the oversized one.
//
// Tools:
// - Log's tools (preset.hostTools offered by the thread) are passed per session in `session/new` / `session/load` as
//   `mcpServers` (mcp-shim.mjs against POST /api/mcp on log). A tools/call ends the current model response with a
//   toolCall, so pi-durable runs it as an ordinary ToolTask (same hooks, shell and logging as Opus).
// - The CLI's own tools run inside it. ACP streams each call's rawInput and rawOutput on `session/update`: each becomes
//   a live `log.harness.tool` span on the turn's trace (exact start and end, so the timeline shows tool time as tool
//   time, not model time) and paired entries in log.sqlite. Each call's start and end go to a spool in the thread's
//   folder (own.jsonl) as they happen, which afterResponse drains, so a restart mid-response loses none of them: the
//   reopened run's answer drains the finished ones, and those cut off come out as interrupted.
//
// Cancellation and restarts: Stop/Steer (AbortSignal) sends `session/cancel` (the process is killed only if cancel
// hangs). A server restart mid-turn leaves turn.json in the thread's folder; the reopened run ends cleanly with a
// visible error without resending the turn, and the next message resumes the session via `session/load`. A cut turn's
// answer is left out of the context, so its message comes back with the next one: it is sent marked as stopped
// (CUT_MARKS, cut.json), never as a live request.
//
// Usage: `session/prompt`'s result.usage is the turn's (inputTokens excludes cachedReadTokens; outputTokens includes
// thoughtTokens), priced by preset.priceUsage. `usage_update.used`, the last model call's context occupancy, is stored
// as totalTokens so pi-durable's compaction check measures the real context size.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ZERO } from "./harness.mjs";

// Log's MCP server as the CLI sees it (tool names mcp_<PLUGIN>_..., allow rules mcp(<PLUGIN>_<SERVER>/<tool>)).
export const PLUGIN = "log";
export const SERVER = "log";
export const allowOf = (tool) => `mcp(${PLUGIN}_${SERVER}/${tool})`;
// Bytes of UTF-8, not characters. A preset whose CLI cuts a user message sooner passes a smaller promptMax.
export const DEFAULT_PROMPT_MAX = 256_000;
// A session whose last model call read more than this is not resumed: it has outgrown the thread as Log keeps it.
export const RESUME_MAX = 200_000;
export const ACP_CAPABILITIES = Object.freeze({ loop: "external", ownsSession: true, caching: "implicit", measuresModelCalls: false, nativeTools: true });
const RESULT_MAX = 4_000; // a tool result rendered into a rebuilt prompt
const OWN_OUTPUT_MAX = 50_000; // cap stored output of one native tool call
const SETTLE_MS = 40; // MCP calls arriving together end one response together
const WATCH_MS = 30_000;
const IDLE_MS = 10 * 60_000; // close an idle thread's ACP process after 10 min; next turn resumes via session/load
const CANCEL_KILL_MS = 3_000; // if session/cancel doesn't settle a prompt promptly, recycle the process
const TERMINAL = new Set(["completed", "failed", "cancelled", "error"]);

const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const num = (...xs) => xs.find((x) => Number.isFinite(x)) ?? 0;

// ---- Usage normalization ----

// ACP session/prompt result.usage (see the header). `cost(tokens)`, when given, prices it; else it costs $0.
export const usageOfAcp = (u, contextUsed = 0, cost) => {
	if (!isObj(u)) return contextUsed > 0 ? { ...ZERO(), totalTokens: contextUsed } : undefined;
	const input = num(u.inputTokens, u.input_tokens, u.input);
	const cacheRead = num(u.cachedReadTokens, u.cache_read_tokens, u.cacheRead);
	const cacheWrite = num(u.cachedWriteTokens, u.cache_write_tokens, u.cacheWrite);
	const output = num(u.outputTokens, u.output_tokens, u.output);
	const reasoning = num(u.thoughtTokens, u.thinking_tokens, u.reasoning);
	const totalTokens = contextUsed > 0 ? contextUsed : num(u.totalTokens, u.total_tokens) || input + output + cacheRead + cacheWrite;
	return { ...ZERO(), input, output, cacheRead, cacheWrite, ...(reasoning ? { reasoning } : {}), totalTokens, cost: cost?.({ input, output, cacheRead, cacheWrite }) ?? ZERO().cost };
};

// Legacy stream-json usage parser (kept for recorded streams and tools reading old formats).
export const usageOf = (u) => {
	if (!isObj(u)) return undefined;
	const separate = Number.isFinite(u.cache_read_tokens) || Number.isFinite(u.cachedReadTokens);
	const cacheRead = num(u.cache_read_tokens, u.cachedReadTokens, u.cached_input_tokens, u.cache_read_input_tokens, u.cachedContentTokenCount, u.cached, u.cacheRead);
	const inputAll = num(u.input_tokens, u.inputTokens, u.prompt_tokens, u.promptTokenCount, u.input);
	const output = num(u.output_tokens, u.outputTokens, u.completion_tokens, u.candidatesTokenCount, u.output);
	const reasoning = num(u.thinking_tokens, u.thoughts_tokens, u.thoughtsTokenCount, u.thoughtTokens, u.reasoning_tokens, u.reasoning);
	const input = separate ? inputAll : Math.max(0, inputAll - cacheRead);
	const thoughtsApart = u.thinking_tokens !== undefined || u.thoughts_tokens !== undefined || u.thoughtsTokenCount !== undefined;
	const out = output + (thoughtsApart ? reasoning : 0);
	return { ...ZERO(), input, output: out, cacheRead, ...(reasoning ? { reasoning } : {}), totalTokens: num(u.total_tokens, u.totalTokens, u.totalTokenCount) || input + out + cacheRead };
};

// ---- Tool identification & output extraction (ACP session/update) ----

// Tools of Log's own MCP server are already recorded by pi-durable's ToolTask when the shim bridges them; everything
// else is the CLI's own (native) tool.
export const isHostMcpTool = (name, args) => {
	const n = String(name ?? "");
	if (n.startsWith(`mcp_${PLUGIN}_`) || n.startsWith(`mcp_${PLUGIN}_${SERVER}_`)) return true;
	if (n === "call_mcp_tool") {
		const srv = String(args?.ServerName ?? "");
		return srv === PLUGIN || srv === `${PLUGIN}_${SERVER}`;
	}
	return false;
};
export const isLogMcpTool = isHostMcpTool;

export const extractToolOutput = (u) => {
	if (!isObj(u)) return "";
	let out = "";
	if (typeof u.rawOutput === "string") out = u.rawOutput;
	else if (isObj(u.rawOutput)) {
		if (typeof u.rawOutput.output === "string") out = u.rawOutput.output;
		else if (typeof u.rawOutput.text === "string") out = u.rawOutput.text;
		else if (typeof u.rawOutput.content === "string") out = u.rawOutput.content;
		else out = JSON.stringify(u.rawOutput);
	} else if (Array.isArray(u.content)) {
		out = u.content.map((c) => c?.content?.text ?? c?.text ?? "").filter(Boolean).join("\n");
	} else if (u.rawOutput !== undefined) {
		out = String(u.rawOutput);
	}
	return out.length > OWN_OUTPUT_MAX ? `${out.slice(0, OWN_OUTPUT_MAX)}\n[… ${out.length - OWN_OUTPUT_MAX} more characters]` : out;
};

// ---- Prompts ----

const contentText = (content) =>
	typeof content === "string" ? content : (content ?? []).map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join("\n");

// The thread's system instructions as the model would see them: the leading system message and every later one,
// sections replaced by name, extra content appended; and the tools offered, folded the same way.
export const systemOf = (messages) => {
	const heads = [];
	const sections = new Map();
	const tools = new Map();
	for (const m of messages) {
		if (m.role !== "system") continue;
		const t = contentText(m.content).trim();
		if (t) heads.push(t);
		for (const [k, v] of Object.entries(m.sections ?? {})) v === null ? sections.delete(k) : sections.set(k, v);
		for (const r of m.toolsRemoved ?? []) tools.delete(r.name);
		for (const d of m.toolsAdded ?? []) tools.set(d.name, d);
	}
	const parts = [["head", heads[0] ?? ""], ...sections.entries(), ["more", heads.slice(1).join("\n\n")]].filter(([, v]) => v);
	return { text: parts.map(([, v]) => v).join("\n\n"), tools: [...tools.values()], parts };
};

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[… ${s.length - n} more characters]` : s);
const bytes = (s) => Buffer.byteLength(s, "utf8");
// The start of s within n bytes, never splitting a character.
const clipBytes = (s, n) => {
	if (bytes(s) <= n) return s;
	const cut = Buffer.from(s, "utf8").subarray(0, Math.max(0, n)).toString("utf8").replace(/�+$/, "");
	return `${cut}\n[… ${s.length - cut.length} more characters]`;
};
const callLine = (c) => {
	const a = c.arguments ?? {};
	const what = String(a.command ?? a.CommandLine ?? a.path ?? a.Path ?? a.query ?? a.code ?? JSON.stringify(a)).split("\n").find((l) => l.trim()) ?? "";
	return `[called ${c.name}: ${clip(what, 200)}]`;
};
// A user message whose turn was cut before it finished (pi-durable leaves the aborted answer out of the context, so
// the message comes back with the next one): still shown to the CLI, but as stopped, never as a live request (after
// Claude Code's "[Request interrupted by user]" and pi's stopReason "aborted").
export const CUT_MARKS = {
	stopped: "[stopped by the user before it finished; do not act on it unless asked again]",
	restart: "[cut off by a server restart before it finished; do not act on it unless asked again]",
};
// `self`: the harness's provider id; its own earlier answers are "you", every other model's are named. `cut`: the
// message's turn was cut (a CUT_MARKS key).
export const renderMessage = (m, self, cut) => {
	if (m.role === "user") return `<message from="user">\n${cut ? `${CUT_MARKS[cut] ?? CUT_MARKS.stopped}\n` : ""}${contentText(m.content)}\n</message>`;
	if (m.role === "assistant") {
		const parts = (m.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : c.type === "toolCall" ? [callLine(c)] : []));
		const who = self !== undefined && m.provider === self ? "you" : `assistant (${m.model})`;
		return `<message from="${who}">\n${parts.join("\n") || (m.stopReason === "error" ? `[failed: ${m.errorMessage ?? "error"}]` : "")}\n</message>`;
	}
	if (m.role === "toolResult") return `<tool-result tool="${m.toolName}"${m.isError ? ' error="true"' : ""}>\n${clip(contentText(m.content), RESULT_MAX)}\n</tool-result>`;
	return "";
};
const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
export const systemDigests = (parts) => Object.fromEntries(parts.map(([k, v]) => [k, digest(v)]));
// What changed in the system instructions since a session was given the parts digested in `given`: the changed parts
// whole, and the names of those gone. "" when nothing did.
export const systemUpdate = (parts, given) => {
	const changed = parts.filter(([k, v]) => given[k] !== digest(v)).map(([k, v]) => `<part name="${k}">\n${v}\n</part>`);
	const gone = Object.keys(given).filter((k) => !parts.some(([n]) => n === k)).map((k) => `<part name="${k}" removed="true"/>`);
	return [...changed, ...gone].join("\n\n");
};
// The user prompt: optional system block (or update), plus `messages` (new ones on resume, or rebuilt history on a
// fresh session), newest kept within max UTF-8 bytes. When the system instructions went into session/new's _meta, pass
// `system: "", update: true` so the whole budget goes to the conversation. `cut`: { [user message timestamp]: why } of
// messages whose turn was cut; such a message is marked as stopped only when a newer user message follows it and no
// answer does (a steer's cut answer stays in the context; a retry or a restart's resume of the last message is live).
export const buildPrompt = ({ system, messages, resumed, update = false, max = DEFAULT_PROMPT_MAX, self, cut = {} }) => {
	const sys = system ? clipBytes(system, Math.floor(max / 2)) : "";
	const block = !update
		? sys
			? `<system>\n${sys}\n</system>\n\n`
			: ""
		: sys
			? `<system-update>\nThese parts of your system instructions changed since your last turn; each replaces its earlier version.\n\n${sys}\n</system-update>\n\n`
			: "";
	const head = `${block}${resumed ? "Messages since your last turn in this conversation:" : "The conversation so far (you are the assistant; answer its last message):"}\n\n`;
	const shown = messages.filter((m) => m.role !== "system");
	const parts = shown.map((m, i) => renderMessage(m, self, m.role === "user" && shown[i + 1]?.role !== "assistant" && shown.slice(i + 1).some((n) => n.role === "user") ? cut[m.timestamp] : undefined)).filter(Boolean);
	const room = max - 100;
	let size = bytes(head);
	let i = parts.length;
	while (i > 0 && size + bytes(parts[i - 1]) + 2 <= room) size += bytes(parts[--i]) + 2;
	if (i === parts.length && parts.length) parts[--i] = clipBytes(parts.at(-1), room - size - 200);
	const kept = parts.slice(i);
	return `${head}${i > 0 ? `[${i} earlier messages left out to fit]\n\n` : ""}${kept.join("\n\n")}`;
};

// How a compaction entry begins as the thread's user message: pi-durable wraps the hook's text (compaction.mjs) in
// its harness/compaction.js SUMMARY_PREFIX, "The conversation history before this point was compacted into the
// following summary:\n\n<summary>\n", the same for log's fixed text as for any other. Match its stable start.
const SUMMARY = "The conversation history before this point was compacted";
// The newest answer of this harness (`self`) carrying its session id, and what came after it. None after a compaction
// that postdates the session's start, or past RESUME_MAX.
export const resumePoint = (messages, started, self) => {
	let compactedAt = 0;
	for (const m of messages) if (m.role === "user" && contentText(m.content).startsWith(SUMMARY)) compactedAt = Math.max(compactedAt, m.timestamp ?? 0);
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "assistant" && m.provider === self && m.responseId) {
			const began = started?.(m.responseId) ?? m.timestamp ?? Infinity;
			return began < compactedAt || (m.usage?.totalTokens ?? 0) > RESUME_MAX ? undefined : { conversation: m.responseId, after: messages.slice(i + 1) };
		}
	}
	return undefined;
};

// A tool's JSON schema as the Gemini API accepts it (and every stricter validator): a `required` name its `properties`
// does not declare fails the whole request (Error 400 "requires unspecified property"), so such names are dropped.
export const strictSchema = (s) => {
	if (Array.isArray(s)) return s.map(strictSchema);
	if (!s || typeof s !== "object") return s;
	const o = {};
	for (const [k, v] of Object.entries(s)) {
		if (k === "properties" && v && typeof v === "object") o[k] = Object.fromEntries(Object.entries(v).map(([n, p]) => [n, strictSchema(p)]));
		else o[k] = ["enum", "required", "default", "const", "examples"].includes(k) ? v : strictSchema(v);
	}
	if (Array.isArray(o.required)) {
		const req = o.required.filter((n) => o.properties && Object.hasOwn(o.properties, n));
		if (req.length) o.required = req;
		else delete o.required;
	}
	return o;
};

// The turn's telemetry parent, made durable: a context extracted from the injected carrier starts spans on the turn's
// exact trace even after the generation phase that passed it has settled (a settled span's own startSpan goes inert).
export const captureTelemetry = (tel) => {
	if (!tel) return undefined;
	const carrier = tel.propagation?.inject?.(tel);
	return carrier ? tel.propagation.extract(carrier) : tel;
};

// ---- Persistent ACP client per thread ----

class AcpConn {
	constructor({ bin, args, cwd, env, onPermission, onUpdate, onExit }) {
		this.bin = bin;
		this.name = basename(bin);
		this.cwd = cwd;
		this.env = env;
		this.onPermission = onPermission;
		this.onUpdate = onUpdate;
		this.onExit = onExit;
		this.id = 0;
		this.pending = new Map();
		this.stderr = "";
		this.exited = undefined;
		this.sessionId = undefined;
		this.config = {}; // configId -> value last set by session/set_config_option
		this.toolsKey = "";
		this.runKey = "";
		this.idleTimer = undefined;
		this.activeTurn = undefined;
		this.promptPromise = undefined;
		this.proc = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		let rest = "";
		this.proc.stdout.setEncoding("utf8");
		this.proc.stdout.on("data", (d) => {
			rest += d;
			let nl;
			while ((nl = rest.indexOf("\n")) >= 0) {
				const line = rest.slice(0, nl).trim();
				rest = rest.slice(nl + 1);
				if (line) this.handleLine(line);
			}
		});
		this.proc.stderr.setEncoding("utf8");
		this.proc.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-4000)));
		this.proc.on("error", (e) => {
			this.stderr += `\n${e.message}`;
			this.failAll({ code: -1, signal: null, spawnError: e.message });
		});
		this.proc.on("close", (code, signal) => {
			if (rest.trim()) this.handleLine(rest.trim());
			this.failAll({ code, signal });
		});
	}
	send(msg) {
		if (this.exited || this.proc.stdin.destroyed) return false;
		try {
			this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
			return true;
		} catch {
			return false;
		}
	}
	call(method, params) {
		if (this.exited) return Promise.reject(new Error(`${this.name} already exited (${this.exited.spawnError ?? this.exited.signal ?? this.exited.code})`));
		const id = ++this.id;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, method });
			if (!this.send({ jsonrpc: "2.0", id, method, params })) {
				this.pending.delete(id);
				reject(new Error(`could not write to ${this.name}'s stdin`));
			}
		});
	}
	notify(method, params) {
		this.send({ jsonrpc: "2.0", method, params });
	}
	handleLine(line) {
		let m;
		try {
			m = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObj(m)) return;
		if (m.id !== undefined && m.method === undefined) {
			const p = this.pending.get(m.id);
			if (!p) return;
			this.pending.delete(m.id);
			if (m.error) p.reject(Object.assign(new Error(m.error.message ?? JSON.stringify(m.error)), { rpcError: m.error }));
			else p.resolve(m.result);
			return;
		}
		if (m.method === "session/request_permission") {
			const opts = Array.isArray(m.params?.options) ? m.params.options : [];
			const pick =
				this.onPermission?.(m.params) ??
				opts.find((o) => /allow/i.test(o.kind ?? "") && /once/i.test(o.kind ?? "")) ??
				opts.find((o) => /allow/i.test(o.kind ?? "")) ??
				opts[0];
			this.send({
				jsonrpc: "2.0",
				id: m.id,
				result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } },
			});
			return;
		}
		if (m.method === "session/update") {
			// History replayed during session/load is ignored: activeTurn is set only while session/prompt runs.
			if (this.activeTurn && (!m.params?.sessionId || m.params.sessionId === this.sessionId)) {
				this.onUpdate?.(this.activeTurn, m.params?.update);
			}
			return;
		}
		if (m.id !== undefined && m.method) {
			this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `unsupported client method: ${m.method}` } });
		}
	}
	failAll(info) {
		if (this.exited) return;
		this.exited = info;
		clearTimeout(this.idleTimer);
		const why = info.spawnError ? `could not start ${this.name} (${info.spawnError})` : `${this.name} exited (${info.signal ? `signal ${info.signal}` : `exit code ${info.code}`})`;
		const err = Object.assign(new Error(why), { exitInfo: info });
		for (const p of this.pending.values()) p.reject(err);
		this.pending.clear();
		this.onExit?.(this, info);
	}
	kill() {
		clearTimeout(this.idleTimer);
		if (!this.exited) {
			try {
				this.proc.stdin.end();
			} catch {}
			try {
				this.proc.kill("SIGTERM");
			} catch {}
		}
	}
}

// ---- Turns ----

class Turn {
	constructor(p) {
		Object.assign(this, p);
		this.startedAt = Date.now();
		this.buffer = []; // normalized chunks/events for the current response
		this.calls = []; // MCP calls from the shim: { id, name, args, resolve }
		this.waiting = new Map(); // toolCall id -> MCP resolve awaiting pi-durable's ToolTask result
		this.activeOwn = new Map(); // ACP toolCallId -> { id, name, args, startedAt, spanRef?, finishSpan? }
		this.listener = undefined;
		this.done = undefined; // { ok, stopReason?, usage?, error?, exitInfo? }
		this.produced = false;
		this.texted = false;
		this.worked = false;
		this.context = 0; // latest usage_update.used
		this.resultUsage = undefined;
		this.cancelled = false;
	}
	push(ev) {
		if (ev) this.buffer.push(ev);
		this.listener?.();
	}
}

// preset: { id, providerId, providerName, label, api, model (pi-ai model definition), alias?, capabilities?,
//   hostTools, dirName, legacyEnv?, authName?, shim?, mcpConfigFile?(home),
//   resolveRun(home, env) -> { bin, args?, modelId, configOptions?, meta? },
//   sessionNewMeta?(systemAppend, run) -> session/new _meta, priceUsage?(rawUsage, contextUsed, run) -> usage,
//   billing?(info, home) -> { kind, label? }, describe?(model, home), canResume?(known, run), saveKnown?(base, run) }
// opts: { home, bin?, mcpUrl?, mcpTokenFile?, node?, shim?, idleMs?, log?, isRunning?(thread), env?, onPermission?, promptMax? }.
// The payload from onPayload carries `thread` and `run` (pi.live's run.first, harness.mjs), which a Turn keeps.
export const createAcpAdapter = (
	preset,
	{ home, bin, mcpUrl, mcpTokenFile, node, shim, idleMs = IDLE_MS, log = (s) => console.log(s), isRunning, env = process.env, onPermission, promptMax = DEFAULT_PROMPT_MAX } = {},
) => {
	const { id: harnessId, providerId, label = preset.id, api } = preset;
	const capabilities = { ...ACP_CAPABILITIES, ...preset.capabilities };
	const hostTools = preset.hostTools ?? [];
	const self = providerId;
	const model = { ...preset.model, api, provider: providerId };
	const turns = new Map();
	const sessions = new Map(); // thread -> warm AcpConn
	const threadTools = new Map(); // thread -> latest tool definitions for tools/list
	const baseDir = join(home, preset.dirName ?? String(harnessId).replace(/[^\w.-]/g, "_"));
	const threadDir = (thread) => join(baseDir, String(thread).replace(/[^\w.-]/g, "_"));
	const marker = (thread) => join(threadDir(thread), "turn.json");
	const givenFile = (thread) => join(threadDir(thread), "system.json");
	const spoolFile = (thread) => join(threadDir(thread), "own.jsonl");
	// cut.json: { [timestamp]: "stopped" | "restart" } of user messages whose turn was cut (R2), newest CUT_KEEP kept.
	const cutFile = (thread) => join(threadDir(thread), "cut.json");
	const CUT_KEEP = 200;
	const readCut = (thread) => {
		try {
			const c = JSON.parse(readFileSync(cutFile(thread), "utf8"));
			return isObj(c) ? c : {};
		} catch {
			return {};
		}
	};
	const markCut = (thread, asked, why) => {
		if (!asked?.length) return;
		try {
			const c = readCut(thread);
			for (const ts of asked) c[ts] ??= why;
			const kept = Object.entries(c).sort(([a], [b]) => Number(a) - Number(b)).slice(-CUT_KEEP);
			writeFileSync(cutFile(thread), JSON.stringify(Object.fromEntries(kept)));
		} catch {}
	};
	const known = (thread, conversation) => {
		try {
			const g = JSON.parse(readFileSync(givenFile(thread), "utf8"));
			return g.conversation === conversation ? g : undefined;
		} catch {
			return undefined;
		}
	};
	const givenTo = (thread, conversation) => {
		const g = known(thread, conversation);
		return g?.parts && typeof g.parts === "object" ? g.parts : undefined;
	};
	const clearMarker = (thread) => {
		try {
			rmSync(marker(thread), { force: true });
		} catch {}
	};
	const resolveRun = () => {
		const r = preset.resolveRun(home, env);
		return { args: ["acp"], configOptions: {}, meta: {}, ...r, bin: bin ?? r.bin };
	};
	const runKey = (run) => JSON.stringify([run.bin, run.args]);
	const priceUsage = (raw, contextUsed, run) => (preset.priceUsage ? preset.priceUsage(raw, contextUsed, run) : usageOfAcp(raw, contextUsed));

	// The MCP server entry for session/new and session/load. Both env sets when the preset keeps legacy names.
	const mcpEnv = (thread, base) => {
		const e = { LOG_MCP_HARNESS: harnessId, LOG_MCP_HOME: baseDir, ...base, LOG_MCP_THREAD: String(thread), LOG_MCP_TURN: "" };
		if (preset.legacyEnv) {
			for (const k of ["URL", "TOKEN_FILE", "HOME", "THREAD", "TURN"]) if (e[`LOG_MCP_${k}`] !== undefined) e[`LOG_AGY_${k}`] ??= e[`LOG_MCP_${k}`];
		}
		return e;
	};
	const mcpServersFor = (thread, tools) => {
		if (!tools.length) return [];
		let command = node ?? process.execPath;
		let args = [shim ?? preset.shim ?? join(import.meta.dirname, "mcp-shim.mjs")];
		let base = {};
		if (mcpUrl && mcpTokenFile) base = { LOG_MCP_URL: mcpUrl, LOG_MCP_TOKEN_FILE: mcpTokenFile };
		else if (preset.mcpConfigFile) {
			try {
				const cfg = JSON.parse(readFileSync(preset.mcpConfigFile(home), "utf8"))?.mcpServers?.[SERVER];
				if (cfg?.command) command = cfg.command;
				if (Array.isArray(cfg?.args)) args = cfg.args;
				if (isObj(cfg?.env)) base = { ...cfg.env };
			} catch {}
		}
		const e = mcpEnv(thread, base);
		return [{ name: PLUGIN, command, args, env: Object.entries(e).map(([k, v]) => ({ name: k, value: String(v) })) }];
	};

	// ---- Native tool spans ----

	const openSpan = (turn, rec) => {
		if (!turn.telemetry || rec.spanRef) return;
		void turn.telemetry
			.startSpan(
				{ name: "log.harness.tool", attributes: { "harness.id": harnessId, "tool.name": rec.name, "tool.call_id": rec.id, "tool.source": "native" } },
				(span) => {
					rec.spanRef = span;
					return new Promise((r) => (rec.finishSpan = r));
				},
			)
			.catch(() => {});
	};
	const closeSpan = (rec, isError) => {
		if (!rec.spanRef || rec.spanClosed) return;
		rec.spanClosed = true;
		rec.spanRef.setAttributes({ outcome: isError ? "error" : "done", ...(rec.name ? { "tool.name": rec.name } : {}) });
		if (isError) rec.spanRef.setStatus({ status: "error", error: { name: "tool_error", message: `${rec.name || "tool"} failed` } });
		rec.finishSpan?.();
	};
	const newOwn = (turn, name, args) => {
		const rec = { id: `${self}_${randomBytes(6).toString("hex")}`, name, args, startedAt: Date.now() };
		openSpan(turn, rec);
		spool(turn, { k: "start", id: rec.id, name, args, startedAt: rec.startedAt });
		return rec;
	};

	// The native-tool spool: { k: "start", id, name, args, startedAt } when a call starts, { k: "end", id, name, args,
	// output, isError, startedAt, endedAt, durationMs } when it ends. Durable at once; afterResponse drains it.
	const spool = (turn, rec) => {
		if (turn.oneshot) return;
		try {
			appendFileSync(spoolFile(turn.thread), `${JSON.stringify(rec)}\n`);
		} catch (e) {
			log(`log: ${label} (thread ${turn.thread}): native tool not spooled (${e.message})`);
		}
	};
	const spoolEnd = (turn, rec, output, isError, endedAt = Date.now()) =>
		spool(turn, { k: "end", id: rec.id, name: rec.name, args: rec.args, output, isError, startedAt: rec.startedAt, endedAt, durationMs: Math.max(0, endedAt - rec.startedAt) });

	// A response ending in an error or abort: the calls still running are recorded as interrupted.
	const stashOwnTools = (turn, { flushIncomplete = false } = {}) => {
		if (!flushIncomplete || !turn.activeOwn.size) return;
		const now = Date.now();
		for (const rec of turn.activeOwn.values()) {
			closeSpan(rec, true);
			spoolEnd(turn, rec, "(interrupted before completion)", true, now);
		}
		turn.activeOwn.clear();
	};

	// The finished calls in the spool, in the order they ended. A started call with no end is still running when its
	// thread's live turn has it; otherwise its turn was cut (a restart) and it is recorded as interrupted.
	const drainOwnTools = (thread) => {
		const file = spoolFile(thread);
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return [];
		}
		const recs = text.split("\n").flatMap((l) => {
			try {
				return l.trim() ? [JSON.parse(l)] : [];
			} catch {
				return [];
			}
		});
		const ended = new Set(recs.filter((r) => r.k === "end").map((r) => r.id));
		const running = new Set([...(turns.get(String(thread))?.activeOwn.values() ?? [])].map((r) => r.id));
		const out = recs.filter((r) => r.k === "end").map(({ k, ...t }) => t);
		const keep = [];
		const now = Date.now();
		for (const r of recs) {
			if (r.k !== "start" || ended.has(r.id)) continue;
			if (running.has(r.id)) keep.push(r);
			else out.push({ id: r.id, name: r.name, args: r.args, output: "(interrupted before completion: its turn was cut off)", isError: true, startedAt: r.startedAt, endedAt: now, durationMs: Math.max(0, now - r.startedAt) });
		}
		try {
			if (keep.length) writeFileSync(file, keep.map((r) => `${JSON.stringify(r)}\n`).join(""));
			else rmSync(file, { force: true });
		} catch {}
		return out;
	};

	const dropSession = (thread, conn) => {
		if (!conn) return;
		clearTimeout(conn.idleTimer);
		if (sessions.get(thread) === conn) sessions.delete(thread);
		conn.kill();
	};

	const armIdle = (thread, conn) => {
		clearTimeout(conn.idleTimer);
		if (idleMs <= 0 || !conn || conn.exited) return;
		conn.idleTimer = setTimeout(() => {
			if (conn.activeTurn || sessions.get(thread) !== conn) return;
			const sid = conn.sessionId;
			sessions.delete(thread);
			if (sid) conn.call("session/close", { sessionId: sid }).catch(() => {}).finally(() => conn.kill());
			else conn.kill();
		}, idleMs);
		conn.idleTimer.unref?.();
	};

	const end = (turn, why, { killConn = false } = {}) => {
		if (turns.get(turn.thread) === turn) turns.delete(turn.thread);
		if (!turn.oneshot) clearMarker(turn.thread);
		for (const rec of turn.activeOwn.values()) closeSpan(rec, true);
		for (const c of turn.calls) c.resolve({ isError: true, content: [{ type: "text", text: `${label}'s turn ended (${why})` }] });
		for (const r of turn.waiting.values()) r({ isError: true, content: [{ type: "text", text: `${label}'s turn ended (${why})` }] });
		turn.calls = [];
		turn.waiting.clear();
		const conn = turn.conn;
		if (conn) {
			if (conn.activeTurn === turn) conn.activeTurn = undefined;
			if (turn.oneshot) {
				const sid = conn.sessionId;
				if (sid && !conn.exited) conn.call("session/close", { sessionId: sid }).catch(() => {}).finally(() => conn.kill());
				else conn.kill();
			} else if (killConn || conn.exited) {
				dropSession(turn.thread, conn);
			} else {
				armIdle(turn.thread, conn);
			}
		}
	};

	// Stop/steer of a turn: session/cancel, and the process is recycled only if that prompt is still unsettled after
	// CANCEL_KILL_MS. By then the next turn (a steer starts one at once) may have its own prompt pending on this warm
	// conn, and that one must not be killed.
	const cancelTurn = (turn, why) => {
		turn.cancelled = true;
		if (!turn.oneshot) markCut(turn.thread, turn.asked, "stopped");
		const conn = turn.conn;
		if (conn && !conn.exited && conn.sessionId) {
			conn.notify("session/cancel", { sessionId: conn.sessionId });
			const cancelled = conn.promptPromise;
			const killer = setTimeout(() => {
				if (cancelled && conn.promptPromise === cancelled) dropSession(turn.thread, conn);
			}, CANCEL_KILL_MS);
			killer.unref?.();
		}
		end(turn, why);
	};

	const handleUpdate = (turn, u) => {
		if (!isObj(u)) return;
		const kind = u.sessionUpdate;
		if (kind === "agent_message_chunk") {
			const text = typeof u.content?.text === "string" ? u.content.text : "";
			if (text) turn.push({ kind: "text", text });
		} else if (kind === "usage_update") {
			if (Number.isFinite(u.used) && u.used > 0) turn.context = u.used;
		} else if (kind === "tool_call") {
			const name = String(u.name ?? "");
			const args = isObj(u.rawInput) ? u.rawInput : isObj(u.args) ? u.args : {};
			turn.worked = true;
			if (!isHostMcpTool(name, args) && u.toolCallId && !turn.activeOwn.has(u.toolCallId)) turn.activeOwn.set(u.toolCallId, newOwn(turn, name, args));
		} else if (kind === "tool_call_update") {
			const name = String(u.name ?? "");
			const args = isObj(u.rawInput) ? u.rawInput : isObj(u.args) ? u.args : {};
			if (isHostMcpTool(name, args)) return;
			const status = String(u.status ?? "");
			let rec = u.toolCallId ? turn.activeOwn.get(u.toolCallId) : undefined;
			if (!rec && u.toolCallId && name) {
				rec = newOwn(turn, name, args);
				turn.activeOwn.set(u.toolCallId, rec);
			}
			if (rec && Object.keys(args).length) rec.args = args;
			if (rec && TERMINAL.has(status)) {
				turn.activeOwn.delete(u.toolCallId);
				const output = extractToolOutput(u);
				const exitCode = isObj(u.rawOutput) && typeof u.rawOutput.exit_code === "number" ? u.rawOutput.exit_code : undefined;
				const isError = status !== "completed" || (exitCode !== undefined && exitCode !== 0) || u.rawOutput?.isError === true;
				closeSpan(rec, isError);
				spoolEnd(turn, rec, output, isError);
			}
		}
	};

	const spawnConn = (thread, dir, run) => {
		const childEnv = { ...env, LOG_MCP_THREAD: String(thread), LOG_MCP_HARNESS: harnessId };
		delete childEnv.LOG_MCP_TURN;
		if (preset.legacyEnv) {
			childEnv.LOG_AGY_THREAD = String(thread);
			delete childEnv.LOG_AGY_TURN;
		}
		return new AcpConn({
			bin: run.bin,
			args: run.args,
			cwd: dir,
			env: childEnv,
			onPermission,
			onUpdate: handleUpdate,
			onExit: (c, info) => {
				if (sessions.get(thread) === c) sessions.delete(thread);
				const t = c.activeTurn;
				if (t && !t.done) {
					t.done = { ok: false, exitInfo: info, stderr: c.stderr };
					t.push();
				}
			},
		});
	};

	// The preset's session config (e.g. model, then thought_level): each option is set when it differs from the last.
	const ensureConfig = async (conn, options) => {
		for (const [configId, value] of Object.entries(options ?? {})) {
			if (value === undefined || conn.config[configId] === value) continue;
			await conn.call("session/set_config_option", { sessionId: conn.sessionId, configId, value }).catch(() => {});
			conn.config[configId] = value;
		}
	};

	// Start or reuse an ACP session for `turn`, then send `session/prompt`.
	const runPrompt = async (turn, { prompt, resume, systemAppend, tools }) => {
		const run = turn.run;
		turn.modelId = run.modelId ?? model.id;
		turn.resume = resume;
		const toolsKey = [...tools].sort().join(",");
		const mcpServers = mcpServersFor(turn.thread, tools);
		let conn = !turn.oneshot ? sessions.get(turn.thread) : undefined;
		const canReuse = conn && !conn.exited && resume && conn.sessionId === resume && conn.toolsKey === toolsKey && conn.runKey === runKey(run);
		try {
			if (canReuse) {
				clearTimeout(conn.idleTimer);
				if (conn.promptPromise) {
					const settled = await Promise.race([
						conn.promptPromise.then(() => true, () => true),
						new Promise((r) => setTimeout(() => r(false), CANCEL_KILL_MS)),
					]);
					if (!settled || conn.exited) {
						dropSession(turn.thread, conn);
						conn = undefined;
					}
				}
			}
			if (canReuse && conn && !conn.exited) {
				turn.conn = conn;
				turn.conversation = conn.sessionId;
				await ensureConfig(conn, run.configOptions);
			} else {
				if (conn && !turn.oneshot) dropSession(turn.thread, conn);
				conn = spawnConn(turn.thread, turn.dir, run);
				conn.runKey = runKey(run);
				turn.conn = conn;
				if (!turn.oneshot) sessions.set(turn.thread, conn);
				await conn.call("initialize", {
					protocolVersion: 1,
					clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					clientInfo: { name: "log", version: "1.0.0" },
				});
				if (resume) {
					await conn.call("session/load", { sessionId: resume, cwd: turn.dir, mcpServers });
					conn.sessionId = resume;
				} else {
					const meta = systemAppend && preset.sessionNewMeta ? preset.sessionNewMeta(systemAppend, run) : undefined;
					const created = await conn.call("session/new", { cwd: turn.dir, mcpServers, ...(meta ? { _meta: meta } : {}) });
					conn.sessionId = created?.sessionId;
					if (!conn.sessionId) throw new Error(`${conn.name} session/new returned no sessionId`);
				}
				conn.toolsKey = toolsKey;
				turn.conversation = conn.sessionId;
				await ensureConfig(conn, run.configOptions);
			}
			if (turn.cancelled) return;
			// activeTurn only after session/load has finished, so replayed history is never emitted.
			conn.activeTurn = turn;
			const p = conn.call("session/prompt", { sessionId: conn.sessionId, prompt: [{ type: "text", text: prompt }] });
			conn.promptPromise = p;
			let res;
			try {
				res = await p;
			} finally {
				if (conn.promptPromise === p) conn.promptPromise = undefined;
			}
			if (turn.cancelled) return;
			if (res?.usage) turn.resultUsage = priceUsage(res.usage, turn.context, run);
			else if (turn.context > 0) turn.resultUsage = usageOfAcp(undefined, turn.context);
			const sr = String(res?.stopReason ?? "end_turn");
			if (sr === "cancelled") turn.done = { ok: false, cancelled: true, error: "Request was aborted" };
			else if (sr === "end_turn" || sr === "max_tokens" || sr === "stop") turn.done = { ok: true, stopReason: sr === "max_tokens" ? "length" : "stop" };
			else turn.done = { ok: false, error: `${conn.name} ended with stopReason ${sr}` };
			turn.push();
		} catch (e) {
			if (turn.cancelled || turn.done) return;
			turn.done = { ok: false, error: e?.message ?? String(e), exitInfo: e?.exitInfo, stderr: conn?.stderr ?? "" };
			turn.push();
		}
	};

	// Read the turn's updates into one assistant response until an MCP tool call, end_turn, error, or abort.
	const respond = (turn, out, signal, retryFresh) => {
		const message = { role: "assistant", content: [], api, provider: providerId, model: model.id, responseModel: turn.modelId, usage: ZERO(), stopReason: "stop", timestamp: Date.now() };
		if (turn.conversation && !turn.oneshot) message.responseId = turn.conversation;
		let started = false;
		let textIndex = -1;
		let settle;
		const start = () => {
			if (!started) out.push({ type: "start", partial: message }), (started = true);
		};
		const remember = () => {
			if (turn.oneshot || !turn.worked || !turn.conversation || !turn.given || turn.remembered) return;
			turn.remembered = true;
			try {
				const startedAt = known(turn.thread, turn.conversation)?.startedAt ?? turn.startedAt;
				const base = { conversation: turn.conversation, startedAt, parts: turn.given };
				writeFileSync(givenFile(turn.thread), JSON.stringify(preset.saveKnown ? preset.saveKnown(base, turn.run) : base));
			} catch {}
		};
		const takeUsage = (final) => {
			if (final && turn.resultUsage) message.usage = turn.resultUsage;
			else if (turn.context > 0) message.usage = { ...ZERO(), totalTokens: turn.context };
		};
		const finish = (stopReason, errorMessage) => {
			turn.listener = undefined;
			signal?.removeEventListener("abort", onAbort);
			clearTimeout(settle);
			stashOwnTools(turn, { flushIncomplete: stopReason === "error" || stopReason === "aborted" });
			start();
			if (textIndex >= 0) out.push({ type: "text_end", contentIndex: textIndex, content: message.content[textIndex].text, partial: message });
			message.stopReason = stopReason;
			message.responseModel = turn.modelId;
			takeUsage(stopReason === "stop" || stopReason === "length");
			remember();
			if (turn.conversation && !turn.oneshot) message.responseId = turn.conversation;
			if (errorMessage) message.errorMessage = errorMessage;
			if (stopReason === "error" || stopReason === "aborted") out.push({ type: "error", reason: stopReason, error: message });
			else out.push({ type: "done", reason: stopReason, message });
			out.end(message);
		};
		const onAbort = () => {
			cancelTurn(turn, "stopped");
			finish("aborted", "Request was aborted");
		};
		const giveCalls = () => {
			start();
			const calls = turn.calls.splice(0);
			if (textIndex >= 0) out.push({ type: "text_end", contentIndex: textIndex, content: message.content[textIndex].text, partial: message }), (textIndex = -1);
			for (const c of calls) {
				const block = { type: "toolCall", id: c.id, name: c.name, arguments: c.args };
				message.content.push(block);
				const i = message.content.length - 1;
				out.push({ type: "toolcall_start", contentIndex: i, partial: message });
				out.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: message });
				turn.waiting.set(c.id, c.resolve);
			}
			turn.produced = true;
			turn.worked = true;
			drain();
			if (textIndex >= 0) out.push({ type: "text_end", contentIndex: textIndex, content: message.content[textIndex].text, partial: message }), (textIndex = -1);
			turn.listener = undefined;
			signal?.removeEventListener("abort", onAbort);
			message.responseModel = turn.modelId;
			takeUsage(false);
			remember();
			if (turn.conversation && !turn.oneshot) message.responseId = turn.conversation;
			message.stopReason = "toolUse";
			out.push({ type: "done", reason: "toolUse", message });
			out.end(message);
		};
		const say = (text) => {
			start();
			turn.produced = true;
			turn.worked = true;
			turn.texted = true;
			if (textIndex < 0) {
				message.content.push({ type: "text", text: "" });
				textIndex = message.content.length - 1;
				out.push({ type: "text_start", contentIndex: textIndex, partial: message });
			}
			message.content[textIndex].text += text;
			out.push({ type: "text_delta", contentIndex: textIndex, delta: text, partial: message });
		};
		const drain = () => {
			while (turn.buffer.length) {
				const ev = turn.buffer.shift();
				if (ev.kind === "text" && ev.text) say(ev.text);
			}
		};
		const step = () => {
			drain();
			if (turn.calls.length) {
				clearTimeout(settle);
				settle = setTimeout(giveCalls, SETTLE_MS);
				return;
			}
			if (!turn.done) return;
			const d = turn.done;
			if (d.ok) {
				turn.worked = true;
				end(turn, "done");
				return finish(d.stopReason ?? "stop");
			}
			// A resumed session the CLI no longer has: retry once as a fresh session from the rebuilt context.
			if (turn.resume && !turn.produced && !turn.worked && retryFresh) {
				end(turn, "resume-failed", { killConn: true });
				turn.listener = undefined;
				signal?.removeEventListener("abort", onAbort);
				log(`log: ${label} (thread ${turn.thread}) could not resume ${turn.resume}; starting from a rebuilt context`);
				return retryFresh();
			}
			end(turn, "failed", { killConn: !d.cancelled });
			if (d.cancelled) return finish("aborted", "Request was aborted");
			const exitInfo = d.exitInfo;
			const proc = turn.conn?.name ?? basename(turn.run.bin);
			const why = exitInfo?.spawnError
				? `could not start ${proc} (${exitInfo.spawnError})`
				: exitInfo
					? `${proc} exited before finishing its turn (${exitInfo.signal ? `signal ${exitInfo.signal}` : `exit code ${exitInfo.code}`})`
					: (d.error ?? `${proc} turn failed`);
			const stderr = d.stderr?.trim();
			log(`log: ${label} (thread ${turn.thread}): ${why}${stderr ? `; stderr: ${stderr.split("\n").slice(-3).join(" | ")}` : ""}`);
			finish("error", `${label}: ${why}`);
		};
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		turn.listener = step;
		step();
	};

	const errorOut = (out, text) => {
		const m = { role: "assistant", content: [], api, provider: providerId, model: model.id, usage: ZERO(), stopReason: "error", errorMessage: text, timestamp: Date.now() };
		out.push({ type: "error", reason: "error", error: m });
		out.end(m);
	};

	const stream = (requestModel, context, options = {}) => {
		const out = createAssistantMessageEventStream();
		(async () => {
			const payload = await options.onPayload?.({ provider: providerId, model: requestModel.id }, requestModel);
			const thread = payload && typeof payload === "object" && payload.thread !== undefined ? String(payload.thread) : undefined;
			const runEntry = payload && typeof payload === "object" ? payload.run : undefined;
			const messages = context.messages;
			const telemetry = captureTelemetry(options.telemetry);
			let live = thread !== undefined ? turns.get(thread) : undefined;
			// A turn left waiting on Log's tools by a run that was stopped (pi never calls the provider again for it) is
			// never continued by a new run: that would fold the new message into the stopped prompt. Stop means stop.
			if (live && runEntry !== undefined && live.runEntry !== undefined && runEntry !== live.runEntry) {
				log(`log: ${label} (thread ${thread}): a new run found the turn of a stopped one; ending it`);
				markCut(thread, live.asked, "stopped");
				end(live, "stopped", { killConn: true });
				live = undefined;
			}
			if (live) {
				live.runEntry ??= runEntry;
				if (telemetry) live.telemetry = telemetry;
				const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
				const after = messages.slice(lastAssistant + 1);
				const steer = after.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n\n");
				const results = after.filter((m) => m.role === "toolResult" && live.waiting.has(m.toolCallId));
				results.forEach((r, i) => {
					const answer = live.waiting.get(r.toolCallId);
					live.waiting.delete(r.toolCallId);
					const content = (r.content ?? []).map((b) => (b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : { type: "text", text: b.text ?? "" }));
					if (steer && i === results.length - 1) content.push({ type: "text", text: `\n\n[The user, while this ran:]\n${steer}` });
					answer({ isError: !!r.isError, content });
				});
				return respond(live, out, options.signal);
			}
			const run = resolveRun();
			const dir = thread !== undefined ? threadDir(thread) : join(baseDir, "oneshot");
			mkdirSync(dir, { recursive: true });
			if (thread !== undefined && existsSync(marker(thread))) {
				let was = {};
				try {
					was = JSON.parse(readFileSync(marker(thread), "utf8"));
				} catch {}
				clearMarker(thread);
				markCut(thread, was.asked, "restart");
				const proc = basename(run.bin);
				const how = was.pid && was.pid !== process.pid ? "the server restarted" : `${proc} went away`;
				log(`log: ${label} (thread ${thread}): turn cut off (${how}); ended with an error`);
				return errorOut(out, `${label}: this turn was cut off because ${how} mid-turn (${proc} stopped). Nothing more will come from it; send a message to go on.`);
			}
			const sys = systemOf(messages);
			const offered = new Set(sys.tools.map((t) => t.name));
			const tools = thread === undefined ? [] : hostTools.filter((t) => offered.has(t));
			const toolDefs = sys.tools.filter((t) => tools.includes(t.name));
			if (thread !== undefined) threadTools.set(thread, toolDefs);
			let point = thread === undefined ? undefined : resumePoint(messages, (conversation) => known(thread, conversation)?.startedAt, self);
			// e.g. a conversation begun under another plan lives in another wrapper's home: start a new one.
			if (point && preset.canResume && !preset.canResume(known(thread, point.conversation), run)) point = undefined;
			const given = systemDigests(sys.parts);
			const metaSystem = !!preset.sessionNewMeta;
			// What this turn asks: the user messages after the last answer. Marked as stopped if the turn is cut (R2).
			const asked = messages.slice(messages.findLastIndex((m) => m.role === "assistant") + 1).filter((m) => m.role === "user" && Number.isFinite(m.timestamp)).map((m) => m.timestamp);
			const cut = thread === undefined ? {} : readCut(thread);
			const freshPrompt = () => buildPrompt({ system: metaSystem ? "" : sys.text, update: metaSystem, messages, resumed: false, self, max: promptMax, cut });
			const newTurn = () => {
				const t = new Turn({ thread: thread ?? "oneshot", oneshot: thread === undefined, dir, nonce: randomBytes(12).toString("hex"), tools: toolDefs, given, run, runEntry, asked, telemetry });
				if (thread !== undefined) {
					turns.set(thread, t);
					writeFileSync(marker(thread), JSON.stringify({ pid: process.pid, at: Date.now(), asked }));
				}
				return t;
			};
			const turn = newTurn();
			const fresh = () => {
				const t2 = newTurn();
				respond(t2, out, options.signal);
				runPrompt(t2, { prompt: freshPrompt(), systemAppend: sys.text, tools });
			};
			if (point) {
				const had = givenTo(thread, point.conversation);
				const system = had ? systemUpdate(sys.parts, had) : sys.text;
				respond(turn, out, options.signal, fresh);
				runPrompt(turn, { prompt: buildPrompt({ system, update: !!had, messages: point.after, resumed: true, self, max: promptMax, cut }), resume: point.conversation, tools });
			} else {
				respond(turn, out, options.signal);
				runPrompt(turn, { prompt: freshPrompt(), systemAppend: sys.text, tools });
			}
		})().catch((e) => errorOut(out, `${label}: ${e?.message ?? e}`));
		return out;
	};

	const provider = createProvider({
		id: providerId,
		name: preset.providerName ?? label,
		auth: { apiKey: { name: preset.authName ?? `${label} sign-in`, resolve: async () => ({ auth: {} }) } },
		models: [model],
		api: { stream, streamSimple: stream },
	});

	// An MCP request from the shim (POST /api/mcp): { harness?, thread, turn?, method, params }.
	const mcp = async ({ thread, turn: nonce, method, params } = {}) => {
		const key = String(thread);
		const turn = turns.get(key);
		if (method === "tools/list") {
			const list = turn?.tools ?? threadTools.get(key) ?? [];
			return { tools: list.map((t) => ({ name: t.name, description: t.description, inputSchema: strictSchema(t.parameters ?? { type: "object" }) })) };
		}
		if (method !== "tools/call") return { error: `unknown method ${method}` };
		if (!turn || (nonce && nonce !== turn.nonce)) return { isError: true, content: [{ type: "text", text: `No ${label} turn is running in this thread.` }] };
		const name = String(params?.name ?? "");
		if (!turn.tools.some((t) => t.name === name)) return { isError: true, content: [{ type: "text", text: `Tool ${name} is not available in this thread.` }] };
		return new Promise((resolve) => {
			turn.calls.push({ id: `${self}_${randomBytes(6).toString("hex")}`, name, args: params?.arguments ?? {}, resolve });
			turn.listener?.();
		});
	};

	// A turn left waiting on a tool after its run ended (Stop, a reset): stop it.
	const watch = isRunning
		? setInterval(async () => {
				for (const turn of [...turns.values()]) {
					if (turn.listener || turn.waiting.size === 0) continue;
					const running = await Promise.resolve(isRunning(turn.thread)).catch(() => true);
					if (!running) {
						log(`log: ${label} (thread ${turn.thread}): its run ended while it waited on a tool; stopping it`);
						end(turn, "the run ended", { killConn: true });
					}
				}
			}, WATCH_MS)
		: undefined;
	watch?.unref?.();
	const killAll = () => {
		for (const c of sessions.values()) c.kill();
		for (const t of turns.values()) t.conn?.kill();
	};
	process.on("exit", killAll);
	const close = () => {
		clearInterval(watch);
		process.off("exit", killAll);
		for (const t of [...turns.values()]) end(t, "closed", { killConn: true });
		for (const c of [...sessions.values()]) c.kill();
		sessions.clear();
	};
	return {
		id: harnessId,
		providerId,
		provider,
		model,
		models: [{ alias: preset.alias ?? label, provider: providerId, modelId: model.id }],
		capabilities,
		billing: (info) => preset.billing?.(info, home) ?? { kind: "metered" },
		describe: (m) => preset.describe?.(m, home) ?? `Model: ${label} (${m?.modelId ?? model.id}), run through an ACP agent CLI.`,
		midTurn: (thread) => turns.has(String(thread)),
		// Stop pressed (its run already aborted): a turn streaming now is ended by its signal; one waiting on Log's tools
		// between responses is not, so it is ended and the CLI cancelled here.
		stop: (thread) => {
			const t = turns.get(String(thread));
			if (!t || t.listener) return;
			log(`log: ${label} (thread ${t.thread}): stopped while it waited on a tool; cancelling it`);
			cancelTurn(t, "stopped");
		},
		mcp,
		drainOwnTools,
		turns,
		sessions,
		threadDir,
		close,
	};
};
