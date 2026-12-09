// The sheet, seen and driven from log's view: the rexcel session's cels drawn from Rex's layout, each cel's terminal
// streamed live, and (when the user takes control of one) typing into it.
//
// GET  /api/sheet                  windows (leaf rects from Rex's split tree), every cel's label, size, program status
//                                  (with kind, and since: when its state last changed), foreground program and cwd, last
//                                  meaningful line of text; its job from the job records (events.mjs): title (its brief's
//                                  first line), todo, the addresses it reads (-b in the macros file), outcome, time, cost,
//                                  and the cel's earlier runs; its one state (stateOf: needs, working, waiting, idle); a
//                                  blocked cel's question and numbered choices read off its screen, a done cel's DONE:
//                                  line, and the events watchdog's "stuck"; detached blocks listed apart.
// GET  /api/sheet/needs            {needs, blocked, working}: counts for the active window by the same stateOf, without
//                                  reading screens (the menu bar's "● 1").
// GET  /api/cel/:block/read        {html}: the cel's screen and scrollback as Rex's own HTML with wrapped lines joined
//                                  (format html + unwrap), so a phone can re-wrap it at its own width without resizing it.
// GET  /api/cel/stream?block=ID,ID  SSE, one stream for any number of cels, each message tagged with its block: {type:"frame", cols, rows, vt} whenever the cel's screen+scrollback changes
//                                  (com.superlogical.terminal.format as escape sequences, polled while someone watches),
//                                  {type:"status", ...} on program status changes, {type:"gone"} if the block closes.
// POST /api/cel/:block/size        {cols, rows}: asks Rex to resize the terminal (applies at once for a detached block).
// POST /api/cel/:block/write       {text, enter?}: types text (then presses Enter) via com.superlogical.terminal.write.
// POST /api/cel/:block/key         {key}: one terminal key (esc, tab, shift_tab, up, down, left, right, ctrl_c, enter,
//                                  backspace, y, n) as a block.event key press.
//
// Rex's data.connect stream would be the native way to follow a cel, but its WebSocket HELLO framing isn't documented
// and its ticket needs a connection attached to the session, so this polls format instead (about 20 ms a call).
// The view never resizes or re-themes a cel: the Rex app owns sizes, and the view renders at the reported size.
// Writes are accepted only for blocks placed in the session's windows, never the detached log block, and the macro bar
// only when asked for by name ({allowMacro: true}). Each write is logged to $REXCEL_HOME/control.log (key names and text lengths, never the text).
import { execFile, spawn } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { turnOf } from "./hooks.ts";
import { refsOf } from "./jobs.ts";

const SESSION = process.env.REXCEL_SESSION || "rexcel";
const POLL_MS = 500;
// A cel whose screen is moving (a frame changed in the last MOVING_MS) is read every FAST_MS instead, as fast as one
// `rex api call` per frame allows (~40 ms each; w.busy skips a tick that would overlap): a tui canvas at ~15 fps. Rex's
// own stream (data.connect, WebSocket /api/data, rex.data.terminal.v1) would do better, but its wire format isn't
// documented and `rex block stream` says "not implemented" (1.0.1).
const FAST_MS = 66;
const MOVING_MS = 2_000;
const SIZE_MS = 2_000; // between size/status checks
const SHEET_CACHE_MS = 800;
const MAX_VT = 900_000;

const rex = (args, timeout = 5000) =>
	new Promise((resolve) =>
		execFile("rex", args, { timeout, maxBuffer: 8 << 20 }, (err, out) => resolve(err ? undefined : out)),
	);
const call = async (method, params = {}) => {
	const out = await rex(["api", "call", "-s", SESSION, method, JSON.stringify(params)]);
	try {
		return out && JSON.parse(out);
	} catch {
		return undefined;
	}
};
// The visible screen (rex capture --trim).
const capture = (block) => rex(["capture", "-s", SESSION, "-b", block, "--trim"]);
const term = (method, block, args = {}) => call(`com.superlogical.terminal.${method}`, { block_id: block, args });

const BLOCK_ID = /^block:[0-9a-f-]{36}$/;

// A window's cels, the leaves of its split tree, with their rects.
const celsOf = (w) => {
	const cels = [];
	for (const layer of w.layers ?? []) {
		const walk = (n) => {
			if (!n) return;
			if (n.block_id) return void cels.push({ block: n.block_id, rect: n.rect, layer: layer.kind });
			walk(n.split?.before);
			walk(n.split?.after);
		};
		walk(layer.layout);
	}
	return cels;
};

// A brief's first line as a title: "# Brief: the Workers window, a fresh pass" -> "the Workers window, a fresh pass";
// "# Task from log: the maestro Sheet (~/Work/rexcel, ...)" -> "the maestro Sheet".
export const taskTitle = (path) => {
	try {
		const first = readFileSync(path, "utf8").split("\n", 1)[0];
		return first.replace(/^#+\s*/, "").replace(/^(?:Task from log|Brief):\s*/i, "").replace(/\s*\([^)]*[~/][^)]*\)\s*$/, "").trim().slice(0, 120) || undefined;
	} catch {
		return undefined;
	}
};

// A menu at the bottom of a blocked cel, as Claude Code draws it ("❯ 1. Yes" / "  2. Yes, and ..." / "  3. No"): the
// choices 1..n in order (description lines between them allowed), which one is highlighted, and the question above.
const OPTION = /^([❯›>]\s*)?(\d)[.)]\s+(.+)$/;
const BORDER = /^[\s│┃]+|[\s│┃]+$/g;
const choicesOf = (text) => {
	const lines = String(text ?? "").split("\n").slice(-50).map((l) => l.replace(BORDER, ""));
	let best;
	let cur;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(OPTION);
		const n = m && Number(m[2]);
		if (n === 1) cur = { start: i, last: i, options: [] };
		if (cur && m && n === cur.options.length + 1) {
			cur.options.push({ n, label: m[3].trim().slice(0, 120), ...(m[1] && { selected: true }) });
			cur.last = i;
			if (cur.options.length >= 2) best = cur;
		} else if (cur && i - cur.last > 4) cur = undefined;
	}
	if (!best) return undefined;
	let question;
	for (let j = best.start - 1; j >= 0 && j > best.start - 6; j--) {
		const l = lines[j].trim();
		if (l && !/^[\u2500-\u257f\s]+$/.test(l)) {
			question = l.slice(0, 200);
			break;
		}
	}
	return { question, options: best.options };
};
// The last DONE: line, with the lines Claude Code hard-wrapped it onto (same indent) joined back.
const lastDone = (text) => {
	const lines = String(text ?? "").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = lines[i].match(/^([\s⏺●│>]*)(DONE:.*)$/);
		if (!m) continue;
		const indent = " ".repeat(m[1].length);
		let s = m[2].trim();
		for (let j = i + 1; j < lines.length && j < i + 8 && indent && lines[j].startsWith(indent) && lines[j].trim() && !/^\s/.test(lines[j].slice(indent.length)); j++)
			s += ` ${lines[j].trim()}`;
		return s.slice(0, 400);
	}
	return undefined;
};

// Busy though Rex says idle: an agent (a root status record whose app isn't a formula, as engine.lua's idle_with_bg)
// at its prompt with background tasks (its job's last Stop hook, hooks.mjs turnOf, as events.mjs and the engine's bg_busy
// read them), or with a turn's spinner under its input box ("esc to interrupt" in the status line, engine.lua's
// shows_working). Rex's block status reads idle for both. Returns { background: "2 background tasks" } or
// { spinning: true }, or undefined when the cel is truly idle. Only asked of a cel Rex calls neither working nor blocked.
const busyOf = (shown, job) => {
	const n = turnOf(job?.hooks)?.background;
	if (n > 0) return { background: `${n} background task${n === 1 ? "" : "s"}` };
	const lines = String(shown ?? "").split("\n").map((l) => l.trimEnd());
	let box = -1;
	for (let i = lines.length - 1; i > 0; i--) if (lines[i].startsWith("❯") && /^─/.test(lines[i - 1])) { box = i; break; }
	let below = box + 1;
	while (box >= 0 && below < lines.length && !/^─/.test(lines[below])) below++;
	if (box >= 0 && lines.slice(below + 1).some((l) => l.includes("esc to interrupt"))) return { spinning: true };
	return undefined;
};
const agentIdle = (st) => !!st && st.app !== "formula" && st.state !== "working" && st.state !== "blocked";

// todos: the todo list (each { id, parent }), for summing a todo's parts into its cost; without it, a todo's own jobs only.
export const startSheet = ({ home, stuck = () => undefined, jobs = () => [], todos = () => [], log = console.log }) => {
	// ---- Jobs: each cel's job and earlier runs, from the job records (events.mjs keeps them, oldest first) ----
	// A cel's records are those run on its block, and a queued one (no block yet) set at its address. Its job is the
	// latest, unless that one was removed or replaced (then the cel has none); the rest are its earlier runs.
	const jobsOf = (block, label) => {
		const mine = jobs().filter((j) => j.block === block || (!j.block && label && j.addr === label));
		const last = mine.at(-1);
		const job = last && last.closedBy !== "removed" && last.closedBy !== "replaced" ? last : undefined;
		return { job, earlier: mine.filter((j) => j !== job).reverse() };
	};
	// A failed job someone follows up: a later job for the same todo (or the same brief, builder or checker) exists.
	const key = (j) => j.todo ?? String(j.name).replace(/-check$/, "");
	const followed = (job) => jobs().some((x) => x !== job && (x.set ?? 0) > (job.set ?? 0) && key(x) === key(job));
	// A cel's one state. Needs the user: blocked on a question, or failed (its program errored, or its job FAILED or is a
	// #CYCLE) with nobody following it up. A finished run never needs them, and a stuck one is log's to handle.
	// busy: busyOf's answer (background tasks, or a spinner) for an agent Rex calls idle: that's working.
	const stateOf = (st, job, busy) => {
		const s = st?.state;
		const failed = s === "error" || ["FAILED", "#CYCLE"].includes(job?.outcome);
		if (s === "blocked" || (failed && !(job && followed(job)))) return "needs";
		if (s === "working" || busy) return "working";
		return ["waiting", "queued"].includes(job?.outcome) ? "waiting" : "idle";
	};
	const run = (j) => ({
		...(j.id && { id: j.id }),
		name: j.name,
		outcome: j.outcome,
		start: j.start ?? j.runs?.at(-1)?.start,
		...(j.end && { end: j.end }),
		...(j.usage?.cost !== undefined && { cost: j.usage.cost }),
		...(j.result && { result: j.result }),
	});
	// A stale record: one that still says "running" while nothing runs it, because its cel is truly idle (its current
	// job: stateOf says idle, so not at a prompt with background shells or monitors, and no spinner) or a later job has
	// taken the cel (an earlier run). Its run ended without events.mjs closing the record. It shows
	// as ended and greyed (stale), never as "running" under "Idle". Its end, never recorded, is taken as when the cel's
	// status last changed (since), if that is after its start. The one rule; the window only draws it.
	const STALE = "ended (record not closed)";
	const settled = (r, state, since) => {
		if (r.outcome !== "running" || state !== "idle") return r;
		const end = r.end ?? (since && (!r.start || since > r.start) ? since : undefined);
		return { ...r, outcome: STALE, stale: true, ...(end && { end }) };
	};

	// ---- Formulas: address -> the cel's job, from the macros file ("command", or "> message" to its agent) ----
	const macrosPath = `${home}/macros`;
	let formulaCache = { key: -1, map: new Map() };
	const mtime = (path) => {
		try {
			return statSync(path).mtimeMs;
		} catch {
			return 0;
		}
	};
	const formulas = () => {
		const key = mtime(macrosPath);
		if (key === formulaCache.key) return formulaCache.map;
		const map = new Map();
		try {
			for (const line of readFileSync(macrosPath, "utf8").split("\n")) {
				const m = line.match(/^\s*([01]*\.[01]*)\s*=\s*(.*?)\s*$/);
				if (m && m[2]) map.set(m[1], m[2]);
			}
		} catch {}
		formulaCache = { key, map };
		return map;
	};

	const rootStatus = (r) => {
		const root = r?.records?.find((x) => !x.id);
		return root ? { state: root.state, ...(root.kind && { kind: root.kind }), app: root.app, msg: root.msg ?? root.title, at: root.updated_at } : undefined;
	};
	// When each cel's state last changed, as seen here (first sight: the record's own time).
	const since = new Map(); // block -> { state, at }
	const sinceOf = (block, st) => {
		const state = st?.state ?? "";
		const was = since.get(block);
		if (was?.state === state) return was.at;
		const at = was ? Date.now() : Date.parse(st?.at ?? "") || Date.now();
		since.set(block, { state, at });
		return at;
	};

	// The last line worth reading in a cel: not blank, not a rule or a bare prompt, not an agent's footer of hints.
	const CHROME = /^[\s\u2500-\u257f\u2580-\u259f>❯›$%#·•*-]*$|shift\+tab to cycle|esc to interrupt|\? for shortcuts|^Resume this session with:$|^claude --resume |^⎿\s+Tip:|^Last login: /;
	// Claude Code's prompt box: a "❯ ..." line (often its grey suggested prompt) between two ─── rules. Not output.
	const RULE = /^[─-╿]{8,}$/;
	// Claude Code's "✻ Cogitated for 6m 53s · done 7:58 AM" after a turn: the line above it is the answer.
	const TURN_DONE = /^\S\s+\S+ for (?:\d+[hms]\s*)+/;
	const lastLine = (text) => {
		const lines = String(text ?? "").split("\n");
		const near = (i, step) => {
			for (let j = i + step; j >= 0 && j < lines.length; j += step) if (lines[j].trim()) return lines[j].trim();
			return "";
		};
		for (let i = lines.length - 1; i >= 0 && i > lines.length - 80; i--) {
			const l = lines[i].trim();
			if (!l || CHROME.test(l) || /[%$#❯>]$/.test(l) || TURN_DONE.test(l)) continue;
			if (/^[❯>]/.test(l) && RULE.test(near(i, -1)) && RULE.test(near(i, 1))) continue;
			// An agent's prose is hard-wrapped at an indent ("  DONE: ... /  Scan.app."): read its paragraph from the start.
			let s = l;
			const indent = lines[i].match(/^ {2,}(?=\S)/)?.[0];
			for (let j = i - 1; indent && j >= 0 && j > i - 6 && !/^[-*•\d]/.test(s); j--) {
				const up = lines[j];
				if (!up.startsWith(indent) || /^\s/.test(up.slice(indent.length)) || !up.trim()) break;
				s = `${up.trim()} ${s}`;
			}
			// A command at a shell prompt reads as "$ command" (prompt.zsh's "cel(x) user@host dir % ").
			return s
				.replace(/^(?:cel\([01.]*\) )?\S+@\S+ .*? [%$#] /, "$ ")
				.replace(/^[\u2500-\u257f│┃╭╰]+\s*|\s*[\u2500-\u257f│┃╮╯]+$/g, "").slice(0, 200);
		}
		return undefined;
	};

	// ---- Needs you: how many cels of the active window need the user, by stateOf, from statuses and job records alone (no
	// screens), cheap enough for the menu bar to ask every few seconds ----
	let needsCache = { at: 0, value: undefined };
	const needs = async () => {
		if (needsCache.value && Date.now() - needsCache.at < 2000) return needsCache.value;
		const view = await call("session.view");
		const w = view?.windows?.find((x) => x.window_id === view.active_window_id) ?? view?.windows?.[0];
		if (!w) return needsCache.value;
		const value = { needs: 0, blocked: 0, working: 0 };
		await Promise.all(
			celsOf(w).map(async ({ block }) => {
				const st = rootStatus(await call("com.superlogical.terminal.program_status", { block_id: block }));
				// The one screen read here: an agent Rex calls idle may still have background work.
				const { job } = jobsOf(block);
				const busy = agentIdle(st) ? busyOf(await capture(block), job) : undefined;
				const state = stateOf(st, job, busy);
				if (state === "needs") value.needs++;
				else if (state === "working") value.working++;
				if (st?.state === "blocked") value.blocked++;
			}),
		);
		needsCache = { at: Date.now(), value };
		return value;
	};

	// ---- The sheet ----
	let sheetCache = { at: 0, value: undefined, pending: undefined };
	const readSheet = async () => {
		const [view, list] = await Promise.all([call("session.view"), call("session.list_blocks")]);
		if (!view) return undefined;
		const blocks = new Map(); // id -> { label, window }
		for (const b of list?.blocks ?? []) blocks.set(b.block_id, { label: b.label ?? "", placement: b.placement, window: b.window_id });
		const windows = (view.windows ?? []).map((w) => {
			for (const b of w.blocks ?? []) if (!blocks.has(b.block_id)) blocks.set(b.block_id, { label: b.label ?? "", placement: "placed", window: w.window_id });
			return { id: w.window_id, label: w.label ?? "", active: w.window_id === view.active_window_id, cels: celsOf(w) };
		});
		const fx = formulas();
		const info = {};
		await Promise.all(
			[...blocks].map(async ([id, b]) => {
				const [size, status, text, proc] = await Promise.all([
					term("size", id),
					call("com.superlogical.terminal.program_status", { block_id: id }),
					term("format", id, { format: "text", unwrap: true, trim: true, max_bytes: MAX_VT }),
					call("com.superlogical.terminal.process", { block_id: id }),
				]);
				const st = rootStatus(status);
				const line = lastLine(text?.content);
				const { job, earlier } = jobsOf(id, b.label);
				const busy = agentIdle(st) ? busyOf(await capture(id), job) : undefined;
				const formula = fx.get(b.label);
				const title = job?.brief && taskTitle(job.brief);
				const fg = proc?.foreground;
				const choices = st?.state === "blocked" ? choicesOf(text?.content) : undefined;
				const done = st?.state === "done" ? lastDone(text?.content) : undefined;
				const stk = job ? stuck(id) : undefined;
				const state = stateOf(st, job, busy);
				const at = sinceOf(id, st);
				info[id] = {
					label: b.label,
					placement: b.placement,
					cols: size?.columns,
					rows: size?.rows,
					status: st,
					since: at,
					...(fg && { program: String(fg.argv0 ?? fg.name ?? "").replace(/^-/, "").split("/").pop(), cwd: fg.cwd }),
					...(line && { line }),
					state,
					...(busy?.background && { background: busy.background }),
					...(job && {
						worker: job.name,
						job: {
							...settled(run(job), state, at),
							...(title && { title }),
							...(job.todo && { todo: job.todo }),
							...(job.checks && { check: true }),
							...(job.waitingOn && { waitingOn: job.waitingOn }),
							...(job.model && { model: job.model }),
							...(job.modelWanted && { modelWanted: job.modelWanted }),
						},
					}),
					...(formula && { formula, reads: refsOf(formula) }),
					...(earlier.length && { runs: earlier.slice(0, 8).map((r) => settled(run(r), "idle")) }),
					...(choices && { choices }),
					...(done && { done }),
					...(stk && { stuck: stk }),
				};
			}),
		);
		return { revision: view.revision, windows, blocks: info, todos: todoCosts(), at: Date.now() };
	};
	// Each todo's cost, for By todo's ! at $100+ (UI.md §Rules 7 v16: containers sum what they hold): usage.cost over every
	// job record (current and earlier runs) whose todo is that todo or a part below it, parents followed up the todo list,
	// each job counted once. Todos with no costed job are left out. The window uses /api/cost/items instead once it exists.
	const todoCosts = () => {
		const parent = new Map(todos().map((t) => [t.id, t.parent]));
		const out = {};
		for (const j of jobs()) {
			if (!j.todo || !(j.usage?.cost > 0)) continue;
			for (let t = j.todo, seen = new Set(); t && !seen.has(t); t = parent.get(t)) {
				seen.add(t);
				out[t] = (out[t] ?? 0) + j.usage.cost;
			}
		}
		return out;
	};
	const sheet = async () => {
		if (sheetCache.value && Date.now() - sheetCache.at < SHEET_CACHE_MS) return sheetCache.value;
		sheetCache.pending ??= readSheet().finally(() => (sheetCache.pending = undefined));
		const value = await sheetCache.pending;
		if (value) sheetCache = { at: Date.now(), value };
		return value ?? sheetCache.value;
	};

	// Blocks that may be typed into: placed in a window of the session, or detached by rexcel with its job open; never the log; macro only by name.
	const writable = async (block, allowMacro) => {
		if (!BLOCK_ID.test(block)) return { error: "bad block id" };
		sheetCache.at = 0; // a fresh look before any write
		const s = await sheet();
		const b = s?.blocks[block];
		const placed = b && s.windows.some((w) => w.cels.some((c) => c.block === block));
		if (!placed) return jobs().some((j) => j.block === block && !j.closed) ? { label: "detached" } : { error: "not a cel of the rexcel sheet" }; // rexcel detach keeps its job open
		if (b.label === "log") return { error: "not the log block" };
		if (b.label === "macro" && !allowMacro) return { error: "the macro bar needs allowMacro" };
		return { label: b.label };
	};
	const record = (block, label, what) => {
		const line = `${new Date().toISOString()}\t${block}\t${label}\t${JSON.stringify(String(what).slice(0, 80))}\n`;
		try {
			appendFileSync(`${home}/control.log`, line);
		} catch (e) {
			log("sheet: control.log", e);
		}
	};

	// ---- Keys, as block.event key presses (the terminal encodes them for its current modes) ----
	const k = (key, { mods = "", text = "", cp = 0 } = {}) => ({
		key,
		mods,
		consumed_mods: "",
		text,
		unshifted_codepoint: cp,
		composing: false,
		action: "press",
	});
	const KEYS = {
		esc: k("escape"),
		tab: k("tab", { cp: 9 }),
		shift_tab: k("tab", { mods: "shift", cp: 9 }),
		up: k("arrow_up"),
		down: k("arrow_down"),
		left: k("arrow_left"),
		right: k("arrow_right"),
		enter: k("enter", { cp: 13 }),
		backspace: k("backspace", { cp: 8 }),
		ctrl_c: k("key_c", { mods: "ctrl", cp: 99 }),
		y: k("key_y", { text: "y", cp: 121 }),
		n: k("key_n", { text: "n", cp: 110 }),
	};
	const press = (block, name) => call("block.event", { block_id: block, event: { type: "key", payload: KEYS[name] } });

	// ---- Streams: one poller per watched block, shared by its viewers ----
	const watchers = new Map(); // block -> { clients: Set(res), timer, vt, size, status, n, busy }
	const sendTo = (res, msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`);
	const broadcast = (w, msg) => {
		for (const res of w.clients) sendTo(res, { block: w.block, ...msg });
	};
	const poll = async (block, w) => {
		if (w.busy) return;
		w.busy = true;
		try {
			if (Date.now() - (w.sizedAt ?? 0) >= SIZE_MS || !w.size) {
				w.sizedAt = Date.now();
				const [size, status] = await Promise.all([term("size", block), call("com.superlogical.terminal.program_status", { block_id: block })]);
				if (!size) {
					// Gone (closed) or Rex unreachable: say so after a few misses.
					if (++w.misses === 3) broadcast(w, { type: "gone" });
					return;
				}
				w.misses = 0;
				const next = { cols: size.columns, rows: size.rows };
				if (next.cols !== w.size?.cols || next.rows !== w.size?.rows) {
					w.size = next;
					w.vt = undefined; // repaint at the new size
				}
				const st = rootStatus(status);
				if (JSON.stringify(st) !== JSON.stringify(w.status)) broadcast(w, { type: "status", status: (w.status = st) });
			}
			const r = await term("format", block, { format: "vt", extra_cursor: true, extra_modes: true, max_bytes: MAX_VT });
			if (!r || typeof r.content !== "string") return;
			if (r.content !== w.vt) {
				w.vt = r.content;
				w.movedAt = Date.now();
				broadcast(w, { type: "frame", ...w.size, vt: r.content, truncated: !!r.id });
			}
		} finally {
			w.busy = false;
		}
	};
	const subscribe = (block, res) => {
		let w = watchers.get(block);
		if (!w) {
			w = { block, clients: new Set(), n: 0, misses: 0 };
			watchers.set(block, w);
			stream(block, w);
		}
		w.clients.add(res);
		// Instant paint for a later viewer; the first one gets it from the first poll.
		if (w.vt !== undefined) {
			if (w.status) sendTo(res, { block, type: "status", status: w.status });
			sendTo(res, { block, type: "frame", ...w.size, vt: w.vt });
		} else poll(block, w).catch(() => {});
		return () => {
			w.clients.delete(res);
			if (!w.clients.size) {
				clearInterval(w.timer);
				w.proc?.kill();
				watchers.delete(block);
			}
		};
	};
	// The cel's frames from workers/frames.lua, one `rex do` for as long as anyone watches (~30 fps, read in-process);
	// if it can't run or dies, polling as before (fast while it moves, else every POLL_MS).
	const pollEvery = (block, w) => {
		if (w.timer) return;
		w.timer = setInterval(() => {
			if (Date.now() - (w.movedAt ?? 0) > MOVING_MS && Date.now() - (w.polledAt ?? 0) < POLL_MS) return;
			w.polledAt = Date.now();
			poll(block, w).catch((e) => log("sheet: poll", e));
		}, FAST_MS);
	};
	const stream = (block, w) => {
		let p;
		try {
			p = spawn("rex", ["do", "-s", SESSION, new URL("./frames.lua", import.meta.url).pathname, "--args", JSON.stringify({ block })], { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			return pollEvery(block, w);
		}
		w.proc = p;
		let buf = "";
		p.stdout.setEncoding("utf8");
		p.stdout.on("data", (d) => {
			buf += d;
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				if (!line.startsWith("{")) continue;
				let m;
				try {
					m = JSON.parse(line);
				} catch {
					continue;
				}
				if (m.type === "frame") {
					w.size = { cols: m.cols, rows: m.rows };
					w.vt = m.vt;
					w.movedAt = Date.now();
					broadcast(w, { type: "frame", ...w.size, vt: m.vt, truncated: !!m.truncated });
				} else if (m.type === "status") {
					const st = m.status && Object.keys(m.status).length ? m.status : undefined;
					if (JSON.stringify(st) !== JSON.stringify(w.status)) broadcast(w, { type: "status", status: (w.status = st) });
				} else if (m.type === "gone") broadcast(w, { type: "gone" });
			}
		});
		p.on("exit", () => {
			if (w.proc === p) w.proc = undefined;
			if (watchers.get(block) === w && w.clients.size) pollEvery(block, w);
		});
	};

	const readBody = (req) =>
		new Promise((resolve) => {
			let s = "";
			req.on("data", (d) => (s += d));
			req.on("end", () => {
				try {
					resolve(JSON.parse(s || "{}"));
				} catch {
					resolve({});
				}
			});
		});

	// Answers true when it handled the request.
	const handle = async (req, res, url, { json }) => {
		if (url.pathname === "/api/sheet") {
			const s = await sheet();
			if (!s) return res.writeHead(503).end(), true;
			json(req, res, s);
			return true;
		}
		if (url.pathname === "/api/sheet/needs") {
			const n = await needs();
			if (!n) return res.writeHead(503).end(), true;
			json(req, res, n);
			return true;
		}
		if (url.pathname === "/api/cel/stream") {
			const blocks = [...new Set((url.searchParams.get("block") ?? "").split(","))].slice(0, 24);
			if (!blocks.length || !blocks.every((b) => BLOCK_ID.test(b))) return res.writeHead(400).end(), true;
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
			res.write(": hi\n\n");
			const offs = blocks.map((b) => subscribe(b, res));
			const beat = setInterval(() => res.write(": beat\n\n"), 15_000);
			req.on("close", () => {
				clearInterval(beat);
				for (const off of offs) off();
			});
			return true;
		}
		const read = url.pathname.match(/^\/api\/cel\/(block:[0-9a-f-]{36})\/read$/);
		if (read) {
			const r = await term("format", read[1], { format: "html", unwrap: true, trim: true, max_bytes: MAX_VT });
			if (!r || typeof r.content !== "string") return res.writeHead(404).end(), true;
			json(req, res, { html: r.content, truncated: !!r.id });
			return true;
		}
		// POST /api/cel/:block/size {cols, rows}: that terminal size for a canvas sized to its panel (resize.lua claims the
		// block, then resizes). Meant for a detached block (rexcel detach); a cel tiled in the Mac's sheet is sized back by
		// the app. Answers {applied, cols, rows}: the size after.
		const sz = url.pathname.match(/^\/api\/cel\/(block:[0-9a-f-]{36})\/size$/);
		if (sz && req.method === "POST") {
			const block = sz[1];
			const b = await readBody(req);
			const cols = Math.trunc(Number(b.cols)), rows = Math.trunc(Number(b.rows));
			if (!(cols >= 10 && cols <= 500 && rows >= 4 && rows <= 300)) return json(req, res, { error: "cols 10-500, rows 4-300" }), true;
			const ok = await writable(block, false);
			if (ok.error) return json(req, res, { error: ok.error }), true;
			const out = await rex(["do", "-s", SESSION, new URL("./resize.lua", import.meta.url).pathname, "--args", JSON.stringify({ block, cols, rows })]);
			let now = {};
			try {
				now = JSON.parse(String(out ?? "").split("\n").filter((l) => l.startsWith("{")).at(-1) ?? "{}");
			} catch {}
			return json(req, res, { applied: now.cols === cols && now.rows === rows, cols: now.cols, rows: now.rows }), true;
		}
		const m = url.pathname.match(/^\/api\/cel\/(block:[0-9a-f-]{36})\/(write|key)$/);
		if (m && req.method === "POST") {
			const [, block, action] = m;
			const b = await readBody(req);
			const ok = await writable(block, b.allowMacro === true);
			if (ok.error) return json(req, res, { error: ok.error }), true;
			if (action === "write") {
				const text = typeof b.text === "string" ? b.text : "";
				if (!text && !b.enter) return res.writeHead(204).end(), true;
				record(block, ok.label, `text(${[...text].length})${b.enter ? "⏎" : ""}`); // length only: a token typed here must not land on disk
				if (text && !(await term("write", block, { data: text }))) return json(req, res, { error: "write failed" }), true;
				// Enter as its own key press, a beat later, so a program reading a paste still sees it as Enter.
				if (b.enter) {
					if (text) await new Promise((r) => setTimeout(r, 60));
					await press(block, "enter");
				}
			} else {
				if (!KEYS[b.key]) return json(req, res, { error: `unknown key ${b.key}` }), true;
				record(block, ok.label, `<${b.key}>`);
				if (!(await press(block, b.key))) return json(req, res, { error: "key failed" }), true;
			}
			for (const w of [watchers.get(block)]) if (w) setTimeout(() => poll(block, w).catch(() => {}), 80);
			json(req, res, { ok: true });
			return true;
		}
		return false;
	};

	return { handle, sheet, keys: Object.keys(KEYS) };
};
