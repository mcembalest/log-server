// Claude Code hooks: what the worker agent's own hooks say, on the job record (job.hooks), and what the watcher and the
// engine decide on from it (turnOf; BRIEF-hooks-phase2): whether the turn ended and with how many background tasks still
// running (the last Stop after the last UserPromptSubmit), its last message's tail, and whether it waits on a permission
// or a question (a PermissionRequest newer than both). Facts from the hooks-phase0 trials: Stop fires once per turn; a
// background task's news wakes the agent for a new turn (so the last Stop with no background tasks means done);
// PermissionRequest fires as the dialog appears (~6 s before the bell), an AskUserQuestion as one too (told by
// tool_name); an interrupt, a kill and a refused trust prompt fire nothing (the screen and the lease still cover those).
//
// The hooks are in the worker agent's one --settings JSON (engine.lua AGENT, workers/contained). Each appends one line,
// its stdin payload plus _ts (ms), to the job's hook file:
//   contained:   /scratch/hook-events.jsonl in the container = <scratchOf(job)>/scratch/hook-events.jsonl on the Mac
//                (gone with the scratch at cleanup, so finish() drains it before unContain);
//   uncontained: $REXCEL_HOME/hooks/<REX_BLOCK>.jsonl, one per cel (Rex's block id, in every cel's environment); an agent
//                a cel keeps across jobs keeps appending to it, so a job reads it only from where it first looked (a tail
//                at most TAIL_START back) and only lines stamped at or after its set. rexcel tidy removes it once every
//                record on its cel closed (jobs-lifecycle.mjs tidyContainers).
// The file is the agent's environment's to write: hostile. Bytes are capped per job (MAX_KEPT parsed, MAX_SCAN scanned in
// all, so an overlong line is skipped, not read whole), lines over MAX_LINE are dropped, each line is JSON.parse'd in a
// try, only known fields of the right type are kept, and no payload value is ever a path, a command or code.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { scratchOf } from "./jobs-shared.mjs";

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "PermissionRequest", "Notification", "SessionEnd"];
export const MAX_KEPT = 2 << 20; // bytes of lines parsed, per job
export const MAX_SCAN = 64 << 20; // bytes read in all, per job (overlong lines skipped included)
export const MAX_LINE = 256 << 10;
export const TAIL_START = 256 << 10; // an uncontained cel's file: where a new job first looks, at most this far back from its end
const CHUNK = 64 << 10;
const MAX_HOOK_EVENTS = 60; // timeline lines (job.hooks.log) per job; counts go on past it
const TIMELINE = new Set(["Stop", "PermissionRequest", "Notification"]);
const BLOCK = /^block:[0-9a-f-]{36}$/;

const oneLine = (s, n) => {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const str = (v, n = 80) => (typeof v === "string" && v ? oneLine(v, n) : undefined);

// The job's hook file, or undefined (not an agent job, or no block a path can be made of).
export const hookFile = (job, home) => {
	if (job?.kind !== "agent") return undefined;
	if (job.contained) return join(scratchOf(job, home), "scratch", "hook-events.jsonl");
	return typeof job.block === "string" && BLOCK.test(job.block) ? join(home, "hooks", `${job.block}.jsonl`) : undefined;
};

// One payload into the summary; returns the timeline text for the events that get one.
const apply = (h, p) => {
	const name = typeof p.hook_event_name === "string" && HOOK_EVENTS.includes(p.hook_event_name) ? p.hook_event_name : undefined;
	if (!name) return void (h.unknown = (h.unknown ?? 0) + 1);
	const ts = Number.isFinite(p._ts) ? p._ts : undefined;
	h.counts[name] = (h.counts[name] ?? 0) + 1;
	if (ts !== undefined) h.lastAt = ts;
	if (name === "Stop") {
		const bg = Array.isArray(p.background_tasks) ? p.background_tasks.length : undefined;
		// Its tail: the end is what says whether the turn ended on a DONE:, VERIFIED: or FAILED: line.
		const all = typeof p.last_assistant_message === "string" ? oneLine(p.last_assistant_message, Infinity) : undefined;
		const msg = all !== undefined && all.length > 400 ? `…${all.slice(-399)}` : all;
		h.stop = { ...(ts !== undefined && { at: ts }), ...(bg !== undefined && { background: bg }), ...(msg !== undefined && { message: msg }) };
		return `Stop · ${bg === undefined ? "background ?" : `${bg} background`}${msg ? ` · ${oneLine(msg, 160)}` : ""}`;
	}
	if (name === "PermissionRequest") {
		h.permission = { ...(ts !== undefined && { at: ts }), ...(str(p.tool_name) && { tool: str(p.tool_name) }) };
		return `PermissionRequest · ${h.permission.tool ?? "?"}`;
	}
	if (name === "Notification") {
		const type = str(p.notification_type) ?? str(p.type);
		h.notification = { ...(ts !== undefined && { at: ts }), ...(type && { type }) };
		return `Notification · ${type ?? "?"}${str(p.message) ? ` · ${str(p.message, 120)}` : ""}`;
	}
	if (name === "UserPromptSubmit") h.prompt = { ...(ts !== undefined && { at: ts }) };
	if (name === "SessionEnd") h.sessionEnd = { ...(ts !== undefined && { at: ts }), ...(str(p.reason) && { reason: str(p.reason) }) };
	if (name === "StopFailure") h.stopFailure = { ...(ts !== undefined && { at: ts }), ...(str(p.error ?? p.reason, 200) && { error: str(p.error ?? p.reason, 200) }) };
	return undefined;
};

// What job.hooks says of the agent's turn, or undefined when no hook has been read (an old Claude Code, or none written
// yet: the caller decides as it would without hooks). ended: the last Stop came at or after the last UserPromptSubmit
// (false while a turn is under way, or its Stop is late); then background (that Stop's count of background tasks still
// running) and message (its last text's tail). blocked: "question" (AskUserQuestion) or "permission · TOOL" while a
// PermissionRequest is newer than the last Stop and prompt, with blockedAt its time.
export const turnOf = (h) => {
	if (!h?.counts || !Object.values(h.counts).some((n) => n > 0)) return undefined;
	const stopAt = h.stop?.at ?? -Infinity;
	const promptAt = h.prompt?.at ?? -Infinity;
	const ended = !!h.stop && stopAt >= promptAt;
	const p = h.permission;
	const blocked = p && (p.at ?? -Infinity) > Math.max(stopAt, promptAt) ? (p.tool === "AskUserQuestion" ? "question" : `permission${p.tool ? ` · ${p.tool}` : ""}`) : undefined;
	return { ended, ...(ended && { background: h.stop.background ?? 0, message: h.stop.message }), ...(blocked && { blocked, blockedAt: p.at }) };
};

// Reads the job's hook file from where it left off to its end (within the caps) into job.hooks, and calls
// event(job, "hook", text) for each Stop, PermissionRequest and Notification. old: the record this one continues (it
// starts where that one stopped when they share the file). Returns whether job.hooks changed. Never throws.
export const readHooks = (job, { home, event = () => {}, old, now = Date.now() } = {}) => {
	try {
		const file = hookFile(job, home);
		if (!file) return false;
		let fd;
		try {
			fd = openSync(file, "r");
		} catch {
			return false; // none yet (an agent not started, a Claude Code that ran no hook)
		}
		try {
			const size = fstatSync(fd).size;
			let h = job.hooks && job.hooks.file === file ? job.hooks : undefined;
			let changed = false;
			if (!h) {
				const from = old?.hooks?.file === file && Number.isInteger(old.hooks.offset) ? old.hooks.offset : undefined;
				const tailFrom = job.contained ? 0 : Math.max(0, size - TAIL_START);
				const offset = Math.min(from ?? tailFrom, size);
				// A tail start mid-line skips to the next line start.
				let mid = false;
				if (offset > 0 && from === undefined) {
					const b = Buffer.alloc(1);
					mid = readSync(fd, b, 0, 1, offset - 1) !== 1 || b[0] !== 10;
				}
				h = { file, offset, kept: 0, scanned: 0, counts: {}, ...(mid && { skip: true }) };
				if (!job.contained) h.since = job.set ?? job.start ?? now;
				job.hooks = h;
				changed = true;
			}
			if (size < h.offset) Object.assign(h, { offset: 0, skip: false, truncated: (h.truncated ?? 0) + 1 }); // rewritten
			// Timeline lines live in h.log, not job.events: an event there would move heartbeat() (jobs-store.mjs) and so the
			// todo lease, and would share EVENTS_KEPT with the events neverStarted reads (CHECK-hooks-phase1).
			const shown = () => h.log?.length ?? 0;
			let pos = h.offset;
			let carry = Buffer.alloc(0); // the line being read (whole lines are parsed as they complete)
			const buf = Buffer.alloc(CHUNK);
			while (pos < size && h.scanned < MAX_SCAN && h.kept < MAX_KEPT) {
				const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos, MAX_SCAN - h.scanned), pos);
				if (n <= 0) break;
				h.scanned += n;
				let start = 0;
				for (let i = buf.indexOf(10, 0); i !== -1 && i < n; i = buf.indexOf(10, i + 1)) {
					const piece = buf.subarray(start, i);
					const line = carry.length ? Buffer.concat([carry, piece]) : piece;
					carry = Buffer.alloc(0);
					const end = pos + i + 1;
					start = i + 1;
					if (h.skip) {
						// the rest of an overlong line, or a line cut by a tail start: dropped
						Object.assign(h, { skip: false, offset: end });
						changed = true;
						continue;
					}
					h.offset = end;
					changed = true;
					if (line.length > MAX_LINE) {
						h.dropped = (h.dropped ?? 0) + 1;
						continue;
					}
					h.kept += line.length + 1;
					let p;
					try {
						p = JSON.parse(line.toString("utf8"));
					} catch {
						h.garbage = (h.garbage ?? 0) + 1;
						continue;
					}
					if (!p || typeof p !== "object" || Array.isArray(p)) {
						h.garbage = (h.garbage ?? 0) + 1;
						continue;
					}
					if (h.since !== undefined && Number.isFinite(p._ts) && p._ts < h.since) continue; // the cel's job before
					const text = apply(h, p);
					if (text && TIMELINE.has(p.hook_event_name) && shown() < MAX_HOOK_EVENTS) (h.log ??= []).push({ at: Number.isFinite(p._ts) ? p._ts : now, text });
					if (h.kept >= MAX_KEPT) break;
				}
				if (h.kept >= MAX_KEPT) break;
				const rest = buf.subarray(start, n);
				if (h.skip) {
					h.offset = pos + n; // still inside a dropped line
					changed = true;
				} else if (carry.length + rest.length > MAX_LINE) {
					// an overlong line: dropped without being kept, read on to its newline
					Object.assign(h, { skip: true, offset: pos + n, dropped: (h.dropped ?? 0) + 1 });
					carry = Buffer.alloc(0);
					changed = true;
				} else carry = Buffer.concat([carry, rest]);
				pos += n;
			}
			// A last line without its newline is left for the next read (its writer may be mid-line). Reading stops for
			// good at a cap: said once on the record.
			if ((h.kept >= MAX_KEPT || h.scanned >= MAX_SCAN) && !h.capped) Object.assign(h, { capped: true }), (changed = true);
			return changed;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
};
