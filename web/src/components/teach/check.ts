// Mechanical checks on log's explainers (web/src/components/teach, lib/teach.ts), run nightly so they can't drift
// silently from the code. What it can't check (is a sentence true, does a picture show what the code does) still needs
// a reader: see review/explainers/UI.md.
//
//   node web/src/components/teach/check.ts           exit 1 on any failure
//   node web/src/components/teach/check.ts --offline skip the live sources (log's API, the Rex session, log.sqlite)
//
// What code is checked against: the repo's files as committed (HEAD), never the working tree, so another worker's
// uncommitted edits can't move an anchor; a file outside the repo (under ~) as it is on disk.
//
// 1. (Excerpts: retired with the old lesson bodies when the short explainers went on for everyone.)
// 2. Names exist. In the explainers' words and pictures (string literals and JSX text, not comments or classNames):
//    every file and folder (~/x, x.mjs, components/Modal.tsx, jobs/ …); in what is shown as code (<code>, a label),
//    every `rex <cmd>` and `rexcel <cmd>`; every entry or document kind (log.user, log.todos …, against log.sqlite); every
//    /api/ route (against the server's code); every cel address (well formed, and on the sheet now, else a warning);
//    every "the X thread|memo|room" (an artifact or room title now, from log's read-only GET /api/rooms).
// 3. Links open. Every #teach/<topic>, lesson="…", topic="…" and openTeach("…") in web/src names a lesson in
//    lib/teach.ts (or, for #teach/, a FOLDED alias).
// 4. No line numbers in prose (log.ts:533 drifts); cite a part's file#symbol instead.
// 5. Nothing new left out: every module log.ts runs (its ./ imports and children, followed) and every loaded
//    local.log.log.* launchd job is named in the pictures or their parts, or listed below with the reason.
// 6. Pictures only, depth in part modals (data in
//    teach/parts.ts):
//    - every tab's lesson draws only <Surface> and its pictures: no caption, hint, paragraph, code block, step or list
//      of files;
//    - every part a picture names has an entry, and every entry is reached from a picture (through insides and links);
//    - a part is one or two short lines;
//    - no dead link: a part, a tab, a memo or a commit that exists, a file that exists and, for file#symbol, has the
//      symbol as a word (a heading, for a .md); a link with a line number fails, so nothing needs re-anchoring when
//      unrelated code moves.
//    The names in parts.ts are checked by 2 and 4 like the pictures'.
// 7. Lifecycles come from the TLA+ specs (specs/tla, parts.ts SPECS): every act("Name"[, "spec"]) a picture draws is
//    defined in that spec (default "job"), and a spec marked `all` has every action of its Next drawn or linked
//    ({ file: spec, sym: action }) from a part a picture reaches, so a lifecycle can't drift from the spec or lose an
//    action (the side ones, Tap, Expire …, live in the part modals, not on the picture).
// 8. Laid out by ELK, never by hand (UI.md Diagrams 4): layout.json is exactly what
//    layout.ts computes from graphs.ts now (else it is stale), no layout is wider than the frame, every tab draws its
//    pictures only through <Diagram id>, and no tab file or graph carries a coordinate (an x/y/width/height, a path's
//    d, a point or a bend). And no picture breaks layout.ts's lint: no line,
//    and so no dot riding it, through a label's box or a name; no two lines crossing; no line with more than 2 bends;
//    no bend on the main path; no wrap-around (a line turning back on itself), but a lifecycle's one-U back edge.
// 9. Every edge has its evidence (so no picture draws a flow that
//    isn't there): in graphs.ts each { from: … } line has a `// ev: …` comment right
//    above it, a code ref (file:symbol) for a mechanism, or a count (the user's log.user messages per thread, use taps, tool
//    calls) for who talks to whom. Every file:symbol it names must exist and contain that symbol.
// 10. Show, don't describe: no graph has a title, and no node has a sub line over 3 words unless the node is mono (a real path or
//    name), so nothing under a name explains it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const HOME = homedir();
const TEACH = join(ROOT, "web/src/components/teach");
const MAX = 15;
const OFFLINE = process.argv.includes("--offline");
const ORIGIN = process.env.LOG_ORIGIN ?? "http://localhost:4747"; // read-only GETs only

// Modules log.ts runs that no picture or part names on purpose, and why (the phrases "drawn as", "box" and "in the
// words" date from the old Where it runs picture: each is now a thing in a part modal, or deliberately left out).
const NOT_DRAWN = {
	"atlas.ts": "the explorer's data (everything by thread): it feeds the explorer tab, which is the picture",
	"http.ts": "the explorer's routes: plumbing, not a mover",
	"mail.ts": "tells as mail: held in log_state until the thread wakes; drawn with the tell line in the Log part's words",
	"jobs-usage-schema.ts": "the job usage record's schema (Effect pilot): a type, not a mover",
	"htmlSchema.ts": "the markdown schema the viewer, the PDF and shared pages share: a library, not a mover",
	"context.ts": "the Context modal's numbers: a view of what fills a thread, nothing moves through it",
	"cost.ts": "the compaction band and cache settings: inside pi-durable's box",
	"organs.ts": "the instance's names (organs, owner threads, local day): configuration, not a mover",
	"clothes.ts": "a thread's look (its garments): view state each thread writes for itself, not a mover",
	"semantic.ts": "the Meaning view's data: drawn inside the explorer, not in How Log works",
	"compaction.ts": "the compaction hook: inside pi-durable's box",
	"incident.ts": "the incident tool: one entry in log.sqlite per compaction incident",
	"steer.ts": "cuts a streaming answer short: part of the harness's model calls",
	"telemetry.ts": "drawn as telemetry.sqlite",
	"costhistory.ts": "the Usage view's data, from telemetry.sqlite",
	"cost-items.ts": "one cost per job, todo, artifact and room for the cost pills, and the $100 alert: read from the jobs and telemetry.sqlite",
	"claudecode.ts": "reads Claude Code's own logs for a job's tokens: part of jobs.ts",
	"media.ts": "uploads: drawn as media/",
	"files.ts": "the file viewer: in the words",
	"reading.ts": "drawn as log_state reading",
	"pdftail.ts": "the reader's page index: in the words",
	"rexhealth.ts": "waits for the Rex server; no state of its own",
	"use-api.ts": "drawn as log_state use",
	"memory.ts": "drawn as the Memory view",
	"api.ts": "explorer/api.ts, /api/explorer: read-only movements from log.sqlite, drawn by the explorer tab itself",
	"memtable.ts": "drawn as the memory table in log.sqlite",
	"todos.ts": "drawn as the Todos document",
	"artifacts.ts": "drawn as the artifact and room threads",
	"notes.ts": "The user's notes above ## Agent notes in a markdown artifact, and the flag when a version drops them: part of the artifact threads",
	"writers.ts": "who wrote a file-backed artifact's outside edit (a job's transcript or a commit of it), for its version's writer: part of the artifact threads",
	"render.ts": "an artifact's frame: its React/TSX compiled with esbuild and its Tailwind classes, from our own bundle: part of the artifact threads",
	"history.ts": "a tool only code-mode scripts call, searching a conversation's own entries: inside pi-durable's box",
	"places.ts": "the one list of where things live on the mini, read by files.ts and backup.ts: in the words",
	"scan.ts": "proxies /api/scan to Scan.app on 127.0.0.1:4789 for the /scan page: Scan.app is drawn in the Library",
	"secrets.ts": "the Give log a secret form: a value goes to the macOS Keychain, never log.sqlite; log_state keeps names and dates",
	"sharing.ts": "Sync live version for a shared artifact: runs share/publish.sh, records the share (log_state)",
	"feedback.ts": "pulls the notes left on a shared page from KV into the artifact thread, only for a day after a share's sync or when a share panel opens: part of Sync live version",
	"mentions.ts": "which threads mention a Library file, for the nav shell: a read of log.sqlite",
	"tailnet.ts": "the tailnet guard: runs tailscale up once when the backend is Stopped, one note per outage; tailscale is drawn as the phone's way in",
	"pdf.ts": "an artifact's Download PDF: its newest version printed on demand by headless Chrome, cached per version in <home>/pdf/",
	"md2html.ts": "renders markdown to HTML for pdf.ts, the way the artifact view renders it",
	"trailer.mjs": "the Job trailer's text, re-exported by jobs.ts and run as the prepare-commit-msg hook inside the contained worker image",
	"heal.ts": "log's self-heal: one writer lock on log.sqlite.writer, the run ledger (log_state heal), the crash-loop brake and quarantining a doc that won't load; read by /api/health: part of the process, in the words",
	"nonce.ts": "send-once for a retried /api/send or /api/dispatch (a nonce seen in the last 10 minutes is answered, not submitted again): in memory, in the words",
	"raw.ts": "the raw durable view's read of one conversation's entries (GET /api/raw): a read of log.sqlite",
	"listeners.ts": "a thread's watches on outside events (sources software and a daily clock, a code filter, a note to the thread): one 60 s tick in the process, rows in log.sqlite (listeners, listener_runs): in the words",
	"harness.ts": "the harness seam: a HarnessAdapter declares what runs a thread's model turns and its capabilities (loop, caching, measured model calls, native tools, billing): inside pi-durable's box, in the words (log/harness)",
	"acp.ts": "the generic external harness over ACP (an agent CLI on stdio), with mcp-shim.ts bringing log's tools to it: inside pi-durable's box, in the words (log/harness)",
	"agy.ts": "Neon: the thin Antigravity preset on acp.ts: inside pi-durable's box, in the words (log/model)",
	"keys.ts": "the keys trial: promise, wait and constraint keys for a trial thread, rows in log.sqlite (keys): inside pi-durable's box, like standing",
	"safegit.ts": "git as the Mac's land uses it, never trusting state a contained job wrote: part of landing a worker job (jobs.ts), in the Rex words",
	"tweets.ts": "frozen tweet snapshots for the chat's tweet cards, kept in <home>/tweets/ with their pictures in media/tweets/: in the words",
	"origin.ts": "the second (embed) origin and the same-origin rule for state-changing requests: part of the HTTP server, in the words",
	"standing.ts": "each thread's standing-asks ledger (log.sqlite's standing table): only what the user said or confirmed, shown as a prompt section, kept by a script-only tool: inside pi-durable's box, like history",
	"jobs-shared.ts": "shared helpers (git, paths, container liveness) for jobs.ts's split modules: inside jobs.ts's box",
	"jobs-store.ts": "macros parsing, brief reads, job store CRUD, guards and /api/jobs: re-exported by jobs.ts",
	"jobs-usage.ts": "Claude Code transcript token/cost join and result extraction: re-exported by jobs.ts",
	"jobs-worktree.ts": "worktree and data-repo creation, trust and landing: re-exported by jobs.ts",
	"jobs-lifecycle.ts": "container lifecycle, residue cleanup, job trailers and /api/why: re-exported by jobs.ts",
	"state.ts": "the log_state table in log.sqlite (use, reading, push, shares …), the side files' one system of record: inside log.sqlite's box, in the words",
	"one-record.ts": "the one-shot import of ~/.log's side files into log_state at startup: part of the process, in the words",
	"quota.ts": "quota state per provider, recorded as telemetry span attributes: part of the harness's model calls, in the Usage words",
	"signals.ts": "what an agent's own signals say (a wakeup it scheduled, a container still computing), read for events.ts: part of events.ts, in the Rex words",
	"refs.ts": "the checks a tell carries (commit, entry, todo, path), verified when sent: part of the tell, in the words",
	"hooks.ts": "Claude Code's own hooks on a job record (a turn's end, background tasks, a permission wait): part of events.ts, in the Rex words",
	"http.ts": "the HTTP helpers (content types, compression, send, json, a request's body, the build id): part of the HTTP server, in the words",
	"embed.ts": "the embed origin's server: part of the HTTP server, with origin.ts",
	"messages.ts": "entries as the view's messages (and the recent-turns window): what /api/events carries, a read of log.sqlite",
	"models.ts": "the model toggle's choices and pi's shared auth.json credentials: part of the harness's model calls",
	"codemode.ts": "code mode's replay-safe read and write and its section's tool names: inside pi-durable's box",
	"daily-flow.ts": "runs usage/flow.mjs once a day and posts what tripped to the Usage thread: part of the Usage words",
	"plugins.ts": "thin plugin registration seam (LOG_PLUGINS filter, HTTP routes, SPA paths, stop): part of log.ts",
	"view.ts": "every view's remembered state (GET/PUT /api/view), one key per view in log_state view: inside log.sqlite's box, like reading",
	"personal.ts": "The user's personal organs (tweets, sharing, reading, scan, night) registered via plugins.ts: each organ is drawn or listed on its own",
};
// launchd jobs no picture or part names on purpose.
const JOBS_NOT_DRAWN = { "local.log.rexcel": "runs once at login: opens Rex, the workbook and the menu bar app", "local.log.log.watchdog": "outside Log on purpose: asks /api/health each minute and pushes to the user when Log is down" };

let failed = 0;
let warned = 0;
const fail = (msg) => (failed++, console.log(`FAIL ${msg}`));
const warn = (msg) => (warned++, console.log(`WARN ${msg}`));
const read = (f) => readFileSync(f, "utf8");
// A repo file as committed at HEAD (undefined if it isn't); a file outside the repo, from disk.
const committed = (file) => {
	if (!file.startsWith(ROOT + "/") || file.startsWith(ROOT + "/node_modules/")) return read(file);
	try {
		return execFileSync("git", ["-C", ROOT, "show", `HEAD:${file.slice(ROOT.length + 1)}`], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		const e = new Error(`${file.slice(ROOT.length + 1)} is not committed`);
		e.code = "not committed";
		throw e;
	}
};
const tilde = (p) => (p.startsWith("~") ? join(HOME, p.slice(1)) : p);

// The pictures' files: the tab bodies and the graphs ELK lays out (graphs.ts holds every drawn name, part and act()).
const LESSON_FILES = [...readdirSync(TEACH).filter((f) => f.endsWith(".tsx")), "graphs.ts"];

// ---- The explainers' words and pictures ----

// What a reader sees: string literals and JSX text, without comments, imports and class names.
const shown = (src) =>
	src
		.replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
		.replace(/^\s*\/\/.*$/gm, " ")
		.replace(/\s\/\/ .*$/gm, " ")
		.replace(/^import .*$/gm, " ")
		.replace(/className=(\{[^}]*\}|"[^"]*")/g, " ")
		.replace(/&apos;/g, "'")
		.replace(/&gt;/g, ">")
		.replace(/&lt;/g, "<");
const SOURCES = [...LESSON_FILES.map((f) => join(TEACH, f)), join(TEACH, "parts.ts"), join(TEACH, "parts-more.ts"), join(ROOT, "web/src/lib/teach.ts")];
const TEXT = SOURCES.map((f) => ({ f: f.slice(ROOT.length + 1), text: shown(read(f)) }));
// Only what is shown as code: <code> spans and string literals (a picture's labels).
const CODE = TEXT.map(({ f, text }) => ({ f, text: [...text.matchAll(/<code>([^<]*)<\/code>|"([^"\n]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]).join("\n") }));
const each = (re, fn, among = TEXT) => {
	const seen = new Set();
	for (const { f, text } of among)
		for (const m of text.matchAll(re)) {
			const key = `${f} ${m[0]}`;
			if (!seen.has(key)) seen.add(key), fn(m, f);
		}
};

// ---- 2. Names exist ----

const gitFiles = execFileSync("git", ["-C", ROOT, "ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
const DIRS = [join(HOME, ".log"), join(HOME, "Ref"), join(HOME, "Work"), join(HOME, "Code"), join(HOME, "Artifacts"), join(HOME, "Artifacts/Log"), ROOT, join(ROOT, "web"), join(ROOT, "web/src"), HOME];
const fileExists = (p) => {
	if (p.startsWith("~")) return existsSync(tilde(p).replace(/\/$/, ""));
	if (p.endsWith("/")) return DIRS.some((d) => existsSync(join(d, p)));
	if (p.includes("/")) return gitFiles.some((g) => g === p || g.endsWith(`/${p}`)) || DIRS.some((d) => existsSync(join(d, p)));
	return gitFiles.some((g) => basename(g) === p) || DIRS.some((d) => existsSync(join(d, p)));
};
// The placeholder brief name log's own prompt uses in examples.
// and a job's branch, job/<id>, which is no folder.
const PLACEHOLDER = /^(BRIEF-x\.md|job\/)$/;
const EXT = "mjs|js|lua|tsx|ts|swift|sqlite|json|jsonl|md|plist|txt|css|svg";
let names = 0;
// ~/paths, file names with an extension (bare or with folders), and folder names ending in /.
each(new RegExp(`(?<![\\w@/.:-])(~/[\\w.@/-]*\\w/?|(?:[\\w-]+/)*[\\w-]+\\.(?:${EXT})\\b(?!\\()|(?:[a-z][\\w-]*/)+(?=[\\s"'\`<,·)…]|$))`, "g"), (m, f) => {
	const p = m[1];
	if (/^(https?|api|and|or)\b/.test(p) || PLACEHOLDER.test(p)) return;
	names++;
	if (!fileExists(p)) fail(`${f}: names ${p}, which doesn't exist`);
});
// rex and rexcel subcommands, where they are shown as code.
const rexCmds = (() => {
	try {
		return new Set([...execFileSync("rex", ["--help"], { encoding: "utf8" }).matchAll(/^ {2}([a-z-]+)(?:, ([a-z-]+))?\s{2,}/gm)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
	} catch {
		warn("rex --help failed: rex commands not checked");
	}
})();
const rexcelCmds = new Set(/usage: rexcel \[([^\]]+)\]/.exec(read(join(ROOT, "rexcel")))?.[1].split("|") ?? []);
each(
	/(?:^|[|;:·,(]\s*|\band )rex (?:-[a-z] \S+ )*([a-z][a-z-]*)\b/gm,
	(m, f) => {
		names++;
		if (rexCmds && !rexCmds.has(m[1])) fail(`${f}: names \`rex ${m[1]}\`, not a rex command`);
	},
	CODE,
);
each(
	/(?:^|[|;(]\s*|: )rexcel ([a-z][a-z-]*)\b/gm,
	(m, f) => {
		names++;
		if (!rexcelCmds.has(m[1])) fail(`${f}: names \`rexcel ${m[1]}\`, not a rexcel command (${[...rexcelCmds].join(" ")})`);
	},
	CODE,
);
// Entry kinds, against log.sqlite (read-only).
const kinds = (() => {
	if (OFFLINE) return;
	try {
		const db = new DatabaseSync(join(HOME, ".rexcel/log.sqlite"), { readOnly: true });
		const k = new Set([...db.prepare("SELECT DISTINCT json_extract(record,'$.kind') k FROM entries").all(), ...db.prepare("SELECT DISTINCT kind k FROM documents").all().map((r) => ({ k: r.k.startsWith('"') ? JSON.parse(r.k) : r.k }))].map((r) => r.k));
		db.close();
		return k;
	} catch (e) {
		warn(`log.sqlite: ${e.message}: entry kinds not checked`);
	}
})();
each(/(?<![\w./-])((?:log|pi)\.[a-z][\w-]*)\b(?!\.)/g, (m, f) => {
	if (new RegExp(`\\.(${EXT})$`).test(m[1])) return;
	names++;
	if (existsSync(join(HOME, "Library/LaunchAgents", `local.log.${m[1]}.plist`))) return; // a launchd service (Services tab)
	if (kinds && !kinds.has(m[1])) fail(`${f}: names entry or document kind ${m[1]}, not in log.sqlite (${[...kinds].join(" ")})`);
});
// API routes, against the server's code.
const serverCode = gitFiles.filter((g) => /^((workers|server|harness|memory|artifacts|ref|todos|usage)\/)?[^/]+\.(mjs|ts)$/.test(g)).map((g) => { try { return committed(join(ROOT, g)); } catch { return ""; } }).join("\n");
each(/\/api\/[\w/-]*\w/g, (m, f) => {
	names++;
	if (!serverCode.includes(m[0])) fail(`${f}: names ${m[0]}, which no server file serves`);
});
// Cel addresses: well formed, and (a warning: the sheet changes) on the sheet now.
const labels = (() => {
	if (OFFLINE) return;
	try {
		return new Set(JSON.parse(execFileSync("rex", ["block", "ls", "-s", "rexcel", "--json"], { encoding: "utf8", timeout: 5000 })).blocks.map((b) => b.label));
	} catch {
		warn("rex block ls failed: cel addresses only checked for form");
	}
})();
const addrOk = (a) => /^[01]*\.[01]*$/.test(a) && a !== ".";
each(/\bcel\(([^)]*)\)|-b ([\d.]+)\b|(?<=^|["'>\s])(\.?[01]*\.[01]+|[01]+\.[01]*)(?= = )/gm, (m, f) => {
	const a = m[1] ?? m[2] ?? m[3];
	if (a === "ADDR" || a === "X") return;
	names++;
	if (!addrOk(a)) fail(`${f}: cel address ${a} is not an address (binary x.y)`);
	else if (labels && !labels.has(a)) warn(`${f}: cel ${a} isn't on the sheet now (${[...labels].filter(addrOk).join(" ")})`);
});
// "the X thread|memo|room": an artifact or room title now.
const titles = await (async () => {
	if (OFFLINE) return;
	try {
		const r = await (await fetch(`${ORIGIN}/api/rooms`, { signal: AbortSignal.timeout(5000) })).json();
		return new Set([...r.rooms, ...r.artifacts].map((x) => x.title));
	} catch {
		warn(`${ORIGIN}/api/rooms unreachable: thread titles not checked`);
	}
})();
each(/\b[Tt]he ([A-Z][\w∂:' -]*?) (thread|memo|room)\b/g, (m, f) => {
	if (/^(Rex|Sheet|Todo|Room)$/.test(m[1]) && m[2] !== "memo") return;
	names++;
	if (titles && !titles.has(m[1])) fail(`${f}: names "the ${m[1]} ${m[2]}", but no artifact or room is titled ${JSON.stringify(m[1])}`);
});
// Title lists drawn in a diagram: const ROOMS = [...] must be room titles, const MEMOS = [...] artifact titles, now.
const roomTitles = await (async () => {
	if (OFFLINE) return;
	try {
		return await (await fetch(`${ORIGIN}/api/rooms`, { signal: AbortSignal.timeout(5000) })).json();
	} catch {}
})();
each(/\bconst (ROOMS|MEMOS)\s*=\s*\[([^\]]*)\]/g, (m, f) => {
	const want = m[1] === "ROOMS" ? "room" : "artifact";
	const have = roomTitles && new Set(roomTitles[m[1] === "ROOMS" ? "rooms" : "artifacts"].map((x) => x.title));
	for (const [, t] of m[2].matchAll(/"([^"]*)"/g)) {
		names++;
		if (have && !have.has(t)) fail(`${f}: ${m[1]} draws ${JSON.stringify(t)}, but no ${want} is titled that now`);
	}
});
console.log(`names: ${names} checked`);

// ---- 3. Links open ----

const teachTs = read(join(ROOT, "web/src/lib/teach.ts"));
const topics = new Set([...teachTs.matchAll(/\{ topic: "(\w+)"/g)].map((m) => m[1]));
const folded = new Set([...(/FOLDED[^=]*= \{([^}]*)\}/.exec(teachTs)?.[1] ?? "").matchAll(/(\w+):/g)].map((m) => m[1]));
const webFiles = gitFiles.filter((g) => g.startsWith("web/src/") && /\.(tsx?|mjs)$/.test(g));
let links = 0;
for (const g of webFiles) {
	const src = read(join(ROOT, g));
	for (const m of src.matchAll(/#teach\/(\w+)|\blesson="(\w+)"|\btopic="(\w+)"|openTeach\("(\w+)"\)/g)) {
		const t = m[1] ?? m[2] ?? m[3] ?? m[4];
		links++;
		if (!topics.has(t) && !(m[1] && folded.has(t))) fail(`${g}: links to lesson "${t}", which doesn't exist (${[...topics].join(" ")})`);
	}
}
console.log(`links: ${links} checked against ${topics.size} lessons and ${folded.size} folded names`);

// ---- 4. No line numbers in prose ----

each(new RegExp(`\\b[\\w./-]+\\.(?:${EXT}):\\d+`, "g"), (m, f) => fail(`${f}: prose names ${m[0]}; a line number drifts: cite a part's file link instead`));

// ---- 5. Nothing new left out of the picture ----

const logTsx = TEXT.map((t) => t.text).join("\n");
const modules = new Set();
const follow = (f) => {
	if (modules.has(f)) return;
	let src;
	try {
		src = committed(join(ROOT, f));
	} catch {
		return;
	}
	modules.add(f);
	for (const m of src.matchAll(/(?:from|import) "(\.\.?\/[\w/-]+\.m?[jt]s)"|join\(dir, "([\w/-]+\.m?[jt]s)"\)/g))
		follow(m[1] ? join(dirname(f), m[1]) : m[2]);
};
follow("log.ts");
for (const m of [...modules].map((p) => basename(p))) if (!logTsx.includes(m) && NOT_DRAWN[m] === undefined) fail(`teach: log runs ${m}, but no picture or part names it (name it in a part, or add it to NOT_DRAWN with why)`);
for (const m of Object.keys(NOT_DRAWN)) if (![...modules].some((p) => basename(p) === m)) warn(`NOT_DRAWN lists ${m}, which log.ts no longer runs`);
const agents = join(HOME, "Library/LaunchAgents");
const jobs = existsSync(agents) ? readdirSync(agents).filter((p) => p.startsWith("local.log.log")).map((p) => p.replace(/\.plist$/, "")) : [];
let loaded = "";
try {
	loaded = execFileSync("launchctl", ["list"], { encoding: "utf8" });
} catch {}
const isLoaded = (j) => loaded.split("\n").some((l) => l.split("\t")[2] === j);
for (const j of jobs) if (isLoaded(j) && !logTsx.includes(j) && JOBS_NOT_DRAWN[j] === undefined) fail(`teach: launchd runs ${j}, but no picture or part names it`);
console.log(`picture: ${modules.size} modules, ${jobs.length} launchd jobs`);

// ---- 6. Short surfaces, depth in part modals ----

// The tabs: LESSONS only (a SECTION, like durable, is part of a tab).
const tabs = new Set([...(/export const LESSONS = \[([\s\S]*?)\] as const/.exec(teachTs)?.[1] ?? "").matchAll(/\{ topic: "(\w+)"/g)].map((m) => m[1]));
const PARTS_MOD = await import(join(TEACH, "parts.ts"));
const { PARTS } = PARTS_MOD;
const words = (s) => s.split(/\s+/).filter(Boolean).length;
// No words under the pictures: the old surface lines and hint are gone for good.
for (const k of ["SURFACES", "HINT"]) if (k in PARTS_MOD) fail(`parts.ts: exports ${k}: a tab is its pictures only, no caption or hint (briefs/BRIEF-organ-diagrams-show.md)`);
// Each tab's lesson: <Surface tab> around its picture and nothing else.
const TAB_FILE = { explorer: "explorer.tsx", log: "log.tsx", ref: "ref.tsx", memory: "memory.tsx", todos: "todos.tsx", artifacts: "artifacts.tsx", workers: "workers.tsx", services: "services.tsx", usage: "usage.tsx", ui: "ui.tsx" };
for (const t of tabs) {
	const f = TAB_FILE[t];
	if (!f || !existsSync(join(TEACH, f))) {
		fail(`the ${t} tab: no file (TAB_FILE in check.ts)`);
		continue;
	}
	const branch = /export default function \w+\(\) \{[\s\S]*?\n  return \(([\s\S]*?)\n  \)\n\}/.exec(read(join(TEACH, f)))?.[1];
	if (!branch) {
		fail(`${f}: no surface (export default … return (<Surface tab="${t}">…</Surface>))`);
		continue;
	}
	if (!new RegExp(`<Surface tab="${t}">`).test(branch)) fail(`${f}: the lesson isn't <Surface tab="${t}">`);
	const extra = branch.replace(/<\/?Surface\b[^>]*>/g, "").replace(/<(\w+Picture|Figure)\b[^>]*?\/>/g, "").replace(/\{figure\}/g, "").replace(/<Figure\b[\s\S]*?\/>\s*$/g, "");
	if (/<(p|pre|code|Code|Step|Section|ol|ul|li|dl|table)\b/.test(extra)) fail(`${f}: the surface draws more than its picture: ${extra.trim().slice(0, 80)}`);
}
// Parts.
const PART = new Map();
for (const p of PARTS) {
	if (PART.has(p.id)) fail(`parts.ts: ${p.id} defined twice`);
	PART.set(p.id, p);
	if (!/^[a-z]+\/[a-z0-9-]+$/.test(p.id) || !tabs.has(p.id.split("/")[0])) fail(`parts.ts: ${p.id}: an id is <tab>/<slug>, with a tab of lib/teach.ts`);
	if (!p.lines?.length || p.lines.length > 2) fail(`parts.ts: ${p.id} has ${p.lines?.length ?? 0} lines (one or two)`);
	for (const l of p.lines ?? []) if (words(l) > 35) fail(`parts.ts: ${p.id}: a line of ${words(l)} words (a part's line is short: 35 at most)`);
}
// The parts the pictures name: any "<tab>/<slug>" string in a tab's file.
const drawn = new Map();
for (const f of LESSON_FILES)
	for (const m of read(join(TEACH, f)).matchAll(/["']([a-z]+\/[a-z0-9-]+)["']/g))
		if (tabs.has(m[1].split("/")[0]) && !/\.(?:mjs|tsx?|md)$/.test(m[1])) drawn.set(m[1], f);
for (const [id, f] of drawn) if (!PART.has(id)) fail(`${f}: draws part ${id}, which has no entry in parts.ts`);
const reached = new Set();
const visit = (id) => {
	if (reached.has(id) || !PART.has(id)) return;
	reached.add(id);
	const p = PART.get(id);
	for (const c of p.inside ?? []) visit(c);
	for (const l of p.links ?? []) if (l.part) visit(l.part);
};
for (const id of drawn.keys()) visit(id);
for (const id of PART.keys()) if (!reached.has(id)) fail(`parts.ts: ${id} is reached from no picture (draw it, or put it inside or link it from a part that is)`);
// Links.
const isCommit = (h) => {
	try {
		execFileSync("git", ["-C", ROOT, "cat-file", "-e", `${h}^{commit}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};
let partLinks = 0;
let symbols = 0;
const where = (p) => (p.startsWith("~") ? tilde(p) : join(ROOT, p));
for (const p of PARTS) {
	for (const c of p.inside ?? []) {
		partLinks++;
		if (!PART.has(c)) fail(`parts.ts: ${p.id} has inside it ${c}, which has no entry`);
	}
	for (const l of p.links ?? []) {
		partLinks++;
		if ("part" in l) !PART.has(l.part) && fail(`parts.ts: ${p.id} links to part ${l.part}, which has no entry`);
		else if ("tab" in l) !topics.has(l.tab) && fail(`parts.ts: ${p.id} links to tab ${l.tab}, which doesn't exist`);
		else if ("memo" in l) !existsSync(where(l.memo)) && fail(`parts.ts: ${p.id} links to memo ${l.memo}, which doesn't exist`);
		else if ("commit" in l) !isCommit(l.commit) && fail(`parts.ts: ${p.id} links to commit ${l.commit}, which isn't in the repo`);
		else if ("file" in l) {
			const file = where(l.file);
			if (/\.sqlite\b/.test(l.file)) fail(`parts.ts: ${p.id} links to ${l.file}: the file viewer refuses a database`);
			if ("line" in l || "has" in l) fail(`parts.ts: ${p.id} links to ${l.file} by line: cite file#symbol ({ file, sym }), which needs no re-anchoring`);
			let text;
			try {
				text = committed(file);
			} catch (e) {
				fail(`parts.ts: ${p.id} links to ${l.file}, which ${e.code === "not committed" ? "isn't committed" : "doesn't exist"}`);
				continue;
			}
			if (!l.sym) continue;
			symbols++;
			const esc = l.sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const md = /\.md$/.test(l.file);
			const found = md ? new RegExp(`^#+\\s+${esc}\\s*$`, "m").test(text) : new RegExp(`(?<![\\w$])${esc}(?![\\w$])`).test(text);
			if (!found) fail(`parts.ts: ${p.id} links to ${l.file}#${l.sym}, which ${md ? "has no such heading" : "doesn't have that symbol"}`);
		} else fail(`parts.ts: ${p.id} has a link of no kind: ${JSON.stringify(l)}`);
	}
}

// ---- 7. Lifecycles from the TLA+ specs ----

const { SPECS = {} } = await import(join(TEACH, "parts.ts"));
const tla = {};
for (const [k, { file }] of Object.entries(SPECS)) {
	let text;
	try {
		text = committed(join(ROOT, file));
	} catch {
		fail(`parts.ts: SPECS.${k} is ${file}, which ${existsSync(join(ROOT, file)) ? "isn't committed" : "doesn't exist"}`);
		continue;
	}
	const defined = new Set([...text.matchAll(/^(\w+)(?:\([^)]*\))?\s*==/gm)].map((m) => m[1]));
	const next = /^Next\s*==([\s\S]*?)(?=^\S)/m.exec(text)?.[1] ?? "";
	const actions = new Set([...next.matchAll(/\\\/\s*(\w+)(?:\(|\s*$)/gm)].map((m) => m[1]));
	tla[k] = { file, defined, actions, drawn: new Set() };
}
let tlaNames = 0;
for (const f of LESSON_FILES)
	for (const m of read(join(TEACH, f)).matchAll(/\b(act|inv)\("(\w+)"(?:, "(\w+)")?\)/g)) {
		const [, kind, name, k = "job"] = m;
		tlaNames++;
		const spec = tla[k];
		if (!spec) {
			fail(`${f}: ${kind}("${name}") names spec "${k}", which isn't in parts.ts SPECS`);
			continue;
		}
		if (!spec.defined.has(name)) fail(`${f}: draws ${kind} ${name}, which ${spec.file} doesn't define`);
		else if (kind === "act" && !spec.actions.has(name)) fail(`${f}: draws ${name} as an action, but it isn't in ${spec.file}'s Next`);
		if (kind === "act") spec.drawn.add(name);
	}
// An action a picture doesn't draw may live in a part a picture reaches, linked to the spec by its symbol.
for (const id of reached) for (const l of PART.get(id).links ?? []) for (const s of Object.values(tla)) if (l.file === s.file && l.sym && s.actions.has(l.sym)) s.linked = (s.linked ?? new Set()).add(l.sym);
for (const [k, s] of Object.entries(tla))
	if (SPECS[k].all) for (const a of s.actions) if (!s.drawn.has(a) && !s.linked?.has(a)) fail(`teach: ${s.file}'s Next has ${a}, which no picture draws (act("${a}"${k === "job" ? "" : `, "${k}"`})) and no part a picture reaches links ({ file: "${s.file}", sym: "${a}" })`);
console.log(`specs: ${Object.keys(tla).length} TLA+ specs, ${tlaNames} names drawn`);

// ---- 8. Laid out by ELK, never by hand ----

let laidOut = 0;
{
	const { layoutAll, serialize, FRAME, lint } = await import(join(TEACH, "layout.ts"));
	const now = await layoutAll();
	let stored = "";
	try {
		stored = committed(join(TEACH, "layout.json"));
	} catch {
		fail("teach/layout.json isn't committed: run node web/src/components/teach/layout.ts");
	}
	if (stored && stored !== serialize(now)) fail("teach/layout.json is stale (graphs.ts or layout.ts changed since): run node web/src/components/teach/layout.ts and commit it");
	for (const [id, l] of Object.entries(now)) {
		laidOut++;
		if (l.w > FRAME) fail(`teach graph ${id}: ELK lays it out ${l.w} wide, over the ${FRAME}-unit frame, so its type would be under 11px at 390`);
	}
	const { GRAPHS } = await import(join(TEACH, "graphs.ts"));
	// What a picture must never do (layout.ts lint): a line or its moving dot through a label or a name, two lines
	// crossing, a line with more than 2 bends, a main-path line that bends, a wrap-around.
	for (const g of GRAPHS) for (const p of lint(g, now[g.id])) fail(`teach graph ${g.id}: ${p}`);
	const used = new Set();
	// A coordinate written by hand: an SVG position or size attribute with a number, a path's d starting with a number, or
	// (in graphs.ts) an x, y, points or bends key.
	const HAND = /\b(?:x|y|cx|cy|x1|y1|x2|y2|width|height|r)=\{?\s*["'`]?-?\d|\bd=\{?\s*["'`]\s*M\s*-?\d|\b(?:at|points)=\{\s*\[\s*-?\d/;
	for (const f of Object.values(TAB_FILE)) {
		const src = read(join(TEACH, f));
		const m = HAND.exec(src.replace(/^\s*\/\/.*$/gm, ""));
		if (m) fail(`${f}: a hand-written coordinate (${m[0]}): a picture is a graph in graphs.ts, laid out by ELK`);
		if (/<(?:Flow|Node|Label|Trip|Pic|path|rect|circle|line|text)\b/.test(src)) fail(`${f}: draws by hand: a tab draws its pictures only as <Diagram id="…" />`);
		for (const d of src.matchAll(/<Diagram id="([\w-]+)"/g)) used.add(d[1]);
	}
	const graphsSrc = read(join(TEACH, "graphs.ts")).replace(/^\s*\/\/.*$/gm, "");
	const key = /\b(?:x|y|points|bendPoints|bends|position)\s*:\s*[-\d[]/.exec(graphsSrc);
	if (key) fail(`graphs.ts: a hand-written coordinate (${key[0]}): give names, edges and partitions, and let ELK place them`);
	for (const g of GRAPHS) if (!used.has(g.id)) fail(`graphs.ts: graph ${g.id} is drawn by no tab (<Diagram id="${g.id}" />)`);
	for (const id of used) if (!GRAPHS.some((g) => g.id === id)) fail(`a tab draws <Diagram id="${id}" />, which graphs.ts doesn't define`);
}
// ---- 9. Every edge has its evidence ----

let evEdges = 0;
let evRefs = 0;
{
	const lines = read(join(TEACH, "graphs.ts")).split("\n");
	lines.forEach((line, i) => {
		if (!/^\s*\{\s*from:\s*"/.test(line)) return;
		evEdges++;
		const edge = line.trim().replace(/,\s*part:.*$/, "").slice(0, 60);
		const ev = /^\s*\/\/ ev:\s*(.*)$/.exec(lines[i - 1] ?? "")?.[1]?.trim();
		if (!ev) return fail(`graphs.ts:${i + 1}: an edge with no evidence (${edge}): put "// ev: file:symbol" or a count on the line above, or drop the edge`);
		// A code ref: a path with an extension, or rexcel, then :symbol.
		for (const m of ev.matchAll(/(~?[\w./-]+\.(?:mjs|js|ts|tsx|swift|tla|lua)|\brexcel):(\w+)/g)) {
			evRefs++;
			const [, f, sym] = m;
			let text;
			try {
				text = committed(where(f));
			} catch {
				fail(`graphs.ts:${i}: evidence names ${f}, which ${existsSync(where(f)) ? "isn't committed" : "doesn't exist"}`);
				continue;
			}
			if (!new RegExp(`(?<![\\w$])${sym}(?![\\w$])`).test(text)) fail(`graphs.ts:${i}: evidence names ${f}:${sym}, which ${f} doesn't contain`);
		}
	});
}
// ---- 10. Show, don't describe ----

let shownNodes = 0;
{
	const { GRAPHS } = await import(join(TEACH, "graphs.ts"));
	for (const g of GRAPHS) {
		if ("title" in g) fail(`teach graph ${g.id}: has a title (${JSON.stringify(g.title)}): a picture shows, it carries no question or caption`);
		for (const n of g.nodes) {
			shownNodes++;
			for (const l of n.sub ?? []) if (!n.mono && words(l) > 3) fail(`teach graph ${g.id}: node ${n.id}'s sub ${JSON.stringify(l)} is ${words(l)} words: a sub is only a name (mono), never an explanation`);
		}
	}
}
console.log(`show: ${shownNodes} nodes, no titles, no explaining subs`);
console.log(`evidence: ${evEdges} edges, each with an ev: comment; ${evRefs} file:symbol refs found`);
console.log(`layout: ${laidOut} graphs laid out by ELK, layout.json current, no hand coordinates, lint clean`);
console.log(`parts: ${PART.size} parts, ${drawn.size} drawn, ${partLinks} links, ${symbols} file#symbol anchors`);

console.log(failed ? `${failed} failed, ${warned} warnings` : `all checks pass${warned ? ` (${warned} warnings)` : ""}`);
process.exit(failed ? 1 : 0);
