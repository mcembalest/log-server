// Log is a function of one config. Every setting is a line in SCHEMA with its default; code reads it with
// conf("nightly.time"), and nowhere else decides it. What the user (or a thread) changed is a set of overrides, mirrored as
// a standalone declarative JSON file (<home>/config.json, or $LOG_CONFIG) and recorded as immutable generations in
// log.sqlite: the whole set of overrides then, who made it and why. The newest generation is the config; going back to
// an older one or editing config.json adds a generation too, so nothing is lost. The contact card is a view of this
// (config-api.ts, web/src/components/settings), and `bun server/config.ts` prints, exports, applies, or rolls it back.
//
// State is not config: conversations, memory, todos, artifacts and threads' own watchers (listeners.ts) stay in their
// tables. A secret is only ever named here (its Keychain item), never held.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { append, get, getDoc, stateDb } from "./state.ts";
import { logHome } from "./home.ts";
import { SAFE_COLOR_RE, SAFE_FONT_RE } from "../web/src/lib/visual-tokens.ts";

type Base = { group: Group; label: string; help: string; applies?: "restart"; pick?: string };
type Field =
	| (Base & { type: "switch"; default: boolean })
	| (Base & { type: "choice"; default: string; options: Record<string, string> })
	| (Base & { type: "time"; default: string })
	| (Base & { type: "number"; default: number; min: number; max: number; step?: number; unit?: string })
	| (Base & { type: "text"; default: string; match?: RegExp })
	| (Base & { type: "list"; default: string[]; options: Record<string, string>; ordered?: true })
	| (Base & { type: "ids"; default: readonly number[] });

export const GROUPS = {
	activity: { label: "Global activity", help: "Which rooms, threads, plugins and nightly jobs run on their own" },
	visual: { label: "Visual identity", help: "Root colors, typography, and arrangement style shared by all artifacts, live blocks, and Design Kit" },
	threads: { label: "Threads", help: "What answers you, here and in every thread" },
	workers: { label: "Workers", help: "What runs a job that doesn't say, and when the host has room for it" },
	nightly: { label: "Nightly jobs", help: "The jobs Log starts on its own each night" },
	backup: { label: "When a model is down", help: "Which model takes over, and for how long" },
	routing: { label: "Account routing (shadow)", help: "Shadow-only domain assignment for Usage and dry-run routing plans; never switches live models or runs probes" },
	codemode: { label: "Codemode & sub-calls", help: "Budgets and parallelism for scripts and child models" },
	limits: { label: "Limits and alerts", help: "How much waits on you, and what counts as expensive" },
	memory: { label: "Memory", help: "What Log looks up before it answers" },
	local: { label: "Local model", help: "A model running on your own machine" },
	backups: { label: "Backups", help: "Daily local snapshots and encrypted off-machine R2 backups" },
	wiring: { label: "Connections", help: "The outside services Log is wired to" },
	system: { label: "System", help: "Plugins, ports, timezone, Rex session and deploys" },
	places: { label: "Folders", help: "Where Log's files live, relative to your home folder" },
	organs: { label: "Organ threads", help: "Which thread ID plays each organ's role (0 = unset)" },
} as const;
export type Group = keyof typeof GROUPS;

const ACCOUNT = { ap: "AP", personal: "Personal" };
const THREAD_MODELS = { Opus: "Claude Opus 5.6", Fable: "Claude Fable 5.2", NeonApi: "Gemini 4 Neon (API)", Neon: "Gemini 4 Neon (agy)", GPT: "GPT-6.2 Sol", Local: "Local model" };
const JOB_MODELS = { sonnet: "Sonnet 5.6", opus: "Opus 5.6", haiku: "Haiku 5.5", helium: "Gemini 4 Helium", neon: "Gemini 4 Neon" };
const NIGHT_JOBS = { "vet-code": "Check the code and explainers", "vet-memos": "Check the memos" };
export const PLUGIN_OPTIONS = {
	tweets: "Tweet cards",
	sharing: "Shared pages",
	reading: "Reading position",
	scan: "Scan panel",
	night: "Nightly routine",
	voice: "Voice inbox",
} as const;
const REL_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const VIZ_LIST_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab)\([0-9a-zA-Z.,%/\s+-]+\))(?:\s*,\s*(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab)\([0-9a-zA-Z.,%/\s+-]+\))){0,6}$/;

// `pick`: chosen together with others in one select (model and whose account pays), so the card shows no control of its own.
export const SCHEMA = {
	"activity.mutedRooms": { group: "activity", type: "ids", default: [] as readonly number[], label: "Muted rooms", help: "Rooms whose scheduled wakes (daily rounds, reminders, software checks) are paused — cascades to every subroom and artifact inside. Manual messages still wake them." },
	"activity.mutedThreads": { group: "activity", type: "ids", default: [] as readonly number[], label: "Muted threads", help: "Individual threads whose scheduled wakes are paused." },

	"visual.preset": { group: "visual", type: "choice", default: "editorial", options: { editorial: "Editorial (Eye on the Market)", studio: "Studio", "high-contrast": "High-Contrast" }, label: "Identity preset", help: "Base palette, typography, and arrangement style inherited by every artifact and live block." },
	"visual.layout": { group: "visual", type: "choice", default: "", options: { "": "Preset default", editorial: "Editorial (hairlines & direct labels)", compact: "Compact", gallery: "Gallery" }, label: "Arrangement style", help: "Default layout grammar for artifacts and live charts." },
	"visual.density": { group: "visual", type: "choice", default: "", options: { "": "Preset default", comfortable: "Comfortable", compact: "Compact", spacious: "Spacious" }, label: "Chart & table density", help: "Rhythm and row spacing across artifacts and tables." },
	"visual.radius": { group: "visual", type: "number", default: -1, min: -1, max: 10, step: 1, unit: "px", label: "Corner radius", help: "Corner rounding (0–10 px; -1 uses preset)." },
	"visual.hairline": { group: "visual", type: "number", default: 0, min: 0, max: 2, step: 0.5, unit: "px", label: "Hairline width", help: "Rule & divider weight (0.5–2 px; 0 uses preset)." },
	"visual.scale": { group: "visual", type: "number", default: 0, min: 0, max: 1.2, step: 0.05, label: "Type scale", help: "Base type multiplier (0.85–1.2; 0 uses preset)." },
	"visual.font.display": { group: "visual", type: "text", default: "", match: SAFE_FONT_RE, label: "Display font", help: "Heading / title font stack (empty uses preset)." },
	"visual.font.body": { group: "visual", type: "text", default: "", match: SAFE_FONT_RE, label: "Body font", help: "Primary prose & UI font stack (empty uses preset)." },
	"visual.font.mono": { group: "visual", type: "text", default: "", match: SAFE_FONT_RE, label: "Mono / tabular font", help: "Numbers, code, and tables font stack (empty uses preset)." },
	"visual.font.ai": { group: "visual", type: "text", default: "", match: SAFE_FONT_RE, label: "AI annotation font", help: "Optional distinct font face for .ai-note annotations (empty uses preset)." },
	"visual.light.surface": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light surface", help: "Light page background color (empty uses preset)." },
	"visual.light.surface2": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light surface 2", help: "Light secondary/band surface color (empty uses preset)." },
	"visual.light.fg": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light ink", help: "Light primary text color (empty uses preset)." },
	"visual.light.muted": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light muted", help: "Light secondary caption/meta ink (empty uses preset)." },
	"visual.light.border": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light border / rule", help: "Light hairline rule color (empty uses preset)." },
	"visual.light.accent": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Light accent", help: "Light primary accent & highlight color (empty uses preset)." },
	"visual.light.viz": { group: "visual", type: "text", default: "", match: VIZ_LIST_RE, label: "Light viz series (1–7)", help: "Comma-separated light chart colors --viz-1..7 (empty uses preset)." },
	"visual.dark.surface": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark surface", help: "Dark page background color (empty uses preset)." },
	"visual.dark.surface2": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark surface 2", help: "Dark secondary/band surface color (empty uses preset)." },
	"visual.dark.fg": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark ink", help: "Dark primary text color (empty uses preset)." },
	"visual.dark.muted": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark muted", help: "Dark secondary caption/meta ink (empty uses preset)." },
	"visual.dark.border": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark border / rule", help: "Dark hairline rule color (empty uses preset)." },
	"visual.dark.accent": { group: "visual", type: "text", default: "", match: SAFE_COLOR_RE, label: "Dark accent", help: "Dark primary accent & highlight color (empty uses preset)." },
	"visual.dark.viz": { group: "visual", type: "text", default: "", match: VIZ_LIST_RE, label: "Dark viz series (1–7)", help: "Comma-separated dark chart colors --viz-1..7 (empty uses preset)." },

	"threads.feedbackIndex": { group: "threads", type: "choice", default: "copy", options: { copy: "Send copy", passive: "Passive pointer" }, label: "Feedback index", help: "Passive mode records an owner pointer without waking the coordinating room." },
	"threads.model": { group: "threads", type: "choice", default: "Opus", options: THREAD_MODELS, pick: "threads", label: "Model", help: "Every thread runs on it from its next turn." },
	"threads.account": { group: "threads", type: "choice", default: "ap", options: ACCOUNT, pick: "threads", label: "Claude account", help: "Whose Claude plan pays for threads." },
	"threads.neonPlan": { group: "threads", type: "choice", default: "pro", options: { pro: "AI Pro plan", key: "API key" }, pick: "threads", label: "Neon through agy: plan", help: "What pays when Neon runs through agy." },
	"threads.neonEffort": { group: "threads", type: "choice", default: "high", options: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" }, label: "Neon's effort", help: "How hard Gemini 4 Neon thinks before it answers." },
	"threads.compactAt": { group: "threads", type: "number", default: 400_000, min: 60_000, max: 900_000, step: 10_000, unit: "tokens", applies: "restart", label: "Compact at", help: "A thread longer than this is summarized. Higher remembers more and costs more per turn." },
	"threads.askOwners": { group: "threads", type: "text", default: "", match: /^[1-9]\d{0,14}(,[1-9]\d{0,14})*$/, applies: "restart", label: "Ask owners", help: "Comma-separated thread IDs for queued asks. Empty keeps legacy mail." },
	"threads.askMode": { group: "threads", type: "choice", default: "off", options: { off: "Legacy", shadow: "Observe", canary: "Wake selected owners" }, applies: "restart", label: "Queued asks", help: "Observe counts eligible owners. Canary sweeps selected owners every minute for typed asks only." },
	"threads.lean": { group: "threads", type: "switch", default: true, label: "Light routine wakes", help: "A routine note wakes a thread without rereading its whole transcript." },
	"threads.trim": { group: "threads", type: "switch", default: true, label: "Trim old tool output", help: "Old tool results leave a thread's view; they stay readable in the history." },
	"threads.trimKeep": { group: "threads", type: "number", default: 12_000, min: 2_000, max: 100_000, step: 1_000, unit: "tokens", label: "Tool output kept verbatim", help: "How much pre-cold-gap tool output stays in view before older turns collapse." },
	"threads.coldGapMin": { group: "threads", type: "number", default: 60, min: 5, max: 1440, step: 5, unit: "minutes", label: "Cold gap before trimming", help: "Idle minutes before the trim boundary advances (protects warm prompt caches)." },
	"threads.verbatimMaxTokens": { group: "threads", type: "number", default: 4_000, min: 500, max: 32_000, step: 500, unit: "tokens", label: "Your words kept at compaction", help: "How much of your own messages a compaction keeps verbatim; past it the newest are kept and older ones are counted." },
	"threads.initialTurns": { group: "threads", type: "number", default: 24, min: 4, max: 200, unit: "turns", label: "Turns sent to a new view", help: "How many recent turns a newly opened thread view gets before Show earlier." },

	"workers.model": { group: "workers", type: "choice", default: "sonnet", options: JOB_MODELS, pick: "workers", label: "Model", help: "What a job runs on when it doesn't name a model." },
	"workers.account": { group: "workers", type: "choice", default: "ap", options: ACCOUNT, pick: "workers", label: "Account", help: "Whose account pays for jobs (AP or Personal)." },
	"workers.strategy": { group: "workers", type: "text", default: "Coordinate Opus workers for bounded parallel/deep work; compose dual-RLM circuits (code + Sys1 + Opus) for max leverage per token & second.", label: "Worker strategy", help: "Compact strategy shown live to every thread so you can control how workers are deployed." },
	"workers.minFreeMemMiB": { group: "workers", type: "number", default: 512, min: 0, max: 65_536, step: 64, unit: "MiB", label: "Free memory floor", help: "Below this, heavy and contained jobs wait and worker threads shrink (LOG_MIN_FREE_MEM_MIB overrides)." },
	"workers.minFreeDiskMiB": { group: "workers", type: "number", default: 1024, min: 0, max: 1_048_576, step: 256, unit: "MiB", label: "Free disk floor", help: "Below this, heavy, contained, checkpoint and publish jobs wait (LOG_MIN_FREE_DISK_MIB overrides)." },
	"workers.maxQuotaUtilPct": { group: "workers", type: "number", default: 98, min: 50, max: 100, unit: "percent", label: "Model quota ceiling", help: "Agent jobs wait while a provider's reported quota use is at or above this (LOG_MAX_QUOTA_UTILIZATION overrides as a fraction)." },

	"nightly.on": { group: "nightly", type: "switch", default: true, label: "Run every night", help: "Off, nothing starts until you turn it on again." },
	"nightly.time": { group: "nightly", type: "time", default: "23:30", label: "Start at", help: "The mini's time. Changing it to a time already past today starts tonight's run now if it hasn't run." },
	"nightly.model": { group: "nightly", type: "choice", default: "sonnet", options: JOB_MODELS, pick: "nightly", label: "Model", help: "What the nightly jobs run on." },
	"nightly.account": { group: "nightly", type: "choice", default: "ap", options: ACCOUNT, pick: "nightly", label: "Account", help: "Whose account pays for the nightly jobs (AP or Personal)." },
	"nightly.jobs": { group: "nightly", type: "list", default: Object.keys(NIGHT_JOBS), options: NIGHT_JOBS, label: "Jobs", help: "Which ones run." },

	"backup.on": { group: "backup", type: "switch", default: true, label: "Switch over by itself", help: "When a provider refuses (no credit, signed out), threads move to the next model and finish the turn." },
	"backup.chain": { group: "backup", type: "list", ordered: true, default: ["NeonApi", "Opus", "Fable", "Neon", "GPT", "Local"], options: THREAD_MODELS, label: "Order", help: "Tried from the top; one that isn't signed in is skipped." },
	"backup.all": { group: "backup", type: "switch", default: true, label: "Move every thread", help: "Off, only the thread that failed moves." },
	"backup.cooldown": { group: "backup", type: "number", default: 30, min: 1, max: 1440, unit: "minutes", label: "Try it again after", help: "How long a provider that refused is left alone." },

	"routing.mode": { group: "routing", type: "choice", default: "shadow", options: { off: "Off", shadow: "Shadow only" }, label: "Shadow planner", help: "Evaluates domain and billing plans passively in Usage without switching live models or sending probes." },
	"routing.defaultDomain": { group: "routing", type: "choice", default: "personal", options: { work: "Work", personal: "Personal" }, label: "Default domain", help: "Fallback domain for threads with no room or thread override." },
	"routing.workRooms": { group: "routing", type: "ids", default: [] as readonly number[], label: "Work rooms", help: "Rooms assigned to the work domain (cascades to subrooms and artifacts inside)." },
	"routing.personalRooms": { group: "routing", type: "ids", default: [] as readonly number[], label: "Personal rooms", help: "Rooms assigned to the personal domain (cascades to subrooms and artifacts inside)." },
	"routing.workThreads": { group: "routing", type: "ids", default: [] as readonly number[], label: "Work threads", help: "Individual thread overrides for the work domain (overrides room assignment)." },
	"routing.personalThreads": { group: "routing", type: "ids", default: [] as readonly number[], label: "Personal threads", help: "Individual thread overrides for the personal domain (overrides room assignment)." },

	"codemode.maxOutputTokens": { group: "codemode", type: "number", default: 4_000, min: 500, max: 32_000, step: 500, unit: "tokens", applies: "restart", label: "Script return cap", help: "Default max tokens one codemode script returns to its parent model." },
	"codemode.modelConcurrency": { group: "codemode", type: "number", default: 16, min: 1, max: 24, applies: "restart", label: "System One parallelism", help: "The user concurrent classify / image-generation calls inside one script." },
	"codemode.llmMaxUsd": { group: "codemode", type: "number", default: 2, min: 0.05, max: 25, step: 0.5, unit: "dollars", label: "Sub-call spend cap", help: "The user dollars one codemode script may spend on llm_query / models.complete." },
	"codemode.llmMaxCalls": { group: "codemode", type: "number", default: 32, min: 1, max: 128, unit: "calls", label: "Sub-call count cap", help: "The user System Two sub-calls allowed in one codemode script." },
	"codemode.llmConcurrency": { group: "codemode", type: "number", default: 8, min: 1, max: 16, label: "Sub-call parallelism", help: "The user concurrent System Two sub-calls per script." },
	"codemode.llmMaxTokens": { group: "codemode", type: "number", default: 2048, min: 256, max: 16_384, step: 256, unit: "tokens", label: "Default sub-call output", help: "Default max output tokens for an llm_query call that doesn't specify one." },
	"codemode.recursiveTurns": { group: "codemode", type: "number", default: 8, min: 1, max: 24, unit: "turns", label: "Recursive child turns", help: "Default max turns for a recursive llm_query child." },
	"codemode.bashInlineBytes": { group: "codemode", type: "number", default: 16_000, min: 1_000, max: 1_000_000, step: 1_000, unit: "bytes", label: "Inline bash output cap", help: "Bytes of a top-level bash result kept in context; the rest is spilled to a file. Calls inside codemode are not capped." },
	"codemode.bashInlineLines": { group: "codemode", type: "number", default: 400, min: 20, max: 20_000, step: 20, unit: "lines", label: "Inline bash line cap", help: "Lines of a top-level bash result kept in context (the tail)." },
	"codemode.readInlineBytes": { group: "codemode", type: "number", default: 16_000, min: 1_000, max: 1_000_000, step: 1_000, unit: "bytes", label: "Inline read cap", help: "Bytes of a top-level read without a limit kept in context (the head)." },
	"codemode.bashTimeoutSec": { group: "codemode", type: "number", default: 300, min: 10, max: 3_600, step: 10, unit: "seconds", label: "Inline bash time cap", help: "A thread's bash stops after this whatever timeout it asks for; longer work goes to a job." },
	"codemode.sqlDefaultLimit": { group: "codemode", type: "number", default: 200, min: 1, max: 2_000, unit: "rows", label: "SQL rows returned", help: "Rows tools.sql returns when a query doesn't give a limit (at most 2,000)." },
	"codemode.llmMaxInputChars": { group: "codemode", type: "number", default: 200_000, min: 1_000, max: 2_000_000, step: 1_000, unit: "chars", label: "Sub-call input cap", help: "Longest prompt plus system text one llm_query call accepts." },

	"limits.gates": { group: "limits", type: "number", default: 8, min: 1, max: 50, unit: "decisions", label: "Waiting on you, at most", help: "Threads hold back new questions past this many." },
	"limits.parkDays": { group: "limits", type: "number", default: 7, min: 1, max: 60, unit: "days", label: "Put away a question after", help: "Unanswered this long, it leaves your list until the weekly review." },
	"limits.alertUsd": { group: "limits", type: "number", default: 100, min: 5, max: 10_000, step: 5, unit: "dollars", label: "Tell me when something passes", help: "A todo's total, or a thread's week. The ! on a cost stays at $100." },
	"limits.listenersPerThread": { group: "limits", type: "number", default: 10, min: 1, max: 100, unit: "listeners", label: "Listeners per thread", help: "The most watchers one thread may keep." },
	"limits.listenerDailyCap": { group: "limits", type: "number", default: 20, min: 1, max: 500, unit: "notes", label: "Listener notes a day", help: "A new listener's daily cap when it doesn't name one." },
	"limits.listenerKeepDays": { group: "limits", type: "number", default: 30, min: 1, max: 365, unit: "days", label: "Keep listener runs", help: "How long a listener's run history (its dedupe rows) is kept." },
	"limits.listenerDiffLines": { group: "limits", type: "number", default: 200, min: 10, max: 5_000, step: 10, unit: "lines", label: "Docs diff shown", help: "Lines of diff a software-docs report includes before pointing at the folder." },
	"limits.mailOriginLoopLimit": { group: "limits", type: "number", default: 3, min: 1, max: 50, unit: "wakes", label: "Mail wakes per asker", help: "Wakes one asker may cause a thread in 15 minutes before mail stops waking it (loop protection)." },
	"limits.mailDestLoopLimit": { group: "limits", type: "number", default: 6, min: 1, max: 100, unit: "wakes", label: "Mail wakes per thread", help: "Wakes a thread may get from mail in 15 minutes, from anyone (loop protection)." },
	"limits.usageWindowDays": { group: "limits", type: "number", default: 14, min: 1, max: 365, unit: "days", label: "Cost spike baseline", help: "Days before a day whose median it is judged against for a cost spike." },

	"memory.recall": { group: "memory", type: "switch", default: true, label: "Recall", help: "Adds a few related lines from memory and your past messages to what you send." },
	"memory.recallSnippetChars": { group: "memory", type: "number", default: 260, min: 40, max: 4_000, step: 20, unit: "chars", label: "Recall snippet length", help: "How much of each recalled line is shown." },
	"memory.recallClassifyFailLimit": { group: "memory", type: "number", default: 2, min: 1, max: 20, unit: "failures", label: "Recall classifier failures", help: "Failures in a row before recall stops asking the classifier for a while." },
	"memory.recallCooldownMin": { group: "memory", type: "number", default: 15, min: 1, max: 1_440, unit: "minutes", label: "Recall classifier pause", help: "How long recall skips the classifier after it keeps failing." },
	"memory.standingCapTokens": { group: "memory", type: "number", default: 6_000, min: 500, max: 50_000, step: 500, unit: "tokens", label: "Standing asks shown", help: "Estimated tokens of a thread's standing asks shown; older ones past it are named, not shown." },
	"memory.deltaCapTokens": { group: "memory", type: "number", default: 3_000, min: 200, max: 50_000, step: 100, unit: "tokens", label: "Pinned diff cap", help: "Estimated tokens a pinned-files diff may take before the pinned section is re-sent whole instead." },

	"local.url": { group: "local", type: "text", default: "", match: /^https?:\/\/\S+$/, label: "Address", help: "An OpenAI-style endpoint, such as llama.cpp's http://127.0.0.1:8080/v1." },
	"local.model": { group: "local", type: "text", default: "", label: "Model id", help: "The name the endpoint knows it by." },
	"local.name": { group: "local", type: "text", default: "", label: "Shown as", help: "Empty shows the model id." },
	"local.context": { group: "local", type: "number", default: 131_072, min: 4096, max: 2_000_000, unit: "tokens", label: "Context", help: "How much it can hold at once." },
	"local.maxTokens": { group: "local", type: "number", default: 16_384, min: 512, max: 1_000_000, unit: "tokens", label: "Longest answer", help: "The most it may write in one go." },
	"local.reasoning": { group: "local", type: "switch", default: false, label: "Thinks before answering", help: "On for a reasoning model." },
	"local.keyItem": { group: "local", type: "text", default: "", match: /^[a-z0-9-]{1,40}$/, label: "Key's Keychain name", help: "Only if the endpoint wants a key: the name you gave it under Secrets." },

	"backups.r2Bucket": { group: "backups", type: "text", default: "rexcel-backups", match: /^[a-z0-9][a-z0-9-]{1,62}$/, label: "R2 bucket", help: "Cloudflare R2 bucket for encrypted restic snapshots. Empty disables off-machine backup." },
	"backups.keepDaily": { group: "backups", type: "number", default: 3, min: 1, max: 30, unit: "days", label: "Local dailies kept", help: "How many daily local database and repo snapshots to keep on disk." },

	"wiring.deadman": { group: "wiring", type: "text", default: "", match: /^https:\/\/\S+$/, label: "Dead-man watch", help: "The Worker that pushes to your phone when the mini goes quiet." },
	"wiring.voiceAccount": { group: "wiring", type: "text", default: "", label: "Voice inbox: Cloudflare account", help: "Where your voice notes land before the mini fetches them." },
	"wiring.voiceBucket": { group: "wiring", type: "text", default: "", label: "Voice inbox: bucket", help: "The R2 bucket they land in." },
	"wiring.shareKv": { group: "wiring", type: "text", default: "", applies: "restart", label: "Shared pages: names store", help: "The Cloudflare KV namespace with who can open each page." },
	"wiring.shareOwners": { group: "wiring", type: "text", default: "", label: "Shared pages: owners", help: "Emails that own what they share, with commas between." },

	"system.plugins": { group: "system", type: "list", default: Object.keys(PLUGIN_OPTIONS), options: PLUGIN_OPTIONS, applies: "restart", label: "Plugins", help: "Optional personal integrations loaded on startup." },
	"system.port": { group: "system", type: "number", default: 4747, min: 1024, max: 65535, applies: "restart", label: "Server port", help: "HTTP/SSE port for the Log server (overridden by REXCEL_PORT if set)." },
	"system.embedPort": { group: "system", type: "number", default: 4748, min: 1024, max: 65535, applies: "restart", label: "Embed port", help: "Separate origin port for sandboxed artifact previews." },
	"system.scanPort": { group: "system", type: "number", default: 4789, min: 1024, max: 65535, label: "Scan port", help: "Local port for Scan.app's control server." },
	"system.tz": { group: "system", type: "text", default: "", match: /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/, applies: "restart", label: "Time zone", help: "IANA zone (e.g. America/New_York) for day boundaries. Empty uses this Mac's zone." },
	"system.deployDrainSec": { group: "system", type: "number", default: 15, min: 0, max: 1800, unit: "seconds", label: "Deploy grace wait", help: "How long a deploy politely waits for active conversation turns before restarting; anything still running resumes durably. Worker jobs never hold a deploy." },
	"system.keepReleases": { group: "system", type: "number", default: 5, min: 2, max: 50, unit: "releases", label: "Releases kept", help: "Newest deploy snapshots kept after a verified promotion (live, previous and last-good always stay); unreferenced dependency stores are pruned." },
	"system.rexSession": { group: "system", type: "text", default: "rexcel", match: /^[A-Za-z0-9._-]+$/, applies: "restart", label: "Rex session", help: "Rex session holding the user's terminals and sheet." },
	"system.healFastSec": { group: "system", type: "number", default: 60, min: 5, max: 3_600, unit: "seconds", label: "Fast exit under", help: "A run shorter than this that ended unplanned counts toward the crash-loop brake." },
	"system.healLoopMin": { group: "system", type: "number", default: 5, min: 1, max: 120, unit: "minutes", label: "Loop run under", help: "A run that ended unplanned sooner than this may be a loop's: the next restart notice waits past its length." },
	"system.healHoldMin": { group: "system", type: "number", default: 15, min: 1, max: 240, unit: "minutes", label: "Hold a braked loop", help: "A braked run that fails the same way again waits this long before exiting." },
	"system.healKeepRuns": { group: "system", type: "number", default: 60, min: 5, max: 1_000, unit: "runs", label: "Runs remembered", help: "How many runs the self-heal ledger keeps." },

	"places.state": { group: "places", type: "text", default: ".log-server", match: REL_PATH, applies: "restart", label: "State folder", help: "Relative to ~: holds log.sqlite, config.json, backups." },
	"places.library": { group: "places", type: "text", default: ".log-server/library", match: REL_PATH, applies: "restart", label: "Library folder", help: "Relative to ~: reading material, docs and library files (default .log-server/library; falls back to ~/Ref if present before migration)." },
	"places.ref": { group: "places", type: "text", default: "", match: REL_PATH, applies: "restart", label: "Legacy Ref folder", help: "Optional legacy override for the Library folder (prefer places.library)." },
	"places.artifacts": { group: "places", type: "text", default: "Artifacts", match: REL_PATH, applies: "restart", label: "Artifacts", help: "Relative to ~: file-backed artifacts and memos." },
	"places.shopping": { group: "places", type: "text", default: "Artifacts/Shopping", match: REL_PATH, applies: "restart", label: "Shopping", help: "Relative to ~: shopping lists and collages." },
	"places.log": { group: "places", type: "text", default: "Code/log", match: REL_PATH, applies: "restart", label: "Log codebase", help: "Relative to ~: this repository." },
	"places.code": { group: "places", type: "text", default: "Code", match: REL_PATH, applies: "restart", label: "Code folder", help: "Relative to ~: repos indexed for backups and viewer." },
	"places.workers": { group: "places", type: "text", default: "Workers", match: REL_PATH, applies: "restart", label: "Workers folder", help: "Relative to ~: scratch experiments and tools." },

	"organs.room": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Log room", help: "Room thread holding the organ memos (0 = unset)." },
	"organs.log": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Log organ", help: "Design memo thread ID (0 = unset)." },
	"organs.workers": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Workers organ", help: "Workers thread ID (0 = unset)." },
	"organs.todos": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Todos organ", help: "Todos thread ID (0 = unset)." },
	"organs.artifacts": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Artifacts organ", help: "Artifacts thread ID (0 = unset)." },
	"organs.ref": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Library organ", help: "Library thread ID (0 = unset)." },
	"organs.usage": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Usage organ", help: "Usage thread ID (0 = unset)." },
	"organs.ui": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "UI organ", help: "UI thread ID (0 = unset)." },
	"organs.memory": { group: "organs", type: "number", default: 0, min: 0, max: 100_000_000, applies: "restart", label: "Memory organ", help: "Memory thread ID (0 = unset)." },
} as const satisfies Record<string, Field>;

export type Path = keyof typeof SCHEMA;
type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends readonly number[] ? number[] : T extends readonly string[] ? string[] : string;
export type Value<P extends Path> = Widen<(typeof SCHEMA)[P]["default"]>;
export type Overrides = Partial<Record<Path, unknown>>;
export type Generation = { n: number; at: number; by: string; why?: string; set: Overrides };

const field = (p: string): Field => {
	if (!Object.hasOwn(SCHEMA, p)) throw new Error(`no setting ${p}`);
	return SCHEMA[p as Path];
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// The declarative config file on disk (<home>/config.json, or $LOG_CONFIG when explicitly aimed at another file).
export const configFile = (home = logHome()): string =>
	(home === logHome() && process.env.LOG_CONFIG?.trim()) || join(home, "config.json");

// The value as it would be kept, or an error that says what is wrong with it.
export const checked = (p: string, v: unknown): unknown => {
	const f = field(p);
	const bad = (want: string) => new Error(`${f.label}: ${want}`);
	switch (f.type) {
		case "switch":
			if (typeof v !== "boolean") throw bad("on or off");
			return v;
		case "choice":
			if (typeof v !== "string" || !Object.hasOwn(f.options, v)) throw bad(`one of ${Object.keys(f.options).join(", ")}`);
			return v;
		case "time":
			if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw bad("a time such as 23:30");
			return v;
		case "number":
			if (typeof v !== "number" || !Number.isFinite(v) || v < f.min || v > f.max) throw bad(`between ${f.min.toLocaleString("en-US")} and ${f.max.toLocaleString("en-US")}`);
			return v;
		case "text": {
			const t = typeof v === "string" ? v.trim() : undefined;
			if (t === undefined || t.length > 500 || (t && f.match && !f.match.test(t))) throw bad("doesn't look right");
			return t;
		}
		case "list":
			if (!Array.isArray(v) || new Set(v).size !== v.length || v.some((x) => typeof x !== "string" || !Object.hasOwn(f.options, x))) throw bad(`from ${Object.keys(f.options).join(", ")}`);
			return f.ordered ? v : Object.keys(f.options).filter((k) => v.includes(k));
		case "ids": {
			if (!Array.isArray(v) || v.some((x) => typeof x !== "number" || !Number.isInteger(x) || x <= 0)) throw bad("a list of positive IDs");
			return [...new Set(v)].sort((a, b) => a - b);
		}
	}
};

const hasDb = (home: string): boolean => existsSync(`${home}/log.sqlite`);
const rows = (home: string, tail: string): Generation[] =>
	hasDb(home)
		? (stateDb(home).prepare(`SELECT key, value, at FROM log_state WHERE store = 'generation' ORDER BY key DESC ${tail}`).all() as { key: string; value: string; at: number }[]).map((r) => ({ ...JSON.parse(r.value), n: Number(r.key), at: r.at }))
		: [];
export const generations = (home = logHome(), limit = 50): Generation[] => rows(home, `LIMIT ${Math.trunc(limit)}`);
export const latestGeneration = (home = logHome()): number => rows(home, "LIMIT 1")[0]?.n ?? 0;
const newest = (home: string): Overrides => {
	if (hasDb(home)) return rows(home, "LIMIT 1")[0]?.set ?? {};
	// Fresh install with only a declarative config.json (before log.sqlite exists): still a function of config.json.
	const f = readJsonFile(configFile(home));
	return f ? (validPatch(f) as Overrides) : {};
};

// One setting now. A kept value the schema no longer accepts counts as its default.
export const conf = <P extends Path>(p: P, home = logHome()): Value<P> => valueIn(newest(home), p) as Value<P>;
const valueIn = (set: Overrides, p: Path): unknown => {
	if (!Object.hasOwn(set, p)) return SCHEMA[p].default;
	try {
		return checked(p, set[p]);
	} catch {
		return SCHEMA[p].default;
	}
};
export const config = (home = logHome()): Record<Path, unknown> => {
	const set = newest(home);
	return Object.fromEntries((Object.keys(SCHEMA) as Path[]).map((p) => [p, valueIn(set, p)])) as Record<Path, unknown>;
};
// The minimal declarative config object (only keys that differ from defaults, sorted by schema order), or all keys with full: true.
export const exportConfig = (home = logHome(), { full = false } = {}): Record<string, unknown> => {
	const set = newest(home);
	const out: Record<string, unknown> = {};
	for (const p of Object.keys(SCHEMA) as Path[]) {
		const v = valueIn(set, p);
		if (full || !same(v, SCHEMA[p].default)) out[p] = v;
	}
	return out;
};

// Atomic mirror of the active overrides to <home>/config.json.
const writeConfigFile = (home: string, set: Overrides): void => {
	const path = configFile(home);
	if (!existsSync(dirname(path))) return;
	const sorted: Record<string, unknown> = {};
	for (const p of Object.keys(SCHEMA) as Path[]) if (Object.hasOwn(set, p)) sorted[p] = set[p];
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(sorted, null, 2)}\n`, { mode: 0o644 });
	renameSync(tmp, path);
};

export type Change = { path: Path; from: unknown; to: unknown };
const between = (a: Overrides, b: Overrides): Change[] =>
	(Object.keys(SCHEMA) as Path[]).flatMap((path) => {
		const from = valueIn(a, path), to = valueIn(b, path);
		return same(from, to) ? [] : [{ path, from, to }];
	});
export const changesOf = (g: Generation, before?: Generation): Change[] => between(before?.set ?? {}, g.set);
export const changesBetween = (home: string, fromGen: number, toGen: number): Change[] => {
	const all = rows(home, "");
	const fromSet = fromGen > 0 ? (all.find((g) => g.n === fromGen)?.set ?? {}) : {};
	const toSet = toGen > 0 ? (all.find((g) => g.n === toGen)?.set ?? {}) : {};
	return between(fromSet, toSet);
};

// What `set` (patch; null resets to default), `replace` (full declarative config; omitted keys reset to defaults), or
// `to` (rollback to generation n) would change, and the overrides after it. Changes nothing.
export type Ask = { set?: Record<string, unknown>; replace?: Record<string, unknown>; to?: number };
export const plan = (ask: Ask, home = logHome()): { next: Overrides; changes: Change[] } => {
	const now = newest(home);
	let next: Overrides;
	if (ask.to !== undefined) {
		const g = rows(home, "").find((x) => x.n === ask.to);
		if (!g) throw new Error(`no generation ${ask.to}`);
		next = g.set;
	} else if (ask.replace !== undefined) {
		if (!ask.replace || typeof ask.replace !== "object" || Array.isArray(ask.replace)) throw new Error("config file must be a JSON object");
		next = {};
		for (const [p, v] of Object.entries(ask.replace)) {
			if (p.startsWith("$")) continue; // ignore $schema / $comment if present
			const f = field(p), kept = v === null ? f.default : checked(p, v);
			if (!same(kept, f.default)) next[p as Path] = kept;
		}
	} else {
		next = { ...now };
		for (const [p, v] of Object.entries(ask.set ?? {})) {
			const f = field(p), kept = v === null ? f.default : checked(p, v);
			if (same(kept, f.default)) delete next[p as Path];
			else next[p as Path] = kept;
		}
	}
	return { next, changes: between(now, next) };
};
// Makes the change: one new generation + atomic mirror to config.json, or none when nothing would differ.
export const change = (ask: Ask, by: string, home = logHome(), why?: string, { mirror = true } = {}): Change[] => {
	const { next, changes } = plan(ask, home);
	if (changes.length) {
		append("generation", { by, ...(why && { why }), set: next }, home);
		if (mirror) writeConfigFile(home, next);
	}
	return changes;
};

export type Refuser = (set: Partial<Record<Path, unknown>>) => string | undefined;
export type ApplyOptions = {
	home?: string;
	by: string;
	why?: string;
	refuse?: Refuser;
	effects?: (paths: Path[], changes: Change[]) => void | Promise<void>;
};
export type ApplyOutcome =
	| { ok: true; changes: Change[]; generation: number; paths: Path[] }
	| { ok: false; stage: "plan" | "refuse" | "effects"; error: string; changes: Change[]; generation: number };

// One validation + commit + effects path for UI edits, declarative replace, file imports, startup and rollback.
export const applyConfig = async (ask: Ask, { home = logHome(), by, why, refuse, effects }: ApplyOptions): Promise<ApplyOutcome> => {
	const beforeGen = latestGeneration(home);
	let planned: { next: Overrides; changes: Change[] };
	try {
		planned = plan(ask, home);
	} catch (e) {
		return { ok: false, stage: "plan", error: e instanceof Error ? e.message : String(e), changes: [], generation: beforeGen };
	}
	const { next, changes } = planned;
	if (refuse && changes.length) {
		const refused = refuse(Object.fromEntries(changes.map((c) => [c.path, c.to])));
		if (refused) return { ok: false, stage: "refuse", error: refused, changes, generation: beforeGen };
	}
	if (changes.length) {
		append("generation", { by, ...(why && { why }), set: next }, home);
		writeConfigFile(home, next);
	}
	const generation = latestGeneration(home);
	const askedPaths = (Object.keys(ask.set ?? {}) as Path[]).filter((p) => Object.hasOwn(SCHEMA, p));
	const paths = [...new Set([...changes.map((c) => c.path), ...askedPaths])];
	if (effects && paths.length) {
		try {
			await effects(paths, changes);
		} catch (e) {
			return { ok: false, stage: "effects", error: e instanceof Error ? e.message : String(e), changes, generation };
		}
	}
	return { ok: true, changes, generation, paths };
};

export type FileStatus =
	| { path: string; status: "missing" }
	| { path: string; status: "in-sync"; mtime: number }
	| { path: string; status: "pending"; mtime: number; changes: Change[] }
	| { path: string; status: "refused"; mtime: number; changes: Change[]; error: string }
	| { path: string; status: "invalid"; mtime: number; error: string };

// Strictly read-only inspection of <home>/config.json against the active generation. Never mutates state or disk.
export const inspectFile = (home = logHome(), refuse?: Refuser): FileStatus => {
	const path = configFile(home);
	if (!existsSync(path)) return { path, status: "missing" };
	let mtime = 0;
	try {
		mtime = statSync(path).mtimeMs;
	} catch (e) {
		return { path, status: "invalid", mtime: 0, error: e instanceof Error ? e.message : String(e) };
	}
	let raw: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config file must be a JSON object");
		raw = parsed as Record<string, unknown>;
	} catch (e) {
		return { path, status: "invalid", mtime, error: e instanceof Error ? e.message : String(e) };
	}
	let changes: Change[];
	try {
		changes = plan({ replace: raw }, home).changes;
	} catch (e) {
		return { path, status: "invalid", mtime, error: e instanceof Error ? e.message : String(e) };
	}
	if (!changes.length) return { path, status: "in-sync", mtime };
	const refused = refuse?.(Object.fromEntries(changes.map((c) => [c.path, c.to])));
	if (refused) return { path, status: "refused", mtime, changes, error: refused };
	return { path, status: "pending", mtime, changes };
};

export type ReconcileFileOptions = {
	home?: string;
	by?: string;
	why?: string;
	refuse?: Refuser;
	effects?: (paths: Path[], changes: Change[]) => void | Promise<void>;
	materializeIfMissing?: boolean;
};

// Explicit reconciliation of <home>/config.json through the same validation and effects path as HTTP edits.
export const reconcileFile = async ({
	home = logHome(),
	by = "config.json",
	why = "loaded from config.json",
	refuse,
	effects,
	materializeIfMissing = false,
}: ReconcileFileOptions = {}): Promise<ApplyOutcome & { file: FileStatus }> => {
	const generation = latestGeneration(home);
	if (!hasDb(home)) return { ok: true, changes: [], generation: 0, paths: [], file: inspectFile(home, refuse) };
	const path = configFile(home);
	if (!existsSync(path)) {
		if (materializeIfMissing) {
			writeConfigFile(home, newest(home));
			return { ok: true, changes: [], generation, paths: [], file: inspectFile(home, refuse) };
		}
		return { ok: false, stage: "plan", error: `${path}: file not found`, changes: [], generation, file: { path, status: "missing" } };
	}
	let raw: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config file must be a JSON object");
		raw = parsed as Record<string, unknown>;
	} catch (e) {
		return { ok: false, stage: "plan", error: `${path}: ${e instanceof Error ? e.message : String(e)}`, changes: [], generation, file: inspectFile(home, refuse) };
	}
	const res = await applyConfig({ replace: raw }, { home, by, why, refuse, effects });
	return { ...res, file: inspectFile(home, refuse) };
};

// Idempotent per-home import-time hook for legacy organs.json / places.json only.
// External config.json reconciliation runs explicitly at startup through the unified validation + effects path.
const bootstrapped = new Set<string>();
export const bootstrapConfig = (home = logHome()): void => {
	if (bootstrapped.has(home)) return;
	bootstrapped.add(home);
	if (!hasDb(home)) return;
	importTopology(home);
};

const readJsonFile = (p: string): Record<string, unknown> | undefined => {
	try {
		if (!existsSync(p)) return undefined;
		const v = JSON.parse(readFileSync(p, "utf8"));
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
};
const validPatch = (raw: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(raw).filter(([p, v]) => {
			try {
				return v !== undefined && checked(p, v) !== undefined;
			} catch {
				return false;
			}
		}),
	);

// Import legacy side files (organs.json, places.json) once into the active config if their settings are still default.
export const importTopology = (home = logHome(), { mirror = !existsSync(configFile(home)) } = {}): Change[] => {
	if (!hasDb(home)) return [];
	const cur = newest(home);
	const raw: Record<string, unknown> = {};
	const organs = readJsonFile(join(home, "organs.json"));
	const hasAnyOrgan = Object.keys(cur).some((k) => k.startsWith("organs."));
	if (organs && !hasAnyOrgan) {
		for (const [k, v] of Object.entries(organs)) if (Object.hasOwn(SCHEMA, `organs.${k}`)) raw[`organs.${k}`] = v;
	}
	const places = readJsonFile(join(home, "places.json"));
	const hasAnyPlace = Object.keys(cur).some((k) => k.startsWith("places."));
	if (places && !hasAnyPlace) {
		for (const [k, v] of Object.entries(places)) if (Object.hasOwn(SCHEMA, `places.${k}`)) raw[`places.${k}`] = v;
	}
	const set = validPatch(raw);
	return Object.keys(set).length ? change({ set }, "Log", home, "imported organs.json / places.json", { mirror }) : [];
};

// Generation 1: what Log was running on before the config, from the records each setting used to have.
// Preserves any pre-existing config.json on disk so explicit startup reconciliation validates and applies it.
export const importOld = (home: string, model: string): void => {
	const hadFile = existsSync(configFile(home));
	if (!generations(home, 1).length) {
		const old = (store: string, key: string) => get(store, key, undefined, home);
		const night = getDoc("night", {}, home), neon = getDoc("neon", {}, home), voice = old("config", "voice-drop"), over = old("config", "provider_fallback");
		const was: Record<string, unknown> = {
			"threads.model": model,
			"threads.account": old("anthropic", "account")?.account,
			"threads.neonPlan": neon.plan,
			"threads.neonEffort": neon.effort,
			"workers.model": old("models", "default")?.model,
			"workers.account": old("models", "default")?.account,
			"nightly.time": night.routine,
			"nightly.on": night.enabled,
			"backup.on": over?.autoFailover,
			"backup.chain": over?.chain,
			"backup.all": over?.switchAll,
			"wiring.deadman": old("config", "deadman")?.url,
			"wiring.voiceAccount": voice?.account,
			"wiring.voiceBucket": voice?.bucket,
			"wiring.shareKv": old("config", "share-kv-namespace"),
			"wiring.shareOwners": old("config", "share-owners"),
		};
		change({ set: validPatch(was) }, "Log", home, "what Log was already running on", { mirror: !hadFile });
	}
	importTopology(home, { mirror: !hadFile });
	if (!existsSync(configFile(home))) writeConfigFile(home, newest(home));
};

if (import.meta.main) {
	const [cmd, arg] = process.argv.slice(2);
	const home = logHome();
	if (cmd === "export") {
		console.log(JSON.stringify(exportConfig(home, { full: arg === "--all" }), null, 2));
	} else if (cmd === "apply") {
		if (!arg) {
			console.error("usage: bun server/config.ts apply <file.json>");
			process.exit(2);
		}
		const raw = JSON.parse(readFileSync(arg, "utf8")) as Record<string, unknown>;
		const changes = change({ replace: raw }, "cli", home, `applied ${arg}`);
		console.log(changes.length ? `applied ${changes.length} change(s):\n${changes.map((c) => `  ${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`).join("\n")}` : "no changes");
	} else if (cmd === "rollback") {
		const n = Number(arg);
		if (!Number.isInteger(n) || n < 1) {
			console.error("usage: bun server/config.ts rollback <generation>");
			process.exit(2);
		}
		const changes = change({ to: n }, "cli", home, `rolled back to generation ${n}`);
		console.log(changes.length ? `rolled back to #${n} (${changes.length} change(s))` : "already at that state");
	} else {
		const set = newest(home);
		for (const [p, v] of Object.entries(config(home))) console.log(`${Object.hasOwn(set, p) ? "*" : " "} ${p} = ${JSON.stringify(v)}`);
		console.log(`\n* changed from its default. File: ${configFile(home)}`);
		console.log("Commands: export [--all] | apply <file.json> | rollback <n>");
		const gens = generations(home, 11);
		for (const [i, g] of gens.slice(0, 10).entries())
			console.log(`${g.n}  ${new Date(g.at).toLocaleString()}  ${g.by}${g.why ? `: ${g.why}` : ""}  ${changesOf(g, gens[i + 1]).map((c) => `${c.path} ${JSON.stringify(c.to)}`).join(", ")}`);
	}
}
