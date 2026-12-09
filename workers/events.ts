// The one watcher on the sheet's cels. It keeps the job records (jobs.mjs) and tells log only what log must hear.
//
// The registry is the macros file: a formula is a job. A new or changed formula opens a job record (or adopts the
// queued one `rexcel set` wrote), a replaced or removed one closes it, and an address the engine renames moves with
// its job. Rex's events (`rex events -s SESSION --json`: terminal.program_status_changed, child_exited, bell,
// desktop_notification, block_created/closed) and a watchdog every 15 s fill the record in: when it started, each
// run (one stretch of work, working -> done or idle), how it ended, and what it said. All live state is per block and
// job, so a reused cel starts clean and never carries the previous job's name.
//
// Quiet by default: bells, notifications, stuck readings, a checker's "waiting" and every status change go into the
// record only. log hears (one note per 5 s batch, held while log is busy) a report or a decision:
//   DONE: / FAILED: / VERIFIED: lines (a job's own result, or a checker's verdict on its builder);
//   blocked (a permission or question, from its status, its PermissionRequest hook, or a bell while it runs; a permission
//     status with no PermissionRequest hook is auto mode's own check, told only if it holds HOOK_LATE_MS; a bell while the
//     agent waits on background work of its own is not blocked: see "waiting" below); stopped (an agent ended its turn without a mark; not a checker's);
//   exited or closed before a result; lease expired; #ERR.
// The result line is read when a run ends from the agent's Claude Code transcript (jobs.mjs transcriptResult: the last
// line of its last text after the job's own message, if it is a DONE:, FAILED: or VERIFIED: line), because Claude
// Code's last redraw can lose it. Only with no transcript found
// is it read off the cel's screen (the last such line after the last echo of the job's message). The record says
// which (result-source: transcript, message, or fallback). A run ends only when the agent is idle with no background
// tasks (its last Stop hook's background_tasks, hooks.mjs turnOf): a mark printed while they run is
// interim, unless it stands: idle with them still open, its last text ending on a mark (DONE:,
// VERIFIED:, FAILED:) with nothing after it (the transcript's, else the Stop's last message), and its screen unchanged
// for settleMin (5) minutes, the run closes on that mark with "background shells left open (k)"
// 5 minutes:
// an idle agent's screen is still (a working one redraws its spinner every second), and 5 is past any pause in a stand-in
// or a bench that writes to the screen, yet short beside the 10-minute lease; a mark followed by more output, or a
// screen still changing, stays interim (PLAN-check). The log_state store "background" (block -> { at, n,
// pending }; state.mjs, log.sqlite) tells engine.lua what the hooks say of background work; "settled" (block -> { at,
// mark, shells, job }) tells it of a
// verdict that stood, and it then settles the cel for its readers. Its background work's news after that (Claude Code
// starts a turn when a shell ends or is killed) is not a new run: no rerun record, nothing told, unless the news turn
// ends on another verdict (the record is corrected, log told, and "settled" written again). A checker's turn is a
// new run (a rerun record) only when the engine typed it a message since its last run ended ("cwds", or a /clear
// on screen); else it is news (a killed loop's news would otherwise open a run of its own).
//
// Supervision (Armstrong): a job is a lease on its todo (else its name); status and screen changes are its heartbeat.
// Stuck for leaseMin (10) minutes in a row, the lease expires: the job closes "lease expired", one note, no restart
// (log decides). An agent idle at its prompt with background work of its own still running (monitors, background Bash,
// a Task) is waiting, not stuck (its idle bell would otherwise read as blocked and expire a job whose monitor runs):
// no blocked note, no lease countdown. Read from its last Stop hook (the turn ended with background_tasks), else Rex's
// status ("N monitors still running", or a background task's own record), else the screen's footer ("· 1 monitor");
// the "waiting" event says which. Past TODO_SET_MS with no hook line, the hooks hold only while Rex's status or the
// footer still shows that work; once it has ended and the agent sits idle with no result, the lease counts again.
// A job closed "lease expired" whose agent later ends a turn on a result line (its transcript) is settled with it, and
// log (and its setter's thread) told, within LATE_MS of the close while no newer job holds its cel. Exiting or closing before a result, or ending on FAILED:, is a failed run; DONE: and VERIFIED: are
// successes. `fails` (3) failed runs within windowHours (24) since the last success make it an error (Sestoft's #ERR):
// the note says "#ERR · ...", onError(todo, error) marks the todo; a success calls onOk(todo). Nothing is stopped or
// closed. Settings: $REXCEL_HOME/supervise.json, { leaseMin, fails, windowHours }.
//
// Every record reaches a final state. Events can be missed (a Rex restart, a resumed agent, a split, a
// formula replaced by the same line), so the watchdog also reconciles each open agent job whose cel is idle: a result
// line in its transcript after its message closes it with that outcome (or lands as a checker's verdict), and a cel
// back at a bare shell for SHELL_MS with no result closes it "ended" ("may have partly run"). A checker's verdict on a
// builder still open reconciles the builder first. A record set with a setter (from: a log thread id) has its notes
// delivered to that thread too (deliver's notes carry from). `rexcel fix ID` marks a record refix: the watchdog re-reads
// its transcript, corrects its outcome with a "fixed" event, and tells log. A reader whose -b cel is gone (engine.lua's
// "gone" store) fails at once with the engine's line. A checker that runs again after a verdict gets a new record (its
// own run, its own verdict on the builder's run it followed); the last one closes with its verdict.
import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { byKey, del, dropOlder, get as getRecord, set as setRecord } from "../server/state.ts";
import { gitOut as sgitOut, jobRef } from "./safegit.ts";
import { readHooks, turnOf } from "./hooks.ts";
import { containerBusy, wakeupOf } from "./signals.ts";
import { CONTAINER, containerName, describe, failStreak, FINAL, jobId, joinUsage, modelOf, openStore, parseMacros, partlyRun, refsOf, resultFrom, TODO_SET_MS, traceJob, transcriptResult } from "./jobs.ts";

const BATCH_MS = 5_000;
const TICK_MS = 15_000;
const NO_STATUS_MS = 90_000;
const JOBS_MJS = new URL("./jobs.ts", import.meta.url).pathname; // a data-repo job's commit: jobs.mjs land
const CONTAIN_GRACE_MS = 10_000; // a closed contained job's container lives this long after (unContain)
const DAY_MS = 86_400_000;
// Record fields written by others (rexcel land, cleanupJob, tidy, revert, --replace, rexcel fix) after the watcher read
// a record: save() never drops them.
const EXTERNAL = ["landed", "cleaned", "tidied", "reverted", "gitDirWas", "replacedBy", "refix"];
const STUCK_MS = 120_000;
const HOOK_LATE_MS = 30_000; // how long after a cel went idle its turn's Stop hook is waited for (bgOf)
const WAITS_MS = 2_000; // how often the engine's "waits" and "cycles" records (engine.lua) are read, and the macros file if it changed
const NOT_STARTED_MS = 10 * 60_000; // a queued agent job with no run this long after it was set, its cel not busy, is told once
const QUEUED_MS = 30_000; // a queued record whose formula isn't in the macros file yet (rexcel set writes it first)
const RECONCILE_MS = 30_000; // how often an idle cel's open job is checked against its transcript and its foreground
const SHELL_MS = 10_000; // how long a cel must sit at a bare shell before its job closes "ended"
const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "nu"]);
// Whether a foreground process (com.superlogical.terminal.process) is a bare shell, as engine.lua is_shell says.
const isShell = (p) => !!p && (SHELLS.has(String(p.name ?? "").replace(/^-/, "").split("/").at(-1)) || String(p.argv0 ?? "").startsWith("-"));
const EXCERPT_LINES = 15;
// Background work of the agent's own, as Rex's status says it ("1 monitor still running") or Claude Code's footer shows
// it ("⏵⏵ auto mode on · 1 monitor · ↓ to manage"; "2 shells still running").
const BG_KINDS = String.raw`(?:background\s+)?(?:monitors?|shells?|bash(?:es)?|tasks?|agents?)`;
const BG_STATUS = new RegExp(String.raw`\b(\d+)\s+${BG_KINDS}\s+still\s+running\b`, "i");
const BG_FOOTER = new RegExp(String.raw`(?:·\s*(\d+)\s+${BG_KINDS}\b)|(?:\b(\d+)\s+${BG_KINDS}\s+still\s+running\b)`, "i");
const LATE_MS = 6 * 3_600_000; // how long after a "lease expired" close its transcript is still read for a result line
const LATE_EVERY_MS = 60_000; // how often
const EVENTS_KEPT = 200;
// Never jobs, whatever the macros file says: the sheet's fixed panes.
const NEVER_LABELS = new Set(["macro", "log"]);

const rexRun = (args, timeout = 5000) =>
	new Promise((resolve) =>
		execFile("rex", args, { timeout, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? undefined : out)),
	);

export const SUPERVISE = { leaseMin: 10, fails: 3, windowHours: 24, settleMin: 5 };
const readJson = (path, fallback) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return fallback;
	}
};
const time = (at) => new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const oneLine = (s, n = 200) => {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
// A formula with its addresses blanked, so a job the engine renamed (address and -b refs rewritten) is still found.
const shape = (f) => String(f).replace(/[01]*\.[01]*/g, "#");

// The last DONE:, VERIFIED: or FAILED: line on a screen, with the lines Claude Code hard-wrapped it onto joined back.
export const lastMark = (s) => {
	const lines = String(s ?? "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = lines[i].match(/^([\s⏺●│>]*)((?:DONE|VERIFIED|FAILED):.*)$/);
		// A checker's own formula, wrapped on screen, can put "VERIFIED: or FAILED:" at a line start: not a verdict.
		if (!m || /^VERIFIED: or FAILED:/.test(m[2].trim())) continue;
		const indent = " ".repeat(m[1].length);
		let t = m[2].trim();
		for (let j = i + 1; j < lines.length && j < i + 8 && indent && lines[j].startsWith(indent) && lines[j].trim() && !/^\s/.test(lines[j].slice(indent.length)); j++)
			t += ` ${lines[j].trim()}`;
		return t.slice(0, 400);
	}
	return undefined;
};
const markOutcome = (mark) => mark?.match(/^(DONE|VERIFIED|FAILED):/)?.[1];

// A message formula's message, as typed into the agent (after "> " and a "/clear |").
const messageOf = (formula) =>
	String(formula ?? "")
		.replace(/^>\s*/, "")
		.replace(/^\/clear\s*\|\s*/, "")
		.replace(/\s+/g, " ")
		.trim();
// The screen after the last echo of a job's message: the prompt line carrying it ("❯ " in Claude Code, "> " in a
// stand-in) and the lines it wrapped onto, matched against the whole message, not its first words (two
// messages can share a long first line). Wrapped lines are joined and compared
// with all whitespace dropped, since a wrap can fall inside a word (a long path) or at a space. An echo cut off by the
// screen's bottom counts for as much as the screen shows. undefined when no echo is on screen (the caller falls back).
const squeeze = (s) => String(s ?? "").replace(/\s+/g, "");
// Whether a text (the Stop hook's last message: whitespace collapsed, its tail kept) ends on a mark.
const endsOn = (text, mark) => !!text && !!mark && squeeze(text).endsWith(squeeze(mark).slice(-200));
export const sinceMessage = (shown, formula) => {
	const want = squeeze(messageOf(formula));
	if (!want) return undefined;
	const lines = String(shown ?? "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		let got = squeeze(lines[i].replace(/^[\s❯>]*/, ""));
		if (!got || !want.startsWith(got)) continue;
		let j = i;
		while (got !== want && j + 1 < lines.length) {
			const next = squeeze(lines[j + 1]);
			if (!next) break; // a blank line ends an echo
			if (!want.startsWith(got + next)) break;
			got += next;
			j++;
		}
		if (got === want) return lines.slice(j + 1).join("\n");
		if (j === lines.length - 1 && got.length >= 20) return ""; // the echo runs off the screen's bottom: nothing after it yet
	}
	return undefined;
};
// The last prompt Claude Code echoed ("❯ text"), skipping its empty input box.
const lastPrompt = (shown) =>
	String(shown ?? "")
		.split("\n")
		.filter((l) => l.startsWith("❯"))
		.map((l) => l.slice(1).trim())
		.filter(Boolean)
		.at(-1);

// exec (tests): runs a rex command (args) and resolves its stdout; listen: false (tests) starts no stream or timer.
// claude: where Claude Code keeps its sessions (the token join), default ~/.claude/projects.
export const startEvents = ({
	home,
	session = process.env.REXCEL_SESSION || "rexcel",
	deliver,
	log = console.log,
	rex: health,
	busy = () => false,
	onError,
	onOk,
	exec = rexRun,
	listen: streaming = true,
	now: clock = Date.now,
	claude,
	containGrace = CONTAIN_GRACE_MS, // tests: a closed job's cleanup sooner
}) => {
	const run = exec;
	const store = openStore(home);
	const macrosPath = `${home}/macros`;
	const settings = () => ({ ...SUPERVISE, ...readJson(`${home}/supervise.json`, {}) });

	// ---- The sheet: block id <-> cel address ----
	const labels = new Map(); // block -> address
	let blocks = new Set(); // blocks open now
	const refreshView = async () => {
		const out = await run(["api", "call", "-s", session, "session.view"]);
		if (!out) return undefined;
		const open = new Set();
		const walk = (v) => {
			if (Array.isArray(v)) return v.forEach(walk);
			if (v && typeof v === "object") {
				if (typeof v.block_id === "string") {
					open.add(v.block_id);
					if (typeof v.label === "string") labels.set(v.block_id, v.label);
				}
				Object.values(v).forEach(walk);
			}
		};
		walk(JSON.parse(out));
		blocks = open;
		return open;
	};
	const blockAt = (addr) => {
		for (const [b, l] of labels) if (l === addr && blocks.has(b)) return b;
		return undefined;
	};
	const eligible = (block) => block && !NEVER_LABELS.has(labels.get(block));

	// ---- Records ----
	const event = (job, kind, text) => {
		job.events = [...(job.events ?? []), { at: clock(), kind, ...(text && { text: oneLine(text, 300) }) }].slice(-EVENTS_KEPT);
	};
	// A record closed on disk since this watcher read it (rexcel stop closes one while a run end may be read here) is
	// never written over by a copy that doesn't carry that same close.
	// Nor does a copy read before `rexcel land`, cleanupJob, tidy, revert, --replace or `rexcel fix` wrote theirs take
	// their fields away: what the disk has
	// of EXTERNAL and this copy lacks is kept, and a git dir the disk says went (gitDirWas) is not written back.
	const save = (job) => {
		const disk = store.read(job.id);
		if (disk?.closed && disk.closed !== job.closed) return job;
		if (disk) {
			for (const k of EXTERNAL) if (disk[k] !== undefined && job[k] === undefined) job[k] = disk[k];
			if (disk.gitDirWas && !disk.gitDir) delete job.gitDir;
		}
		return store.write(job);
	};
	// Its Claude Code hooks' file read on into job.hooks and its timeline (hooks.mjs). Returns whether the record changed
	// (the caller saves). Each read also tells engine.lua what the hooks say of background work, in the log_state store
	// "background" (block -> { at: when read, n: background tasks, pending: its turn's Stop not read yet, job }), which
	// the engine reads each second; it trusts an entry only if read after its cel last began working (else it waits for
	// one, briefly) and within TODO_SET_MS. A closed job's entry goes (finish reads its hooks once more).
	const hooksOf = (job) => {
		const changed = readHooks(job, { home, event, old: job.continues ? store.read(job.continues) : undefined, now: clock() });
		const t = turnOf(job.hooks);
		if (!job.block || (!t && !job.closed)) return changed;
		try {
			if (job.closed && getRecord("background", job.block, undefined, home)?.job !== job.id) return changed;
			const now = clock();
			dropOlder("background", now - DAY_MS, home);
			if (job.closed) del("background", job.block, home);
			else setRecord("background", job.block, { at: now, n: t.background ?? 0, ...(!t.ended && { pending: true }), job: job.id }, home, now);
		} catch (e) {
			log("events: background record not written", e);
		}
		return changed;
	};
	// The engine's records (engine.lua), key -> entry; {} if log.sqlite can't be read just now.
	const engineRecords = (name) => {
		try {
			return byKey(name, home);
		} catch (e) {
			log(`events: the engine's ${name} records not read`, e);
			return {};
		}
	};
	// Background tasks an agent idle at its prompt still runs, from its last Stop hook (read on now): 0 with no hooks (an
	// old Claude Code: as without background work), undefined while its turn's Stop is late, until HOOK_LATE_MS after
	// since (when it went idle): then 0, so a missed hook (an interrupt fires none) never holds a run open.
	const bgOf = (job, since) => {
		if (hooksOf(job)) save(job);
		const t = turnOf(job.hooks);
		if (!t) return 0;
		if (t.ended) return t.background;
		return since !== undefined && clock() - since > HOOK_LATE_MS ? 0 : undefined;
	};
	// The same, waiting up to 3 s for a late Stop (the status can reach this watcher before the hook's line).
	const bgSoon = async (job) => {
		for (let i = 0; ; i++) {
			const n = bgOf(job);
			if (n !== undefined || i >= 12) return n;
			await new Promise((r) => setTimeout(r, 250));
		}
	};
	// ---- Waiting on background work of its own ----
	// Whether the cel still shows background work running, { n, src } or undefined: Rex's status first (its root record's
	// "N monitors still running", or a background task's own record, working), else the screen's footer.
	const bgShown = async (block) => {
		try {
			const recs = JSON.parse((await run(["api", "call", "-s", session, "com.superlogical.terminal.program_status", JSON.stringify({ block_id: block })])) ?? "{}").records ?? [];
			const m = String(recs.find((r) => !r.id)?.msg ?? "").match(BG_STATUS);
			const kids = recs.filter((r) => r.id && r.state === "working").length;
			if (m || kids) return { n: m ? Number(m[1]) : kids, src: "Rex's status" };
		} catch {}
		const foot = String((await screen(block)) ?? "")
			.split("\n")
			.map((x) => x.trim())
			.filter(Boolean)
			.slice(-3)
			.join("\n");
		const f = foot.match(BG_FOOTER);
		return f ? { n: Number(f[1] ?? f[2]), src: "the screen's footer" } : undefined;
	};
	// What an agent idle at its prompt waits on, { n, src } or undefined (not waiting: working, blocked, or idle with
	// nothing running). The hooks first: its last Stop came after its last prompt with background tasks, and no
	// PermissionRequest since. Quiet past TODO_SET_MS (a long monitor fires no hook until it ends; a wake turn's hooks can
	// be lost), they hold only while Rex's status or the footer still shows the work. No hooks at all (an old Claude Code):
	// Rex's status or the footer alone.
	const waitingOn = async (job, now = clock()) => {
		if (job.kind !== "agent" || !job.block) return undefined;
		const t = turnOf(job.hooks);
		if (!t) return bgShown(job.block);
		if (t.blocked || !t.ended || !(t.background > 0)) return undefined;
		const quiet = now - (job.hooks.lastAt ?? 0);
		if (quiet < TODO_SET_MS) return { n: t.background, src: "its Stop hook" };
		const seen = await bgShown(job.block);
		return seen && { n: seen.n, src: `its Stop hook (no hook for ${Math.round(quiet / 60_000)} min; ${seen.src} still shows it)` };
	};
	// A running agent job found waiting: held (job.bg, as an idle cel with background work is: the tick's background path
	// ends its run once that work is gone, or on a verdict that stands), its bell's blocked undone, no stuck reading.
	// One "waiting" event per hold. Returns whether it holds.
	const holdWaiting = async (job, l, now = clock()) => {
		const running = job.kind === "agent" && job.outcome === "running" && job.runs?.at(-1) && !job.runs.at(-1).end;
		if (!running || (l.state === "blocked" && !l.belled)) return false;
		if (job.bg && !l.waiting) return true; // idle with background work already (runEnded)
		const w = await waitingOn(job, now);
		if (!w) return false;
		if (l.belled) {
			l.state = l.belled;
			delete l.belled;
		}
		l.stuck = undefined;
		if (!l.waiting) {
			l.waiting = { at: now, src: w.src };
			job.bg ??= now;
			event(job, "waiting", `idle on background work of its own (${w.n}), from ${w.src}: not blocked, no lease`);
			save(job);
		}
		return true;
	};
	// A hold whose background work has ended, or whose agent works again (a new prompt): the run goes on as it was.
	const unhold = (job, l, why) => {
		if (!l.waiting) return;
		delete l.waiting;
		delete job.bg;
		Object.assign(l, { stuck: undefined, screen: undefined, screenAt: clock() }); // the lease counts from now
		event(job, "working", `no longer waiting: ${why}`);
		save(job);
	};
	// A hold its agent's hooks say is over (a new turn: a prompt after its last Stop, or a PermissionRequest since) ends
	// at once, before any blocked check reads job.bg (seen only
	// by its PermissionRequest hook and bell, was dropped by blockedBy while job.bg held, then told 12 min later as "lease
	// expired"). So the prompt is told once, promptly, with its own reason. Call after hooksOf.
	const unholdOnTurn = (job, l) => {
		if (!l.waiting) return;
		const t = turnOf(job.hooks);
		if (t && (t.blocked || !t.ended)) unhold(job, l, t.blocked ? `its PermissionRequest hook (${t.blocked})` : "a new turn");
	};
	// The open job on a block (the newest, should two claim it).
	const jobOn = (block) => store.open().filter((j) => j.block === block).at(-1);

	// ---- Continuing records ----
	// RESIDUE: what a record that continues another takes from it (jobs.mjs residueOf/heldBy read these).
	const RESIDUE = ["block", "agent", "start", "cwd", "cwdAt", "brief", "todo", "from", "origin", "model", "contained", "worktree", "gitDir", "branch", "repo", "base", "briefCopy", "uncontained", "agentPid"];
	const OWN = ["contained", "worktree", "gitDir", "branch", "repo", "base", "briefCopy", "agentPid"]; // a rerun's: the rest it has
	// carried: the keys it took (an unsure link, undone when the cel turns out to be another: confirmLinks).
	const carry = (job, old, keys = RESIDUE, { unsure = false } = {}) => {
		const took = [];
		for (const k of keys) if (old[k] !== undefined && job[k] === undefined) (job[k] = old[k]), took.push(k);
		job.continues = old.id;
		old.continuedBy = job.id;
		// Its scratch is the old one's, unless it has its own container or git dir (a replacing record set with its own):
		// then the lineage (heldBy) holds the old one's, and its cleanup takes the old one's after its own (cleanupJob).
		if ((old.contained || old.gitDir || old.scratch) && job.scratch === undefined && (!job.contained || took.includes("contained")) && (!job.gitDir || took.includes("gitDir")))
			(job.scratch = old.scratch ?? `${home}/contained/${old.id}`), took.push("scratch");
		job.carried = took;
		if (unsure) job.continuesUnsure = true;
		event(job, "continues", `job ${old.id} (cel(${old.addr}), closed ${old.closedBy ?? old.outcome}): its agent, worktree, scratch and container are this job's now`);
		event(old, "continued", `by job ${job.id} in cel(${job.addr})`);
		save(old);
	};
	// The record a new formula continues: one closed "removed" in this pass (else in the last CONTAIN_GRACE_MS, before
	// its residue went), not continued yet, an agent's, whose formula has the same shape, and whose block:
	//   reads this address now (sure: the engine renamed it), or
	//   is still open and still reads the old one's address, no open cel reading this one yet (the macros file changed
	//     before rex reported the new label: the common case), or
	//   has no label read yet (a watcher restarted).
	// The last two are a guess, so only one to one: one such record, one such new formula (sameShape: how many of the
	// pass's unclaimed formulas have this shape), and no open record on that block. The link is marked unsure until the
	// block's label reads the new address (confirmLinks); a cel at the new address on another block undoes it.
	const continued = (addr, formula, removedNow, now, sameShape = 1) => {
		const recent = store.all().filter((j) => j.closedBy === "removed" && j.closed && now - j.closed < CONTAIN_GRACE_MS && !removedNow.some((k) => k.id === j.id));
		const base = (j) => !j.continuedBy && shape(j.formula) === shape(formula) && j.kind === "agent" && !store.all().some((k) => k.continues === j.id);
		const cands = [...removedNow, ...recent].filter(base);
		const sure = cands.filter((j) => j.block && labels.get(j.block) === addr).at(-1);
		if (sure) return { was: sure };
		const lagging = (j) => j.block && blocks.has(j.block) && labels.get(j.block) === j.addr && !blockAt(addr);
		const unread = (j) => !j.block || !labels.has(j.block);
		const guess = cands.filter((j) => (lagging(j) || unread(j)) && !(j.block && store.open().some((k) => k.block === j.block)));
		if (guess.length !== 1 || sameShape !== 1) return undefined;
		return { was: guess[0], unsure: true };
	};
	// An unsure link (continued) settles once the cel's label is read: its block reading the new address confirms it; a
	// cel at the new address on another block means the old record's cel was another, so the link is undone (what it
	// carried taken back) and the old record's own cleanup runs again.
	const confirmLinks = () => {
		for (const job of store.open()) {
			if (!job.continuesUnsure) continue;
			if (job.block && labels.get(job.block) === job.addr) {
				delete job.continuesUnsure;
				event(job, "continues", `confirmed: cel(${job.addr}) is block ${job.block}, job ${job.continues}'s`);
				save(job);
				continue;
			}
			const b = blockAt(job.addr);
			if (!b || b === job.block) continue;
			const old = store.read(job.continues);
			for (const k of job.carried ?? []) delete job[k];
			event(job, "continues", `undone: cel(${job.addr}) is block ${b}, not job ${job.continues}'s ${old?.block ?? "cel"}`);
			Object.assign(job, { block: b, agent: job.kind === "agent" ? "claude" : "shell" });
			delete job.continues;
			delete job.continuesUnsure;
			delete job.carried;
			save(job);
			if (old) {
				delete old.continuedBy;
				event(old, "continued", `not by job ${job.id} after all (its cel is another)`);
				save(old);
				if (old.contained || old.worktree || old.agentPid) unContain(old);
			}
		}
	};
	// ---- The registry: the macros file ----
	let macrosText; // the file as last read (undefined until the first read, whose formulas are adopted, not new)
	const macrosChanged = () => {
		try {
			return readFileSync(macrosPath, "utf8") !== macrosText;
		} catch {
			return macrosText !== "" && macrosText !== undefined;
		}
	};
	const syncMacros = async () => {
		let text = "";
		try {
			text = readFileSync(macrosPath, "utf8");
		} catch {}
		const first = macrosText === undefined;
		const changed = text !== macrosText;
		macrosText = text;
		const formulas = parseMacros(text);
		const now = clock();
		if (changed) await refreshView();
		const claimed = new Set(); // addresses an open job already stands for
		const replaced = []; // closed below, once the job that replaced each has its record
		const removedNow = []; // closed "removed" in this pass: a renamed formula below may continue one
		const open = store.open();
		for (const job of open) {
			// `rexcel set --replace` with the very same line: the engine sees no change and runs nothing new, so the run
			// going on is the new record's; else both records stay open, both claiming the formula.
			const by = job.replacedBy && store.read(job.replacedBy.job);
			if (by && !by.closed && by.addr === job.addr && by.formula === job.formula && formulas.get(job.addr) === job.formula) {
				handOver(job, by);
				continue;
			}
			if (formulas.get(job.addr) === job.formula) {
				claimed.add(job.addr);
				continue;
			}
			// Renamed by the engine: its block now has another address, whose formula is this one, renamed.
			const at = job.block && labels.get(job.block);
			if (at && at !== job.addr && formulas.has(at) && shape(formulas.get(at)) === shape(job.formula)) {
				event(job, "renamed", `cel(${job.addr}) -> cel(${at})`);
				Object.assign(job, { addr: at, formula: formulas.get(at) });
				save(job);
				claimed.add(at);
				continue;
			}
			// Its -b refs rewritten by the engine (a cel it reads was split or moved: 1.001 -> 1.0010): the same job, reading
			// the new address. Not a replacement, unless `rexcel set` queued exactly the new line here; else a rewrite
			// would close a running checker "replaced" and open a record that never sees its run.
			const now_ = formulas.get(job.addr);
			if (now_ !== undefined && shape(now_) === shape(job.formula) && !open.some((j) => j.id !== job.id && j.addr === job.addr && j.formula === now_)) {
				event(job, "renamed", `reads ${refsOf(now_).map((a) => `cel(${a})`).join(", ") || "no cel"} now (was ${refsOf(job.formula).map((a) => `cel(${a})`).join(", ")})`);
				job.formula = now_;
				if (job.checks) job.checks = refsOf(now_)[0];
				save(job);
				claimed.add(job.addr);
				continue;
			}
			// rexcel set writes its queued record a moment before the formula. Only its records wait for the file: one this
			// watcher opened from the file (setBy macros or rerun, or adopted) was there already, so another formula there now
			// replaced it. `echo shell-ok` written 1s after the cycle formula's job opened kept that job
			// (queued, under QUEUED_MS); its run went to the old job and its own job, opened 10s later, stayed queued.
			if (job.outcome === "queued" && !job.setBy && !job.adopted && now - (job.set ?? 0) < QUEUED_MS) {
				claimed.add(job.addr);
				continue;
			}
			if (formulas.has(job.addr)) replaced.push(job);
			else {
				finish(job, "removed");
				removedNow.push(job);
			}
		}
		// A job that ended on its own (DONE:, exit, ...) still stands for its formula while the formula stays.
		const latest = new Map();
		for (const j of store.all()) latest.set(j.addr, j);
		for (const [addr, j] of latest) {
			if (!j.closed || j.closedBy === "replaced" || j.closedBy === "removed") continue;
			const at = j.block && labels.get(j.block);
			if (at && at !== addr && formulas.has(at) && shape(formulas.get(at)) === shape(j.formula) && !claimed.has(at)) {
				Object.assign(j, { addr: at, formula: formulas.get(at) }); // renamed by the engine after it ended
				save(j);
				claimed.add(at);
			} else if (formulas.get(addr) === j.formula) claimed.add(addr);
		}
		for (const [addr, formula] of formulas) {
			if (claimed.has(addr)) continue;
			// A formula nobody queued: typed in the macro bar, edited by hand, or there before this watcher started.
			const set = first ? undefined : now;
			const job = { id: jobId(now, addr), ...describe(addr, formula), set, outcome: "queued", runs: [], events: [] };
			// The engine renamed a cel and this pass missed it (its label not read yet), so the job closed
			// "removed" and its formula, renamed, has no record: the new record continues the old one. It carries the old
			// one's id (continues), agent, worktree, scratch and container, so the old one's residue is held while it is
			// open (jobs.mjs heldBy) and goes when it closes. Tidy took a running job's scratch this way.
			const sameShape = [...formulas].filter(([a, f]) => !claimed.has(a) && shape(f) === shape(formula)).length;
			const link = continued(addr, formula, removedNow, now, sameShape);
			if (!set) job.adopted = true;
			else job.setBy = "macros"; // its set is when this watcher noticed it (jobs.mjs resultFrom)
			while (store.read(job.id)) job.id += "+";
			if (link) carry(job, link.was, RESIDUE, { unsure: link.unsure });
			save(job);
		}
		// A replaced job names the job set in its place (`rexcel set --replace` names it already).
		for (const job of replaced) {
			const by = store
				.all()
				.filter((j) => j.id !== job.id && j.addr === job.addr && j.formula === formulas.get(job.addr))
				.at(-1);
			if (by && !job.replacedBy) {
				job.replacedBy = { job: by.id, name: by.name, at: by.set ?? now };
				event(job, "replaced", `by ${by.name} (job ${by.id})`);
			}
			finish(job, "replaced");
		}
		// Cels that exist now: their blocks.
		confirmLinks();
		for (const job of store.open()) {
			if (job.block) continue;
			const b = blockAt(job.addr);
			if (!b || !eligible(b)) continue;
			job.block = b;
			job.agent ??= job.kind === "agent" ? "claude" : "shell";
			save(job);
		}
	};

	// ---- Where the agent really ran ----
	// The engine writes its "cwds" records (engine.lua record_cwd) when it delivers a message formula: address ->
	// { formula, cwd, at, warn }. Its cwd becomes the job's (what `rexcel set --cwd` asked for may not be where the
	// agent was), and its warn ("agent runs in X, not DIR") goes on the record and among its events. Read at each run's
	// start, each watchdog tick and at reconnect; each entry lands once, on the last job of that formula set before it.
	// held: a record the caller holds and will save itself (it gets the change, not a copy that its save would undo).
	const agentCwds = (held) => {
		const all = engineRecords("cwds");
		for (const [addr, e] of Object.entries(all)) {
			if (!e || typeof e.cwd !== "string" || typeof e.at !== "number") continue;
			let job = store
				.all()
				.filter((j) => j.addr === addr && j.formula === e.formula && j.kind === "agent" && (j.set ?? 0) <= e.at)
				.at(-1);
			if (held && job?.id === held.id) job = held;
			if (!job || job.cwdAt === e.at) continue;
			const was = job.cwd;
			Object.assign(job, { cwd: e.cwd, cwdAt: e.at });
			if (e.want) job.cwdWanted = e.want;
			if (e.warn) {
				job.warning = e.warn;
				event(job, "agent-cwd", e.warn);
			} else if (was !== e.cwd) event(job, "agent-cwd", `agent runs in ${e.cwd}`);
			// The model it ran on (engine.lua running_model), and the mismatch when --model asked for another.
			if (typeof e.model === "string") job.model = e.model;
			if (e.modelWant) {
				Object.assign(job, { modelWanted: e.modelWant, modelWarning: e.modelWarn });
				event(job, "agent-model", e.modelWarn);
			}
			save(job);
		}
	};

	// ---- Waiting on its inputs ----
	// The engine writes its "waits" records (engine.lua waiting) while a formula waits for a cel it reads to settle:
	// address -> { formula, on, since }. Its open job shows outcome "waiting" and waitingOn (e.g. "1.00"), with a
	// "waiting" event; when the wait ends it goes back to the outcome it had (queued, or a checker's last verdict).
	// Quiet: log hears nothing of it. Read every WAITS_MS, at each watchdog tick and at reconnect.
	//
	// The engine writes its "cycles" records (engine.lua cycle) for each formula that depends on itself: address ->
	// { formula, line, at }. It never runs, so its open job's outcome is "#CYCLE" with the line as its result (log hears
	// it once); once the cycle is gone it goes back to queued. Read with "waits" (every WAITS_MS, each tick, at reconnect).
	const agentCycles = () => {
		const all = engineRecords("cycles");
		for (const job of store.open()) {
			const c = all[job.addr];
			const line = c && typeof c === "object" && c.formula === job.formula && typeof c.line === "string" ? c.line : undefined;
			if (line && job.outcome !== "#CYCLE") {
				Object.assign(job, { outcome: "#CYCLE", result: oneLine(line, 400) });
				delete job.waitingOn;
				delete job.waitedFrom;
				event(job, "cycle", line);
				save(job);
				tell(job, "#CYCLE", line, { sep: " · " });
			} else if (!line && job.outcome === "#CYCLE") {
				event(job, "cycle over");
				job.outcome = "queued";
				delete job.result;
				save(job);
			}
		}
	};
	// The engine writes its "gone" records (engine.lua gone) for each formula reading a cel that exists nowhere (closed,
	// or split away under a name nothing has now): address -> { formula, line, at }. Its open job fails at once with that
	// line ("FAILED: cel(1.001) is gone (split into 1.0010, 1.0011); set the reader again"), and log hears it.
	const agentGone = () => {
		const all = engineRecords("gone");
		for (const job of store.open()) {
			const g = all[job.addr];
			if (!g || typeof g !== "object" || g.formula !== job.formula || typeof g.line !== "string") continue;
			const at = clock();
			event(job, "gone", g.line);
			const errLine = endRun(job, "FAILED", g.line, at);
			Object.assign(job, { outcome: "FAILED", result: oneLine(g.line, 400), end: at });
			delete job.waitingOn;
			delete job.waitedFrom;
			tell(job, "failed", g.line.replace(/^FAILED:\s*/, ""));
			if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
			finish(job, "FAILED", g.line, at);
		}
	};
	let waitsText;
	const agentWaits = (force = false) => {
		agentGone();
		agentCycles();
		const all = engineRecords("waits");
		const text = JSON.stringify(all);
		if (!force && text === waitsText) return;
		waitsText = text;
		for (const job of store.open()) {
			if (job.outcome === "#CYCLE") continue;
			const w = all[job.addr];
			const on = w && typeof w === "object" && w.formula === job.formula && typeof w.on === "string" ? w.on : undefined;
			if (on && (job.outcome !== "waiting" || job.waitingOn !== on)) {
				if (job.outcome !== "waiting") job.waitedFrom = job.outcome;
				Object.assign(job, { outcome: "waiting", waitingOn: on });
				event(job, "waiting", `waiting on ${on}`);
				save(job);
			} else if (!on && job.outcome === "waiting" && job.waitingOn) {
				event(job, "wait over", `${job.waitingOn ?? "its inputs"} settled`);
				job.outcome = job.waitedFrom ?? "queued";
				delete job.waitingOn;
				delete job.waitedFrom;
				// Its clock for "no program status" starts now, not when it was set.
				if (job.block) liveFor(job.block, job).spawned = clock();
				save(job);
			}
		}
	};

	// ---- Live state, per block, for its current job only ----
	// { job (id), state, stateAt, screen, screenAt, stuck, expired, armed, msg }
	const live = new Map();
	const liveFor = (block, job, { last } = { last: stateOf.get(block) }) => {
		let l = live.get(block);
		if (l?.job === job.id) return l;
		// A new job starts from the cel's last known root status, not from nothing: begun again empty, a job set
		// seconds after another on the same block would read "no program status" and expire while it worked. A new job on a cel still working on the last one waits
		// for it to stop before its own run can start. (A shell job's runs are its formula's own statuses: it starts from none.)
		const was = l?.state ?? (job.kind === "agent" ? last : undefined);
		l = { job: job.id, armed: was !== "working" && was !== "blocked", spawned: job.set ?? clock(), state: was, stateAt: clock() };
		live.set(block, l);
		return l;
	};

	// ---- Sightings: when this watcher saw each cel start working ----
	// A screen has no timestamps, so a mark read off it is a job's only if this watcher saw the cel start working (a
	// status change to working, a run of the job's own starting, or a run already working at reconnect that Rex says
	// began then) at or after the job's set time (jobs.mjs resultFrom). Kept per block, across jobs: a cel working on the
	// last job when the new one is set gives no sighting until it starts again. An exit forgets the cel's status. A job 2 s old took the previous run's DONE: off the screen.
	const workingAt = new Map(); // block -> when it last started working
	const stateOf = new Map(); // block -> its last root status
	const sighted = (block, state, at = clock()) => {
		if (state === "working" && stateOf.get(block) !== "working") workingAt.set(block, at);
		stateOf.set(block, state);
	};
	const vetted = new Set(); // jobs adoptEnded let a screen mark through on the engine's delivery time
	const sawWorkSince = (block, job) => (workingAt.get(block) ?? -Infinity) >= (resultFrom(job) ?? Infinity);

	// ---- Delivery ----
	// deliver(text, notes, at): text for the main chat; notes, each with its line and, for a job set with a setter, from
	// (the log thread to tell as well).
	let pending = [];
	let timer;
	const flush = async () => {
		timer = undefined;
		if (busy()) return void (timer = setTimeout(() => flush().catch((e) => log("events: flush failed", e)), 3000)); // held here, not in log's queue
		const notes = pending.splice(0);
		if (!notes.length) return;
		const at = clock();
		const lines = notes.map((n) => {
			const head = `[job · ${time(n.at)} · cel(${n.addr}) · ${n.name}${n.todo ? ` · todo ${n.todo}` : ""}] ${n.kind}${n.text ? `${n.sep ?? ": "}${n.text}` : ""}`;
			n.line = n.excerpt ? `${head}\n${n.excerpt.replace(/^/gm, "    ")}` : head;
			return n.line;
		});
		const ids = [...new Set(notes.map((n) => n.id))];
		const text = `${lines.join("\n")}\n(Rexcel jobs, not the user. Records: ${ids.map((i) => `jobs/${i}.json`).join(", ")})`;
		Promise.resolve(deliver(text, notes, at)).catch((e) => log("events: deliver failed", e));
	};
	const tell = (job, kind, text, { excerpt, sep } = {}) => {
		pending.push({ id: job.id, addr: job.addr, name: job.name, todo: job.todo, ...(job.from && { from: job.from }), kind, text: text && oneLine(text, kind === "#ERR" ? 320 : 300), excerpt, sep, at: clock() });
		timer ??= setTimeout(() => flush().catch((e) => log("events: flush failed", e)), BATCH_MS);
	};

	const screen = async (block) => (await run(["capture", "-s", session, "-b", block, "--trim"])) ?? "";
	const tail = (s, n = EXCERPT_LINES) =>
		s
			.split("\n")
			.map((l) => l.trimEnd())
			.filter((l) => l.trim())
			.slice(-n)
			.join("\n");
	// A shell job's result: its last line of output (not the prompt it returned to).
	const lastLine = (s) =>
		s
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && !/[%$#❯>]$/.test(l))
			.at(-1);

	// ---- Runs and outcomes ----
	// Records a run's end under the job (and the older ledger). Returns the #ERR line when this fail makes `fails`.
	const endRun = (job, outcome, result, at = clock()) => {
		const r = job.runs.at(-1);
		if (r && !r.end) Object.assign(r, { end: at, outcome, ...(result && { result: oneLine(result, 400) }) });
		else job.runs.push({ start: at, end: at, outcome, ...(result && { result: oneLine(result, 400) }) });
		const ok = outcome === "DONE" || outcome === "VERIFIED";
		const fail = ["FAILED", "lease expired", "exited", "closed"].includes(outcome);
		if (!ok && !fail) return undefined;
		const cfg = settings();
		const key = job.todo ?? job.name;
		if (ok) {
			if (job.todo) Promise.resolve(onOk?.(job.todo, job)).catch((e) => log("events: onOk failed", e));
			return undefined;
		}
		save(job);
		const fails = failStreak(store.all(), key, at, cfg.windowHours);
		job.retries = Math.max(0, fails.length - 1);
		if (fails.length < cfg.fails) return undefined;
		if (job.todo) Promise.resolve(onError?.(job.todo, { why: oneLine(result ?? outcome, 160), at, attempts: fails.map((f) => ({ at: f.end, result: "fail", why: f.result ?? f.outcome })) })).catch((e) => log("events: onError failed", e));
		return `${key} · ${fails.length} failures in ${cfg.windowHours}h · ${oneLine(result ?? outcome, 160)}`;
	};
	// Closes a job: its end, wall time and outcome (a standing job, one with -b refs, keeps its last verdict).
	// Replaced or lease expired mid-work, its closing event says it may have partly run (jobs.mjs partlyRun).
	const finish = (job, outcome, result, at = clock()) => {
		if (job.closed) return;
		// Replaced, removed, closed or expired: a result line its transcript already has is its outcome (
		// R1-R3 of re-plan: DONE in their transcripts, closed "replaced" an hour later while still "queued").
		if (["replaced", "removed", "closed", "lease expired"].includes(outcome) && !FINAL.has(job.outcome) && settleMark(job, at, `read as it closed ${outcome}`, { final: true }) && !job.checks)
			outcome = job.outcome;
		const partly = ["replaced", "lease expired", "ended"].includes(outcome) && partlyRun(job);
		if (job.runs?.at(-1) && !job.runs.at(-1).end) Object.assign(job.runs.at(-1), { end: at, outcome });
		const verdictKept = job.checks && ["VERIFIED", "FAILED"].includes(job.outcome);
		if (!FINAL.has(job.outcome) && !verdictKept) job.outcome = outcome;
		if (result !== undefined && !job.result) job.result = oneLine(result, 400);
		job.closed = at;
		job.closedBy = outcome;
		job.end ??= at;
		if (job.start) job.wall = job.end - job.start;
		event(job, "closed", partly ? `${outcome} · ${partly}` : outcome);
		hooksOf(job); // drained before unContain's cleanup takes a contained job's scratch
		save(job);
		live.delete(job.block);
		scheduleJoin(job);
		if (job.contained || job.worktree || job.agentPid) unContain(job);
	};
	// A job's own residue goes when it closes (jobs.mjs cleanupJob: its container, network, scratch,
	// browsers, and by its outcome its worktree and git dir), CONTAIN_GRACE_MS later so its last turn's transcript is
	// written; the cel keeps the screen it showed. By then a record that continues it (a rename's, a rerun's) holds the
	// residue, and cleanupJob leaves it all. Async: `jobs.mjs cleanup ID` runs in its own process; the watcher doesn't wait.
	// A data-repo job (job.data) that ended DONE or VERIFIED has its changes under its --cwd committed by
	// the Mac then, once its container is gone (`rexcel land JOB`: jobs.mjs landData, through stagedGit; nothing checked
	// out). One that failed is left as it is: its files stay as written, uncommitted, for the user or log to look at.
	const jobsEnv = { ...process.env, LOG_HOME: home, REXCEL_HOME: home };
	const uncontaining = new Set(); // the jobs whose cleanup this watcher has started (seed's sweep starts no second)
	const unContain = (job) => {
		uncontaining.add(job.id);
		const name = job.contained?.name ?? containerName(job.id);
		const commit = job.data && ["DONE", "VERIFIED"].includes(job.outcome);
		const cleanup = () =>
			execFile(process.execPath, [JOBS_MJS, "cleanup", job.id], { timeout: 300_000, env: jobsEnv }, (e, out, err) =>
				log(`events: job ${job.id} cleaned: ${e ? `failed: ${String(err || e.message).trim().split("\n").slice(-1)[0]}` : String(out).trim()}`),
			);
		setTimeout(() => {
			// What its hooks wrote in the grace (SessionEnd) before the scratch goes: the record as on disk, read on.
			try {
				const rec = store.read(job.id);
				if (rec && hooksOf(rec)) save(rec);
			} catch (e) {
				log(`events: job ${job.id}: its hooks not read before cleanup: ${e.message}`);
			}
			if (!commit) return cleanup();
			execFile(CONTAINER, ["rm", "-f", name], { timeout: 60_000 }, () =>
				execFile(CONTAINER, ["network", "rm", name], { timeout: 60_000 }, () => {
					log(`events: container ${name} removed (job ${job.id} closed)`);
					execFile(process.execPath, [JOBS_MJS, "land", job.id], { timeout: 300_000, env: jobsEnv }, (e, out, err) => {
						log(`events: data-repo job ${job.id}: ${e ? `not committed: ${String(err || e.message).trim().split("\n").slice(-1)[0]}` : String(out).trim()}`);
						cleanup();
					});
				}),
			);
		}, containGrace).unref?.();
	};
	// UnContain's timer is in memory, so a watcher restarted within its grace never ran
	// that cleanup (rexcel tidy would, 7 days on). At (re)connect: every job closed in the last day with residue it may
	// still hold and no cleanup or tidy recorded gets one, once per job per watcher.
	const sweepClosed = () => {
		for (const j of store.all())
			if (j.closed && !j.cleaned && !j.tidied && (j.contained || j.worktree || j.agentPid) && clock() - j.closed < DAY_MS && !uncontaining.has(j.id)) unContain(j);
	};
	// A result line in the job's transcript that its record doesn't have yet (markAt: the time of the last transcript
	// text recorded as a result): the run ends with it, as runEnded would have ended it. Not when it is interim (the
	// turn not finished, unless the cel is gone: final). A checker's lands as a verdict; the caller closes a builder.
	// Returns whether it applied one.
	const settleMark = (job, at = clock(), how = "transcript", { final = false, tr } = {}) => {
		if (job.kind !== "agent" || !job.block) return false;
		tr ??= transcriptResult(job, transcriptOpts(job));
		if (!tr?.mark || (!tr.ended && !final)) return false;
		if ((tr.textAt ?? 0) <= (job.markAt ?? 0)) return false;
		const open = job.runs?.at(-1) && !job.runs.at(-1).end;
		if (!open && job.markAt === undefined && oneLine(tr.mark, 400) === job.result) return false; // the screen gave it already
		const mark = oneLine(tr.mark, 400);
		const outcome = markOutcome(mark);
		const r = job.runs?.at(-1);
		let errLine;
		if (r?.end && r.outcome === "stopped") Object.assign(r, { outcome, result: mark });
		else {
			if (!r || r.end) job.runs = [...(job.runs ?? []), { start: job.start ?? Math.min(tr.textAt ?? at, at), adopted: true }];
			errLine = endRun(job, outcome, mark, at);
		}
		job.start ??= job.runs.at(-1).start;
		job["result-source"] = "transcript";
		job.markAt = tr.textAt ?? at;
		Object.assign(job, { outcome, result: mark, end: at });
		if (job.start) job.wall = at - job.start;
		delete job.bg;
		event(job, "run", `${mark} (${how})`);
		if (job.checks) verdict(job, outcome, mark, at);
		else if (outcome === "DONE" && job.verdict?.outcome === "VERIFIED") job.outcome = "VERIFIED";
		save(job);
		tell(job, outcome === "FAILED" ? "failed" : outcome === "VERIFIED" ? "verified" : "done", mark);
		if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
		return true;
	};
	// A record replaced by one with the very same formula on the same cel hands it its run and closes "replaced". The
	// message it ran on was typed before the new record was set, so the new one's set (where its result may start) is
	// the old one's.
	const handOver = (job, by) => {
		const r = job.runs?.at(-1);
		if (job.set && (!by.set || job.set < by.set)) Object.assign(by, { set: job.set, setFrom: job.id });
		if (r && !r.end) {
			job.runs = job.runs.slice(0, -1);
			by.runs = [...(by.runs ?? []), r];
			by.start ??= r.start;
			if (["queued", "waiting"].includes(by.outcome)) by.outcome = job.outcome === "waiting" ? "waiting" : "running";
			event(by, "working", `the run of ${job.id}, replaced by the same formula`);
		}
		by.block ??= job.block;
		by.agent ??= job.agent;
		if (job.cwdAt && !by.cwdAt) Object.assign(by, { cwd: job.cwd, cwdAt: job.cwdAt });
		// Linked like a rename's record. The agent, its container and worktree are the old record's,
		// so the new one holds that residue while it is open (jobs.mjs heldBy) and its cleanup takes it when it closes.
		if (!by.continues && !job.continuedBy) carry(by, job);
		save(by);
		event(job, "replaced", `by the same formula (job ${by.id}), which takes its run`);
		job.outcome = "replaced"; // its result, if any, is the new record's now
		finish(job, "replaced");
	};
	// Back at a bare shell without a result line: the job closes "ended", a failed run that may have partly run.
	const ended = (job, at = clock()) => {
		const partly = partlyRun(job);
		const why = `back at a shell without a result${partly ? ` · ${partly}` : ""}`;
		const errLine = endRun(job, "ended", why, at);
		job.outcome = "ended";
		tell(job, "ended", why);
		if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
		finish(job, "ended", why, at);
	};

	// A checker's verdict lands on its builder: the job on the cel it reads that ended last before it (or is open). A
	// builder still open (its end missed, "running" though its checker has VERIFIED it) is
	// settled from its transcript first, since a checker runs only once its builder has settled.
	const builderOf = (checker, at) => {
		const b = checker.checks && (blockAt(checker.checks) ?? undefined);
		return store
			.all()
			.filter((j) => j.id !== checker.id && (b ? j.block === b : j.addr === checker.checks) && (j.start ?? j.set ?? 0) <= at)
			.at(-1);
	};
	// The sha a checker checks: its builder's branch tip, read here on the Mac when the
	// checker's run starts, kept on that run. Its verdict carries it only if the tip is still there when the verdict lands.
	const tipOf = (j) => {
		if (!j?.repo || !j.branch) return undefined;
		// A contained job's branch is in its own git dir: its ref file, read by fs (no git runs there).
		if (j.gitDir) return jobRef(j.gitDir, `refs/heads/${j.branch}`) ?? undefined;
		// safegit's git.
		return sgitOut(j.repo, ["rev-parse", "--verify", "-q", `refs/heads/${j.branch}^{commit}`], { timeout: 10_000 }) || undefined;
	};
	const pinRun = (checker, at) => {
		const run = checker.checks && checker.runs?.at(-1);
		const b = run && builderOf(checker, at);
		const sha = b && tipOf(b);
		if (sha) run.checked = { job: b.id, sha };
	};
	const verdict = (checker, outcome, result, at) => {
		const target = builderOf(checker, at);
		if (!target) return;
		if (!target.closed && !target.checks && target.kind === "agent" && !FINAL.has(target.outcome) && settleMark(target, at, "after its checker's verdict"))
			finish(target, target.outcome, target.result, at);
		const pin = checker.runs?.at(-1)?.checked;
		const sha = pin?.job === target.id && tipOf(target) === pin.sha ? pin.sha : undefined;
		target.verdict = { outcome, result: oneLine(result, 400), at, job: checker.id, ...(sha && { sha }) };
		target.checks_n = (target.checks_n ?? 0) + 1;
		if (target.outcome === "DONE" && outcome === "VERIFIED") target.outcome = "VERIFIED";
		event(target, "verdict", `${outcome} by ${checker.name}`);
		save(target);
	};

	// An agent job's transcript (jobs.mjs transcriptResult), once Claude Code has finished writing its turn: it writes
	// the turn's end before it reports done, but a run end can be read a moment early, so an unfinished turn is read
	// again for up to 8 s. A turn end older than the cel's last start of work is an earlier turn's (the
	// PLAN-check: its turn before the background work had ended, so its final FAILED: wasn't written yet and the run was
	// taken as "stopped"): read again too. undefined: no transcript found.
	const transcriptOpts = (job) => ({
		...(claude && { root: claude }),
		others: store.all().filter((j) => j.id !== job.id && j.block === job.block && j.kind === "agent").map((j) => j.formula),
	});
	const transcriptOf = async (job) => {
		const since = workingAt.get(job.block) ?? 0;
		for (let i = 0; ; i++) {
			const t = transcriptResult(job, transcriptOpts(job));
			if (!t || (t.ended && (t.endedAt ?? Infinity) >= since - 1000) || i >= 16) return t;
			await new Promise((r) => setTimeout(r, 500));
		}
	};
	const ending = new Set(); // jobs whose run end is being read (a transcript read can wait): one reading at a time

	// ---- Verdicts that stand with background shells open ----
	// The log_state store "settled" (block -> { at (ms, when written), mark, shells, job }): engine.lua settles a cel it
	// holds (idle with background work) once this has an entry for it written after the hold began, and settles it again
	// (its readers rerun) for a newer one, a verdict corrected by its background work's news.
	const writeSettled = (block, e) => {
		const now = clock();
		try {
			dropOlder("settled", now - DAY_MS, home);
			setRecord("settled", block, { at: now, ...e }, home, now);
		} catch (err) {
			log("events: settled record not written", err);
		}
	};
	// block -> { id, at }: the job whose run closed on a verdict with background shells still open (its news follows).
	const standing = new Map();
	// block -> job id: a turn under way that is that background work's news, not a new run (no new message).
	const news = new Map();
	const stood = (block, job, mark, shells) => {
		standing.set(block, { id: job.id, at: clock() });
		writeSettled(block, { mark: oneLine(mark, 200), shells, job: job.id });
	};
	// Whether the engine typed this checker a message since its last run ended: its "cwds" record's delivery time of its formula
	// (none on record: the old rule, yes), or a /clear just typed (Claude Code works on a /clear before the message).
	const deliveredSince = async (job, block) => {
		const e = engineRecords("cwds")[job.addr];
		if (!e || e.formula !== job.formula || typeof e.at !== "number") return true;
		if (e.at > (job.runs?.at(-1)?.end ?? 0)) return true;
		return lastPrompt(await screen(block)) === "/clear";
	};
	// A news turn ended: the verdict stands (one event), or it ends on another verdict, which corrects the record (a
	// "fixed" event, log told, "settled" written again so the engine's readers run on the new verdict).
	const newsEnded = async (id, block, at = clock()) => {
		const job = store.read(id);
		if (!job) return;
		if ((await bgSoon(job)) > 0) return; // more background work still runs: its own news will come
		const shown = await screen(block);
		const tr = transcriptResult(job, transcriptOpts(job));
		const mark = tr ? tr.ended && tr.mark : lastMark(sinceMessage(shown, job.formula) ?? "");
		const outcome = mark && markOutcome(mark);
		if (tr?.textAt) job.markAt = Math.max(job.markAt ?? 0, tr.textAt); // the watchdog's reconcile doesn't take it again
		if (!outcome || outcome === markOutcome(job.result)) {
			event(job, "news", `its background work's news; the verdict stands${mark ? `: ${oneLine(mark, 160)}` : ""}`);
			return void store.write(job);
		}
		const was = job.outcome;
		const line = oneLine(mark, 400);
		const r = job.runs?.at(-1);
		if (r) Object.assign(r, { outcome, result: line });
		Object.assign(job, { outcome: outcome === "DONE" && job.verdict?.outcome === "VERIFIED" ? "VERIFIED" : outcome, result: line, ...(tr?.textAt && { markAt: tr.textAt }) });
		job.fixed = `${was} -> ${job.outcome}, after its background work (${new Date(at).toISOString()})`;
		event(job, "fixed", `${was} -> ${job.outcome} after its background work: ${line}`);
		if (job.checks) verdict(job, outcome, mark, at);
		store.write(job);
		tell(job, outcome === "FAILED" ? "failed" : outcome === "VERIFIED" ? "verified" : "done", `${line} (after its background work; the record said ${was})`);
		standing.set(block, { id: job.id, at });
		writeSettled(block, { mark: oneLine(mark, 200), shells: 0, job: job.id, corrected: was });
	};

	// Blocked (a permission or question): from the agent's status, its PermissionRequest hook (tick), or its bell. The record
	// and log hear it; the watchdog counts a lease from it (tick).
	// A prompt Claude Code times out itself ("will automatically block this request in 1:59, to avoid holding up an
	// unattended session": its dangerous-rm check, which no permission rule can allow) goes in the record only: it settles
	// within two minutes with no one's answer, and telling it woke the Workers thread for nothing (3, each gone
	// before anyone looked). If the run stays stuck past that, the lease and watchdog still hear it.
	const SELF_TIMEOUT = /will automatically block this request in \d/;
	const blocked = async (block, job, why) => {
		const shown = await screen(block);
		event(job, "blocked", why);
		save(job);
		if (SELF_TIMEOUT.test(String(shown ?? "").replace(/\s+/g, " "))) return void event(job, "untold", "Claude Code times this prompt out itself");
		tell(job, "blocked", why, { excerpt: tail(shown) });
	};
	// A run going (not idle on background work, not blocked already) marked blocked by its PermissionRequest hook or a bell,
	// as a blocked status would be. A hint, not a final mark: the result still comes from the transcript when the run ends.
	const blockedBy = async (job, l, why, now) => {
		const running = job.kind === "agent" && job.outcome === "running" && job.runs?.at(-1) && !job.runs.at(-1).end && !job.bg;
		if (!running || ["blocked", "done", "idle", "error"].includes(l.state)) return void save(job);
		l.belled = l.state ?? "working";
		Object.assign(l, { state: "blocked", stateAt: now, stuck: undefined, msg: why });
		await blocked(job.block, job, why);
	};

	// A blocked status from Rex. A permission one is told only once the agent's own PermissionRequest hook confirms it: auto
	// mode shows its check as a permission prompt for a moment and allows the call itself ("Allowed by auto mode"; the
	// transcript's permissionDecision source "config", reasonType "classifier"), and that fires no PermissionRequest hook,
	// while a prompt waiting on a person does (~6 s before the bell). Unconfirmed, it goes in the record only
	// (l.unconfirmed); the bell or the tick confirms it, or tells it anyway once it has held HOOK_LATE_MS (the fallback,
	// said so). A job with no hooks at all (an old Claude Code), or any other kind of block, is told at once as before.
	const statusBlocked = async (block, job, l, r, now) => {
		const why = [r.kind, r.msg].filter(Boolean).join(" · ");
		if (job.kind === "agent" && /permission/i.test(r.kind ?? why)) {
			if (hooksOf(job)) save(job);
			unholdOnTurn(job, l);
			if (turnOf(job.hooks)) {
				l.unconfirmed = { at: now, why };
				if (await confirmBlocked(job, l, now)) return;
				event(job, "unconfirmed", `${why}: no PermissionRequest hook yet, told once one comes (or in ${HOOK_LATE_MS / 1000} s)`);
				return void save(job);
			}
		}
		await blocked(block, job, why);
	};
	// An unconfirmed permission status (statusBlocked) confirmed by a PermissionRequest hook newer than the last answer, or
	// held HOOK_LATE_MS with none: told once. Returns whether it told.
	const confirmBlocked = async (job, l, now = clock()) => {
		const u = l.unconfirmed;
		if (!u || l.state !== "blocked") return false;
		const t = turnOf(job.hooks);
		const hooked = t?.blocked && t.blockedAt > (l.answeredAt ?? 0) && l.hookBlocked !== t.blockedAt;
		if (!hooked && now - u.at < HOOK_LATE_MS) return false;
		delete l.unconfirmed;
		if (hooked) l.hookBlocked = t.blockedAt;
		await blocked(job.block, job, hooked ? u.why : `${u.why} (no PermissionRequest hook in ${Math.round((now - u.at) / 1000)} s)`);
		return true;
	};

	// One run ended (working -> done / idle / error). Reads the transcript, else the screen, for the mark.
	// standing: the watchdog's call for a run idle with background work and a still screen for settleMin (tick): it ends
	// only on a mark that stands (the last text, fresh), whatever still runs in the background. bg: the background tasks
	// the caller read (bgOf), else read here.
	const runEnded = async (block, job, state, msg, shown, endedAt, opts) => {
		if (ending.has(job.id)) return;
		ending.add(job.id);
		try {
			await runEndedNow(block, job, state, msg, shown, endedAt, opts);
		} finally {
			ending.delete(job.id);
		}
	};
	const runEndedNow = async (block, job, state, msg, shown, endedAt, { standing = false, bg } = {}) => {
		const at = endedAt ?? clock();
		shown ??= await screen(block);
		if (job.kind === "shell") {
			const outcome = state === "error" ? "FAILED" : "DONE";
			const result = lastLine(shown) ?? msg;
			job.result = oneLine(result, 400);
			job.outcome = outcome;
			job.end = at;
			if (job.start) job.wall = at - job.start;
			const errLine = endRun(job, outcome, result, at);
			event(job, "run", `${outcome}${msg ? ` · ${msg}` : ""}`);
			save(job);
			if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
			// A formula that reads no other cel runs once: its job ends with that run, and log hears how. One that does
			// reruns whenever that cel settles, and stays quiet.
			if (!job.checks) {
				tell(job, outcome === "FAILED" ? "failed" : "done", `${result ?? ""}${msg ? ` (${msg})` : ""}`);
				finish(job, outcome, result, at);
			}
			return;
		}
		// A /clear (log handing the cel new work) ends a turn too: the last prompt on screen is the /clear, not a message.
		// (/clear doesn't empty the scrollback, so the screen above it still holds the cel's earlier work.)
		if (lastPrompt(shown) === "/clear") return;
		// The transcript first: its last text after this job's message, whose last line is the mark or isn't (a mark
		// quoted earlier, or an earlier job's in the same session, never counts; jobs.mjs). No transcript: the screen.
		// Only what follows this job's message is this run's: a mark above it (an earlier job's, scrollback /clear left)
		// is not, recorded or not. No echo found (wrapped away, shown as a paste): the old rule, a mark no record on this
		// block has yet is fresh, and the job says so (result-source: fallback).
		const tr = await transcriptOf(job);
		let mark;
		let fresh;
		if (tr) {
			job["result-source"] = "transcript";
			mark = tr.mark;
			fresh = !!mark && (tr.textAt ?? Infinity) > (job.markAt ?? 0);
		} else {
			const after = sinceMessage(shown, job.formula);
			job["result-source"] = after === undefined ? "fallback" : "message";
			mark = lastMark(after ?? shown);
			fresh =
				mark && (after !== undefined || !store.all().some((j) => j.block === block && [j.result, ...(j.runs ?? []).map((r) => r.result)].includes(oneLine(mark, 400))));
			// Never a screen mark from before the job: only one this watcher saw the cel start working for since its set.
			if (fresh && !sawWorkSince(block, job) && !vetted.has(job.id)) {
				event(job, "unseen", `a mark on screen, but no working seen since it was set: ${oneLine(mark, 160)}`);
				fresh = false;
			}
		}
		// Idle at its prompt with background tasks still running (its last Stop hook says so), or its Stop not read yet: the
		// turn ended, the run didn't, mark or not. A mark printed then is interim (at 16:12 a checker's "FAILED: yet." with
		// "1 shell still running" was taken as its verdict): nothing recorded as an end and nothing told. The run goes on when it works again, or ends once
		// the background work is gone (tick), and its result is then the last mark after its message, or "stopped".
		// (Its markAt is set only once the run ends on it: an interim mark that later stands is still fresh then.)
		const n = bg ?? (await bgSoon(job));
		const shells = n ?? (standing ? 0 : 1);
		if (shells && !standing) {
			if (!job.bg) {
				job.bg = at;
				event(job, "background", `idle, ${n === undefined ? "its Stop hook not read yet" : "background work still running"}${fresh ? ` · interim: ${oneLine(mark, 200)}` : ""}${msg ? ` · ${msg}` : ""}`);
				save(job);
			}
			return;
		}
		// A verdict that stands (tick): the mark is fresh and is the turn's last text (the transcript's turn ended on it, or
		// its last Stop's message ends on it). Else the run stays open, interim, until its background work ends or it works again.
		if (standing && !(fresh && (tr ? tr.ended : endsOn(turnOf(job.hooks)?.message, mark)))) return;
		if (fresh && tr) job.markAt = tr.textAt;
		if (job.bg) delete job.bg;
		if (standing && shells) {
			job.bgLeft = shells;
			event(job, "background", `background shells left open (${shells}); the run closes on its verdict, its screen unchanged ${settings().settleMin} min`);
		}
		const outcome = fresh ? markOutcome(mark) : "stopped";
		const result = fresh ? mark : msg;
		const told = standing && shells ? `${mark} · background shells left open (${shells})` : mark;
		const errLine = endRun(job, outcome, result, at);
		event(job, "run", fresh ? mark : `stopped${msg ? ` · ${msg}` : ""}`);
		if (job.checks) {
			// A standing job (a checker): each verdict recorded on it and on its builder; "waiting" stays quiet.
			if (fresh) {
				Object.assign(job, { outcome, result: oneLine(mark, 400), end: at });
				if (job.start) job.wall = at - job.start;
				verdict(job, outcome, mark, at);
				tell(job, outcome === "FAILED" ? "failed" : outcome === "VERIFIED" ? "verified" : "done", told);
			} else {
				// A run with no new verdict (a reply like "waiting", or its verdict printed again): idle again, so its record
				// goes back to its last verdict, never left "running" (cel(10.01)); with none yet, "stopped".
				job.outcome = markOutcome(job.result) ?? "stopped";
			}
			save(job);
			scheduleJoin(job);
		} else if (fresh) {
			job.outcome = outcome;
			job.result = oneLine(mark, 400);
			job.end = at;
			if (job.start) job.wall = at - job.start;
			save(job);
			tell(job, outcome === "FAILED" ? "failed" : "done", told);
			finish(job, outcome, mark, at);
		} else if (wakeupOf(tr?.path)) {
			// Its turn ended on a ScheduleWakeup (Claude Code's /loop: an hourly check of a long run): it waits on itself,
			// not on anyone; no note.
			const w = wakeupOf(tr?.path);
			job.outcome = "waiting";
			event(job, "waiting", `its own wakeup in ${Math.round(w.delaySeconds / 60)} min${w.reason ? ` (${oneLine(w.reason, 80)})` : ""}`);
			save(job);
		} else {
			// Ended its turn without a mark: a question, a dialog, or a stop. The screen says which; log decides.
			job.outcome = "stopped";
			save(job);
			// The excerpt is the transcript's last text when there is one (the screen may not show it).
			tell(job, "stopped", msg, { excerpt: tail(tr?.text ?? shown) });
		}
		if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
		if (standing && shells) stood(block, job, mark, shells);
	};

	// A run this watcher saw only end: its start went to the job this one replaced (the agent began on the new message
	// before this watcher had read the new macros file), or came while the watcher was away (a restart). A job that has
	// no run yet takes it if its transcript has a mark after its message (sent at or after its set time), or if its
	// message's echo is on the cel's screen with a mark after it and this watcher saw the cel start working since the
	// job was set (sawWorkSince). Neither: not adopted. start is when the engine delivered the message (its "cwds" record),
	// else now. Returns whether it did.
	// endedAt: when the cel settled (now, or Rex's updated_at for a status read at reconnect).
	const adoptEnded = async (block, job, state, msg, endedAt = clock()) => {
		if (job.kind !== "agent" || job.closed || job.runs?.length || !["queued", "waiting", "running"].includes(job.outcome)) return false;
		const shown = await screen(block);
		if (lastPrompt(shown) === "/clear") return false;
		// The transcript's mark after the job's message, else the screen's (its last redraw can lose the mark).
		const after = sinceMessage(shown, job.formula);
		agentCwds(job);
		const dated = job.start ? job : { ...job, start: job.cwdAt ?? job.set };
		const trMark = transcriptResult(dated, transcriptOpts(job))?.mark;
		// A screen mark needs a sighting since set, or (a run wholly while this watcher was away) the engine's delivery of
		// this job's message on record ("cwds", whole seconds, never before set) and the cel settling a full second or
		// more after it. At 15:22 the screen was read at :12, before the delivery at :14: neither.
		const delivered = !!job.cwdAt && job.cwdAt >= (resultFrom(job) ?? Infinity) - 1000 && endedAt >= job.cwdAt + 1000;
		const seen = sawWorkSince(block, dated) || delivered;
		const mark = trMark ?? (seen ? lastMark(after ?? "") : undefined);
		if (!mark) return false;
		if (!trMark) vetted.add(job.id);
		// The same formula set again (its echo is the earlier job's): a screen mark a record on this block already has is
		// that one's. (A transcript mark follows this job's own message already.)
		if (!trMark && store.all().some((j) => j.id !== job.id && j.block === block && [j.result, ...(j.runs ?? []).map((r) => r.result)].includes(oneLine(mark, 400)))) return false;
		job.start ??= Math.min(job.cwdAt ?? clock(), clock());
		job.runs = [{ start: job.start, adopted: true }];
		event(job, "adopted", "a run seen only as it ended");
		try {
			await runEnded(block, job, state, msg, shown);
		} finally {
			vetted.delete(job.id);
		}
		return true;
	};

	const rerun = (old, block, at = clock()) => {
		// Its set (where its transcript result may start): just after the run before ended, before its message was typed.
		const set = Math.min(at, (old.runs.at(-1).end ?? at) + 1);
		const job = {
			id: jobId(at, old.addr),
			...describe(old.addr, old.formula),
			...Object.fromEntries(["cwd", "brief", "todo", "name", "from", "agent", "block", "cwdAt", "origin"].filter((k) => old[k] !== undefined).map((k) => [k, old[k]])),
			set,
			setBy: "rerun",
			outcome: "queued",
			runs: [],
			events: [],
		};
		job.block = block;
		while (store.read(job.id)) job.id += "+";
		// The rerun runs in the same worktree and container, so it holds the earlier record's residue.
		if (old.worktree || old.contained || old.agentPid) carry(job, old, OWN);
		event(job, "rerun", `its -b cel settled again; the run before is job ${old.id} (${old.outcome})`);
		save(job);
		event(old, "rerun", `ran again as job ${job.id}`);
		finish(old, old.outcome, undefined, at);
		return job;
	};

	// A message formula no agent took (the engine's #AGENT line): a failed run, and the job closes FAILED.
	// One the engine typed and the agent never submitted (its watch: still in the box after an Enter again) is also told
	// as blocked: typed, not sent, so the orchestrator hears it rather than finding it by polling (two Haiku jobs).
	const agentFailed = (job, msg, at = clock()) => {
		const why = msg || "no agent took the message";
		event(job, "agent-start", why);
		const errLine = endRun(job, "FAILED", why, at);
		if (/typed, not sent/.test(why)) tell(job, "blocked", "typed, not sent");
		tell(job, "failed", why);
		if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
		finish(job, "FAILED", why, at);
	};

	// ---- Rex events ----
	const onEvent = async (e) => {
		if (e.type !== "session_event") return;
		const ev = e.payload?.event;
		const p = ev?.payload ?? {};
		if (ev?.type === "block_created") return void setTimeout(() => syncMacros().catch(() => {}), 1500); // its label comes a moment later
		if (ev?.type === "block_closed") {
			const job = jobOn(p.block_id);
			blocks.delete(p.block_id);
			if (!job) return;
			// Its result line may be in its transcript though the screen never showed it.
			if (settleMark(job, clock(), "read as its cel closed", { final: true })) return void finish(job, job.checks ? "closed" : job.outcome);
			if (job.kind === "agent" && !job.checks && job.outcome !== "queued") {
				const errLine = endRun(job, "closed", "closed before a result");
				tell(job, "closed", "before a result");
				if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
			}
			finish(job, job.outcome === "queued" ? "removed" : "closed");
			return;
		}
		if (ev?.type !== "block_event") return;
		const block = p.block_id;
		// Back at a bare shell: the status the program before reported is gone with it (whether or not a job holds the cel),
		// so a new agent's first "working" starts a run instead of reading as more of a stale one.
		if (p.name === "process_changed" && isShell(p.payload?.foreground)) stateOf.delete(block);
		const last = stateOf.get(block); // the cel's status before this event (a live state begun now starts from it)
		if (p.name === "program_status_changed" && !p.payload?.id && p.payload?.record?.state && p.payload.record.app !== "agent-start")
			sighted(block, p.payload.record.state);
		// A new formula on this cel: its job takes the block before this status lands, so a run that starts on the new
		// message isn't written to the job it replaced (which syncMacros closes "replaced", leaving the new job queued).
		if (p.name === "program_status_changed" && macrosChanged()) await syncMacros();
		let job = jobOn(block);
		// A cel a formula just grew can start before its block is matched to its job: match now.
		if (!job && store.open().some((j) => !j.block)) {
			await refreshView();
			await syncMacros();
			job = jobOn(block);
		}
		// A turn that is background work's news after a verdict: only its end is read (newsEnded).
		const st = p.name === "program_status_changed" && !p.payload?.id && p.payload?.record?.state;
		const starts = st === "working" && last !== "working" && last !== "blocked";
		if (job && news.has(block) && news.get(block) !== job.id) news.delete(block); // a new job on the cel since
		if (job && standing.has(block) && standing.get(block).id !== job.id) standing.delete(block);
		if (news.has(block)) {
			if (["done", "idle", "error"].includes(st)) {
				const id = news.get(block);
				news.delete(block);
				await newsEnded(id, block);
			}
			if (st) return;
		}
		if (!job && starts && standing.has(block) && eligible(block)) {
			// Its run closed on a verdict that stood with background shells open; no job of its own since: their news.
			const j = store.read(standing.get(block).id);
			news.set(block, standing.get(block).id);
			if (j) {
				event(j, "news", "working again with no new message: its background work's news, not a new run");
				store.write(j);
			}
			return;
		}
		if (!job || !eligible(block)) return;
		// A checker (a job with -b refs) set to work again after a verdict: a new run is a new record, so each run judges
		// the builder's run it followed and keeps its own verdict (the Log room). The last one closes with
		// its verdict. Only when the engine typed it its message again (deliveredSince): working with no new message is
		// its background work's news, not a run.
		if (starts && job.checks && job.runs?.at(-1)?.end && ["VERIFIED", "FAILED", "DONE"].includes(job.outcome)) {
			if (job.kind === "agent" && !(await deliveredSince(job, block))) {
				news.set(block, job.id);
				event(job, "news", "working again with no new message: its background work's news, not a new run");
				return void save(job);
			}
			job = rerun(job, block);
		}
		const l = liveFor(block, job, { last });
		const body = p.payload ?? {};
		const now = clock();
		switch (p.name) {
			case "program_status_changed": {
				if (body.id) return; // only a program's own (root) record
				const r = body.record ?? {};
				// When Rex says the status changed, not when it reached this watcher: Rex can hold a session's events and
				// send them in a burst (a shell formula's working and done arriving together after it ended
				// would give wall 0). Trusted only between the job's set and now.
				const stamp = Date.parse(r.updated_at);
				const at = stamp >= (job.set ?? -Infinity) && stamp <= now ? stamp : now;
				// The engine gave up on a message formula (no agent took it; engine.lua give_up): the job fails with its line.
				if (r.app === "agent-start" && r.state === "error" && job.kind === "agent") return void agentFailed(job, r.msg);
				if (job.outcome === "#CYCLE") return; // it never runs: what its cel does is not its run
				// A shell job's runs are its formula's own (engine.lua reported(): app=formula). An agent in the cel (the
				// formula waits for a shell) has runs of its own, which are never this job's.
				if (job.kind === "shell") {
					if (r.app !== "formula") return;
					l.armed = true;
				}
				// After a bell or a PermissionRequest hook (blockedBy) the state it stood in for is the real one: a status that says blocked too adds
				// nothing, and working -> done after it is still the run's end.
				const prev = l.belled && r.state !== "blocked" ? l.belled : l.state;
				delete l.belled;
				// Out of a block: the PermissionRequest it stood for is answered (the tick never tells it again). One never
				// confirmed by its hook was auto mode's own check (or a flash): it passed without a note.
				if (prev === "blocked" && r.state !== "blocked") {
					l.answeredAt = now;
					if (l.unconfirmed) {
						event(job, "allowed", `${l.unconfirmed.why}: passed in ${Math.round((now - l.unconfirmed.at) / 1000)} s with no PermissionRequest hook (auto mode's own check), not told`);
						delete l.unconfirmed;
						save(job);
					}
				}
				if (r.state !== l.state) Object.assign(l, { state: r.state, stateAt: now, stuck: undefined });
				l.msg = r.msg;
				if (r.state !== "working" && r.state !== "blocked") l.armed = true;
				if (r.state === "working" && prev !== "working" && job.bg && job.runs?.at(-1) && !job.runs.at(-1).end) {
					// Back to work on its background work's news: the same run, not a new one.
					delete job.bg;
					delete l.waiting;
					event(job, "working", "again (background work)");
					save(job);
				} else if (r.state === "working" && l.armed && prev !== "working") {
					// A run starts: the job's first sets its start.
					agentCwds(job);
					job.start ??= at;
					if (job.outcome === "queued" || job.outcome === "stopped" || job.outcome === "waiting" || job.checks) job.outcome = "running";
					delete job.waitingOn;
					delete job.waitedFrom;
					job.runs = [...(job.runs ?? []), { start: at }];
					pinRun(job, at);
					workingAt.set(block, now);
					event(job, "working");
					save(job);
				} else if (r.state === "blocked" && prev !== "blocked") await statusBlocked(block, job, l, r, now);
				else if (r.state === "error" && prev !== "error" && job.kind === "agent") {
					event(job, "error", r.msg);
					save(job);
				}
				if (r.state === "done" || r.state === "idle" || r.state === "error") {
					if (prev === "working" && job.runs?.at(-1) && !job.runs.at(-1).end) await runEnded(block, job, r.state, r.msg, undefined, at);
					else await adoptEnded(block, job, r.state, r.msg);
				}
				return;
			}
			case "process_changed": {
				// Back at a bare shell: whatever status the program before reported is gone with it, so a new agent's first
				// status starts a run (not read as more of a stale "working"), and the watchdog checks the job soon.
				if (!isShell(body.foreground)) {
					// An uncontained agent's pid, so its cleanup finds the browsers it started among its
					// descendants (jobs.mjs jobBrowsers). A contained one's run in its container and go with it.
					const pid = body.foreground?.pid;
					if (job.kind === "agent" && !job.contained && Number.isInteger(pid) && pid > 1 && job.agentPid !== pid) {
						job.agentPid = pid;
						save(job);
					}
					return;
				}
				if (job.kind === "agent") Object.assign(l, { state: undefined, armed: true, reconciledAt: 0 });
				return;
			}
			case "desktop_notification":
				event(job, "notification", [body.title, body.body].filter(Boolean).join(" — "));
				return void save(job);
			case "bell": {
				// A catch-all (engine.lua AGENT rings it): a PermissionRequest hook says blocked first (tick), and names it.
				// Claude Code rings it too when it goes idle waiting on its own monitors or background tasks: waiting, not
				// blocked (holdWaiting). A permission status not yet confirmed is confirmed by its hook now, if it has come.
				event(job, "bell");
				if (hooksOf(job)) save(job);
				unholdOnTurn(job, l); // a bell in a new turn: not waiting, whatever its last Stop said
				if (await confirmBlocked(job, l, now)) return;
				if (await holdWaiting(job, l, now)) return;
				return void (await blockedBy(job, l, turnOf(job.hooks)?.blocked ?? "bell", now));
			}
			case "child_exited": {
				stateOf.delete(block);
				if (settleMark(job, now, "read as its cel exited", { final: true })) return void (!job.checks && finish(job, job.outcome));
				const code = `code ${body.exit_code ?? "?"}${body.error ? ` (${body.error})` : ""}`;
				if (job.kind === "agent" && job.outcome !== "queued") {
					const errLine = endRun(job, "exited", `exited (${code}) before a result`);
					tell(job, "exited", code, { excerpt: tail(await screen(block)) });
					if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
					finish(job, "exited", `exited (${code})`);
				}
				return;
			}
		}
	};

	// ---- Token join ----
	// A job's usage is joined when it closes, again a minute later (Claude Code writes its session as it goes), and
	// every few minutes while it runs; so are its transcript and the commits carrying its Job trailer (jobs.mjs traceJob).
	const joins = new Map();
	const joinNow = (id) => {
		const job = store.read(id);
		if (!job || job.kind !== "agent" || !job.start) return;
		try {
			job.usage = joinUsage(job, { now: clock(), ...(claude && { root: claude }) });
			// What engine.lua saw it run on stays (haiku, sonnet, opus); "default" or none is named from the transcript.
			if (!job.model || job.model === "default") job.model = modelOf(job.usage) ?? job.model;
			let trace = {};
			try {
				trace = traceJob(job, claude ? { root: claude } : {});
			} catch (e) {
				log("events: trace failed", e);
			}
			// The scan takes seconds: what it found goes onto the record as it is now (a land, a cleanup or new events may
			// have been written meanwhile), as jobs-lifecycle.mjs why() does, never the copy read before it.
			const fresh = store.read(id) ?? job;
			fresh.usage = job.usage;
			if (!fresh.model || fresh.model === "default") fresh.model = job.model;
			if (trace.transcript !== undefined) fresh.transcript = trace.transcript;
			if (trace.commits !== undefined) fresh.commits = trace.commits;
			save(fresh);
		} catch (e) {
			log("events: token join failed", e);
		}
	};
	const scheduleJoin = (job) => {
		if (job.kind !== "agent" || !job.start || joins.has(job.id) || !streaming) return;
		joinNow(job.id);
		joins.set(job.id, setTimeout(() => (joins.delete(job.id), joinNow(job.id)), 60_000));
		joins.get(job.id).unref?.();
	};

	// ---- Watchdog ----
	const expire = async (block, job, l, now) => {
		if (!l.stuck || l.expired === l.stuck.at || now - l.stuck.at < settings().leaseMin * 60_000) return;
		l.expired = l.stuck.at;
		const why = `${l.stuck.why} ${Math.round((now - l.stuck.since) / 60_000)} min`;
		const errLine = endRun(job, "lease expired", `lease expired: ${why}`, now);
		if (errLine) tell(job, "#ERR", errLine, { sep: " · " });
		else tell(job, "lease expired", why, { sep: " · " });
		finish(job, "lease expired", `lease expired: ${why}`, now);
	};
	// Stuck readings go in the record only (quiet); the lease decides when log hears.
	const stuckNow = (job, l, why, since, now) => {
		if (l.stuck) return;
		l.stuck = { why, at: now, since };
		event(job, "stuck", why);
		if (!FINAL.has(job.outcome) && job.outcome !== "stopped") job.stuck = now;
		save(job);
	};
	// ---- Reconciling: every open record reaches a final state ----
	// The cel as Rex has it now: { busy (working or blocked), shell (a bare shell in front) }, or undefined if Rex didn't say.
	const celNow = async (block) => {
		const st = await run(["api", "call", "-s", session, "com.superlogical.terminal.program_status", JSON.stringify({ block_id: block })]);
		const pr = await run(["api", "call", "-s", session, "com.superlogical.terminal.process", JSON.stringify({ block_id: block })]);
		try {
			const records = JSON.parse(st).records ?? [];
			const shell = isShell(JSON.parse(pr).foreground);
			// At a bare shell, an agent's "working" is what the agent before left behind (killed mid-turn): not busy.
			return { busy: records.some((r) => (r.state === "working" || r.state === "blocked") && !(shell && r.app !== "formula")), shell };
		} catch {
			return undefined;
		}
	};
	// An idle cel's open agent job: its transcript's result line closes it (or is a checker's verdict); a bare shell in
	// front for SHELL_MS, with no result and nothing for the engine still to deliver, closes it "ended". Every RECONCILE_MS.
	const reconcile = async (job, l, now) => {
		// A running shell formula whose cel sits at a bare shell for SHELL_MS died without its done report (a Rex restart
		// killed its command; main 12-05 cel .001): closed "ended" rather than shown running. --restart ones Rex reruns.
		if (job.kind === "shell" && job.outcome === "running") {
			if (now - (l.reconciledAt ?? 0) < RECONCILE_MS && !l.shellSince) return;
			l.reconciledAt = now;
			const cel = await celNow(job.block);
			if (!cel?.shell || cel.busy) return void delete l.shellSince; // a script's bash in front still reports working
			l.shellSince ??= now;
			if (now - l.shellSince >= SHELL_MS) ended(job, now);
			return;
		}
		if (job.kind !== "agent" || ["waiting", "#CYCLE"].includes(job.outcome)) return;
		if (now - (l.reconciledAt ?? 0) < RECONCILE_MS && !l.shellSince) return;
		l.reconciledAt = now;
		const cel = await celNow(job.block);
		if (!cel || cel.busy || bgOf(job, l.stateAt ?? 0) !== 0) return void delete l.shellSince;
		if (settleMark(job, now, "reconciled: the cel is idle")) {
			if (!job.checks) finish(job, job.outcome, job.result, now);
			return;
		}
		const between = job.checks && job.runs?.at(-1)?.end && ["VERIFIED", "FAILED", "DONE"].includes(job.outcome); // a checker between runs
		const begun = job.start || job.runs?.length || job.cwdAt;
		const undelivered = engineRecords("agents")[job.addr]?.formula === job.formula;
		if (!cel.shell || between || !begun || undelivered) return void delete l.shellSince;
		l.shellSince ??= now;
		if (now - l.shellSince >= SHELL_MS) ended(job, now);
	};
	// Records `rexcel fix` marked: re-read from the transcript, corrected with a "fixed" event, and log told.
	const refix = (job, now = clock()) => {
		// A record set again with the very same formula (rexcel set --replace) ran on the message the one it replaced
		// delivered: its result may start at that one's set.
		// That one: the same formula on the same cel, set before it and still open when it was set (its replacedBy and
		// events can't be relied on: a still-open record is marked again by each later --replace, and events are capped).
		const prior = store
			.all()
			.filter((j) => j.id !== job.id && j.addr === job.addr && j.block === job.block && j.formula === job.formula && j.set && job.set && j.set < job.set && (!j.closed || j.closed >= job.set))
			.at(-1);
		if (prior?.set && job.set && prior.set < job.set) {
			Object.assign(job, { set: prior.set, setFrom: prior.id });
			job.start ??= prior.start;
		}
		// Up to a minute past its close (a turn's last text can land just after its run end was read); the next job's
		// message on the cel ends its text anyway.
		const tr = transcriptResult(job, { ...transcriptOpts(job), until: job.closed ? job.closed + 60_000 : Infinity });
		delete job.refix;
		if (!tr?.mark) {
			event(job, "fixed", `no result line in its transcript${tr ? "" : " (none found)"}; left ${job.outcome}`);
			return void store.write(job);
		}
		const mark = oneLine(tr.mark, 400);
		const was = job.outcome;
		let outcome = markOutcome(mark);
		if (outcome === "DONE" && job.verdict?.outcome === "VERIFIED") outcome = "VERIFIED";
		const at = Math.min(tr.textAt ?? now, job.closed ?? now);
		const r = job.runs?.at(-1);
		if (r) Object.assign(r, { end: r.end ?? at, outcome: markOutcome(mark), result: mark });
		else job.runs = [{ start: job.start ?? at, end: at, outcome: markOutcome(mark), result: mark, adopted: true }];
		job.start ??= job.runs[0].start;
		job.end ??= at;
		if (job.start) job.wall = job.end - job.start;
		Object.assign(job, { outcome, result: mark, markAt: tr.textAt, "result-source": "transcript", fixed: `${was} -> ${outcome}, from its transcript (${new Date(now).toISOString()})` });
		event(job, "fixed", `${was} -> ${outcome}: ${mark}`);
		if (job.checks) verdict(job, markOutcome(mark), mark, at);
		store.write(job);
		tell(job, outcome === "FAILED" ? "failed" : outcome === "VERIFIED" ? "verified" : "done", `${mark} (${was === outcome ? "confirmed" : `corrected from its transcript; the record said ${was}`}${was === outcome ? " from its transcript" : ""})`);
		if (!job.closed && !job.checks) finish(job, outcome, mark, now);
	};

	// A job closed "lease expired" while its agent lived on:
	// a result line its agent ends a turn on later (its transcript, after its own message) settles it, as settleMark would
	// have while it was open, and log and its setter's thread hear it. Within LATE_MS of the close, its cel still there and
	// no newer record on it (whose message would be the agent's next). closedBy stays "lease expired"; settledLate says.
	let lateAt = 0;
	const settleLate = (now) => {
		if (now - lateAt < LATE_EVERY_MS) return;
		lateAt = now;
		const all = store.all();
		for (const job of all) {
			if (job.kind !== "agent" || job.closedBy !== "lease expired" || job.outcome !== "lease expired" || job.settledLate) continue;
			if (!job.closed || now - job.closed > LATE_MS || !job.block || !blocks.has(job.block)) continue;
			if (all.some((j) => j.id !== job.id && j.block === job.block && (j.set ?? j.start ?? 0) > (job.set ?? job.start ?? 0))) continue;
			const tr = transcriptResult(job, transcriptOpts(job));
			if (!tr?.mark || !tr.ended || (tr.textAt ?? 0) <= (job.markAt ?? 0)) continue;
			job.runs = [...(job.runs ?? []), { start: job.closed, adopted: true }];
			if (!settleMark(job, now, "after its lease expired", { tr })) {
				job.runs = job.runs.slice(0, -1);
				continue;
			}
			job.settledLate = { at: now, was: "lease expired" };
			event(job, "settled", `its agent ended a turn on a result after its lease expired: ${oneLine(tr.mark, 200)}`);
			save(job);
		}
	};

	let lastJoin = 0;
	const tick = async () => {
		if (health && !health.isUp()) return; // Rex away: every screen would read empty and look stuck
		await refreshView();
		await syncMacros();
		agentCwds();
		agentWaits(true);
		const now = clock();
		for (const job of store.all().filter((j) => j.refix)) refix(job, now);
		for (const job of store.open()) {
			if (!job.block || !blocks.has(job.block)) continue;
			const l = liveFor(job.block, job);
			if (job.kind === "shell") await reconcile(job, l, now); // as long as it likes, but not after its command died
			if (job.kind !== "agent") continue; // a shell formula may run as long as it likes
			if (hooksOf(job)) save(job);
			// A PermissionRequest (or AskUserQuestion) hook newer than its last Stop and prompt: blocked, once per request.
			const hb = turnOf(job.hooks);
			unholdOnTurn(job, l); // before blockedBy, which tells nothing while job.bg holds
			// Not one already answered.
			if (hb?.blocked && l.hookBlocked !== hb.blockedAt && hb.blockedAt > (l.answeredAt ?? 0) && l.state === "working") {
				l.hookBlocked = hb.blockedAt;
				await blockedBy(job, l, hb.blocked, now);
			}
			// A permission status waiting for its hook (statusBlocked): told once the hook comes, or HOOK_LATE_MS on.
			await confirmBlocked(job, l, now);
			// Waiting on background work of its own while Rex says working (Claude Code's "working · 1 monitor still
			// running"), or after its bell: held, not stuck; once the hooks say a new turn, or that work is no longer
			// shown, the run goes on and the lease counts again.
			if (l.waiting && !["done", "idle"].includes(l.state) && !(await waitingOn(job, now)))
				unhold(job, l, turnOf(job.hooks)?.ended === false ? "a new turn" : "its background work no longer shown");
			else if (!job.bg && (l.state === "working" || l.belled)) await holdWaiting(job, l, now);
			// Delivered (the engine's "cwds" record has this formula) and its cel working, yet still "queued": its start was
			// missed (a stale status from the agent before it). It is
			// running from its delivery on.
			if (job.outcome === "queued" && job.cwdAt && !job.runs?.length && (await celNow(job.block))?.busy) {
				job.start ??= Math.min(job.cwdAt, now);
				job.outcome = "running";
				job.runs = [{ start: job.start }];
				workingAt.set(job.block, job.start);
				Object.assign(l, { state: "working", stateAt: now, armed: false, stuck: undefined });
				event(job, "working", "seen by the watchdog");
				save(job);
				continue;
			}
			// Queued NOT_STARTED_MS after it was set with no run, and its cel not busy: its message may sit typed but unsent in
			// the prompt (seen when several jobs are set within the same second). Told once, with the screen, so its thread can re-set it.
			if (job.outcome === "queued" && !job.checks && !job.runs?.length && job.set && now - job.set >= NOT_STARTED_MS && !job.notStartedTold && !(await celNow(job.block))?.busy) {
				// Its own message sitting whole in the box (it ends with the note naming this job): one Enter, as a person
				// would. Told only if that doesn't start it.
				const sq = (t) => String(t ?? "").replace(/\s+/g, "");
				const tailOf = sq(job.formula).slice(-60);
				if (!job.nudged && tailOf && sq(await screen(job.block)).includes(tailOf)) {
					job.nudged = now;
					await run(["send", "-s", session, "-b", job.block, "\r"]);
					event(job, "nudged", "its message sat unsent in the box: one Enter");
					save(job);
					continue;
				}
				if (job.nudged && now - job.nudged < 60_000) continue;
				job.notStartedTold = now;
				const why = `queued ${Math.round((now - job.set) / 60_000)} min with no run; its message may sit unsent in the prompt (re-set it with --replace)`;
				event(job, "not started", why);
				save(job);
				tell(job, "not started", why, { excerpt: tail(await screen(job.block)) });
				continue;
			}
			// Rex's status, not the last event seen (an end can be missed), decides whether the cel is idle.
			await reconcile(job, l, now);
			if (job.closed) continue;
			// Idle with background work (or its Stop hook not read yet): its run ends once its last Stop says none (or the
			// Stop is HOOK_LATE_MS late), or on its verdict once that has stood settleMin minutes with the screen unchanged
			// (runEnded's standing).
			if (job.bg && (["done", "idle"].includes(l.state) || l.waiting) && job.runs?.at(-1) && !job.runs.at(-1).end) {
				const bg = bgOf(job, l.stateAt);
				const s = await screen(job.block);
				if (bg === 0) await runEnded(job.block, job, l.state, l.msg, s, undefined, { bg });
				else if (s !== l.bgScreen) Object.assign(l, { bgScreen: s, bgScreenAt: now, stuck: undefined });
				else if (now - l.bgScreenAt >= settings().settleMin * 60_000) await runEnded(job.block, job, l.state, l.msg, s, now, { standing: true, bg });
				// Still held with no hook line for TODO_SET_MS: its wake turn's hooks may never come (CHECK-hooks-phase2). Not
				// ended on age (a long background task fires no hook until it ends): the lease decides, as for a working cel
				// (a screen still changing keeps it going).
				// Nor while Rex's status or the footer still shows that work running (a monitor an hour long).
				if (job.bg && !job.closed && now - Math.max(job.bg, job.hooks?.lastAt ?? 0) >= TODO_SET_MS && s === l.bgScreen && now - l.bgScreenAt > STUCK_MS && !(await bgShown(job.block))) {
					stuckNow(job, l, "idle with background work, no hook since", l.bgScreenAt, now);
					await expire(job.block, job, l, now);
				}
				continue;
			}
			if (job.outcome === "waiting") continue; // its input is still working: not its own work, and not stuck
			if (job.outcome === "#CYCLE") continue; // it never runs: no status is not stuck
			if (l.state === "done" || l.state === "idle" || l.state === "error" || job.outcome === "stopped") continue;
			if (!l.state) {
				// Stall means silence: no program status counts as stuck only while the screen stays unchanged too. A cel whose
				// screen keeps changing is never stuck.
				if (!job.set || job.outcome === "queued") continue;
				const s = await screen(job.block);
				if (s !== l.screen) Object.assign(l, { screen: s, screenAt: now, stuck: undefined });
				if (now - Math.max(job.set, l.spawned) > NO_STATUS_MS && now - l.screenAt > STUCK_MS) {
					stuckNow(job, l, "no program status since it was set, screen unchanged", l.screenAt, now);
					await expire(job.block, job, l, now);
				}
				continue;
			}
			if (l.state === "blocked" && now - l.stateAt > STUCK_MS) {
				stuckNow(job, l, `blocked${l.msg ? ` · ${l.msg}` : ""}`, l.stateAt, now);
				await expire(job.block, job, l, now);
				continue;
			}
			if (l.state !== "working") continue;
			const s = await screen(job.block);
			if (s !== l.screen) Object.assign(l, { screen: s, screenAt: now, stillSince: undefined, stuck: undefined });
			else if (
				now - l.screenAt > STUCK_MS &&
				((job.contained?.name && (await containerBusy(job.contained.name))) ||
					(now - (l.stillSince ?? l.screenAt) < 10 * STUCK_MS &&
						/\b\d+ (shells?|background tasks?)\b.*esc to interrupt|esc to interrupt.*\b\d+ (shells?|background tasks?)\b/.test(tail(s, 3))))
			) {
				// A still screen over a tool call still running (its footer shows a shell or background task, or its container
				// is computing; APlang E30 12-06) is a long command, not a stuck job: the lease counts again from now. A computing
				// container holds it for as long as it computes; a footer alone for 20 min of stillness, then the lease as before.
				if (!l.busyTold) event(job, "busy", "screen unchanged, but a command it started is still running; lease extended");
				Object.assign(l, { stillSince: l.stillSince ?? l.screenAt, screenAt: now, busyTold: true });
			} else if (now - l.screenAt > STUCK_MS) {
				stuckNow(job, l, `${l.state}, screen unchanged`, l.screenAt, now);
				await expire(job.block, job, l, now);
			}
		}
		settleLate(now);
		// Usage of running jobs, every 2 minutes.
		if (streaming && now - lastJoin > 120_000) {
			lastJoin = now;
			for (const job of store.open()) if (job.kind === "agent" && job.start) joinNow(job.id);
		}
	};

	// At (re)connect: each open job's cel's status now, so a run already going is seen.
	const seed = async () => {
		await refreshView();
		await syncMacros();
		sweepClosed();
		agentCwds();
		agentWaits(true);
		for (const job of store.open()) {
			if (!job.block || !blocks.has(job.block)) continue;
			const out = await run(["api", "call", "-s", session, "com.superlogical.terminal.program_status", JSON.stringify({ block_id: job.block })]);
			let root = out && JSON.parse(out).records?.find((r) => !r.id);
			if (job.kind === "shell" && root?.app !== "formula") root = undefined; // an agent's status: not this job's run
			// Given up while this watcher was away (the engine's #AGENT line, after the job was set).
			if (root?.app === "agent-start" && root.state === "error" && job.kind === "agent" && job.outcome === "queued" && Date.parse(root.updated_at) >= (job.set ?? Infinity)) {
				agentFailed(job, root.msg, Date.parse(root.updated_at));
				continue;
			}
			if (root?.state && root.app !== "agent-start") sighted(job.block, root.state, Date.parse(root.updated_at) || clock());
			const l = liveFor(job.block, job, { last: undefined }); // Rex's status, just read, is set below
			if (root && !l.state) Object.assign(l, { state: root.state, stateAt: Date.parse(root.updated_at) || clock(), armed: true });
			if (root?.state === "working" && !job.runs?.at(-1)?.start) {
				job.start ??= Date.parse(root.updated_at) || clock();
				job.outcome = "running";
				job.runs = [...(job.runs ?? []), { start: job.start }];
				pinRun(job, job.start);
				save(job);
			} else if (root && ["done", "idle", "error"].includes(root.state)) {
				// Its run started and ended while this watcher was away.
				await adoptEnded(job.block, job, root.state, root.msg, Date.parse(root.updated_at) || clock());
			}
		}
	};

	// ---- The stream, restarted if it ends ----
	// It ends when the Rex server goes away (or restarts). It is started again once Rex answers (health, rexhealth.mjs),
	// backing off while it keeps failing, and says so once when it has held for a while again.
	let child;
	let stopped = false;
	let delay = 5000;
	let lost = false;
	const listen = async () => {
		if (stopped) return;
		await health?.ready();
		await seed();
		child = spawn("rex", ["events", "-s", session, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let e;
				try {
					e = JSON.parse(line);
				} catch {
					continue;
				}
				// One at a time, in order: a run's start and end are written to the same record.
				queue = queue.then(() => onEvent(e)).catch((err) => log("events: handler failed", err));
			}
		});
		const started = Date.now();
		const held = setTimeout(() => {
			delay = 5000;
			if (lost) log("events: reconnected to Rex");
			lost = false;
		}, 15_000);
		child.on("exit", (code) => {
			clearTimeout(held);
			if (stopped) return;
			if (!lost) log(`events: rex events exited (${code}); reconnecting`);
			lost = true;
			if (Date.now() - started < 15_000) delay = Math.min(delay * 2, 60_000);
			setTimeout(() => listen().catch((e) => log("events: restart failed", e)), delay);
		});
	};
	let queue = Promise.resolve();
	if (streaming) listen().catch((e) => log("events: start failed", e));
	// A new Rex server: the old stream may linger on a dead socket, so start a fresh one now.
	health?.on("up", ({ restarted }) => {
		if (!restarted) return;
		delay = 5000;
		child?.kill();
	});
	const interval = streaming ? setInterval(() => (queue = queue.then(tick).catch((e) => log("events: watchdog failed", e))), TICK_MS) : undefined;
	interval?.unref?.();
	const waitsTimer = streaming ? setInterval(() => (queue = queue.then(async () => {
			// The macros file first: a formula just set or removed has its job (or none) before its wait or #CYCLE lands.
			const fresh = macrosChanged();
			if (fresh) await syncMacros();
			agentWaits(fresh);
		}).catch((e) => log("events: waits failed", e))), WAITS_MS) : undefined;
	waitsTimer?.unref?.();

	return {
		store,
		// The cel's current job (open, else the last one on that block): what the Sheet shows as its name.
		jobOf: (block) => jobOn(block) ?? store.all().filter((j) => j.block === block).at(-1),
		// What the watchdog last called stuck about this cel's job ({ why, at }), until its state or screen moves.
		stuck: (block) => live.get(block)?.stuck,
		// Tests (listen: false): one Rex event through the handler, one watchdog pass.
		handle: (e) => (queue = queue.then(() => onEvent(e))),
		tick: () => (queue = queue.then(tick)),
		stop: () => {
			stopped = true;
			clearInterval(interval);
			clearInterval(waitsTimer);
			for (const t of joins.values()) clearTimeout(t);
			child?.kill();
		},
	};
};
