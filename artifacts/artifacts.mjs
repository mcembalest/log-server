// Artifacts: pages, diagrams, documents and code log makes, each with its own thread, the Claude desktop pattern in
// log's view. An artifact is a durable document (rexcel.artifact, rewindable) on its own conversation, which is its
// thread: same model, tools and sections as log, plus an instruction scoped to the artifact. Every change is a new
// version, and every version stays readable. The main chat only shows a card.
//
// Versions keep their source in the document (versions[n-1].source) rather than being read back with snapshotAsOf():
// snapshotAsOf() is keyed by entry, and versions don't line up with entries (two edits in one tool round share an
// entry; an edit made from the main chat lands in a thread that writes no entry at all).
//
// The model's `artifact` tool (create, update, read) works in log's root conversation and in every thread. The view
// talks to /api/artifacts (list, get, versions, send, stop, frame, and one event stream for the list and the open
// artifact's thread), and artifacts render in a sandboxed frame from our own bundle at /artifact-runtime/ (built from
// web/ by vite.artifact.config.ts): React, ReactDOM, lucide-react, @xyflow/react and elkjs, no CDN. React/TSX
// sources are compiled here with esbuild, and their Tailwind classes compiled with web/'s Tailwind, per version.
import { rawView } from "./raw.mjs";
import { contextView } from "../harness/context.mjs";
import { COMPACT_AT, CONTEXT_LIMIT } from "../usage/cost.mjs";
import { TZ } from "../server/organs.mjs";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize } from "node:path";
import { ROOT as CLAUDE_PROJECTS, readSession, sessionsSince } from "../usage/claudecode.mjs";
import { locate } from "../ref/files.mjs";
import { sameOrigin, tokenFile } from "../server/origin.mjs";
import { artifactPdf, fileName as pdfName } from "./pdf.mjs";
import { heldDataDirs, openStore } from "../workers/jobs.mjs";
import { interrupt } from "../server/steer.mjs";
import { repeated } from "../server/nonce.mjs";
import { ORGAN_THREADS } from "../usage/cost-items.mjs";
import { namedTodos, ownerId, todoLine, Todos } from "../todos/todos.mjs";
import { configure, defineDoc, defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { dataRootOf, HARD_FLAGS, hardEnv, inWritable, repoGuard, sealed, stagedGit, stagedGitAsync } from "../workers/safegit.mjs";
import { logHome, placePath } from "../server/places.mjs";
import { shareLine } from "../server/sharing.mjs";
import { Clothes, describe, dress, onClothes, told } from "./clothes.mjs";
import { del as stateDel, entries as stateEntries } from "../server/state.mjs";

const TYPES = ["react", "html", "markdown", "svg", "code"];
const USER = "log.user";
const EVENT = "log.event";

export const Artifact = defineDoc({
	kind: "rexcel.artifact",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "current",
	initial: () => ({ title: "", type: "html", source: "", version: 0, versions: [] }),
	// A base every 20 changes bounds replay; each change is one version.
	checkpointWhen: ({ deltasSinceBase }) => deltasSinceBase >= 20,
});

// Every artifact, newest last, for the list and the chat's cards (a card finds its artifact by the call that made it).
export const ArtifactIndex = defineDoc({
	kind: "rexcel.artifacts",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: ({ deltasSinceBase }) => deltasSinceBase >= 50,
});

// Third person: a message dropped into a thread by someone other than the user (first person) and the thread itself
// (second person), e.g. log in the main chat. Shown centered between the two.
export const THIRD = "log.third";
export const thirdInput = (text, by, at = Date.now()) => ({
	type: "input",
	content: `[${new Date(at).toLocaleString("en-US", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" })} · third person: from ${by}, not the user] ${text}`,
	entry: { kind: THIRD, data: { text, at, by } },
});

const instructions = (id, title, path) =>
	`You are editing artifact ${id} ("${title}") in its own thread. The user sees the artifact beside this thread, live. ` +
	(path ? `It is the file ${path}: every version is written to it, and edits made to the file outside become versions too. ` : "") +
	`Make each requested change as a new version with the artifact tool (update, id ${id}): edits[] for targeted ` +
	`changes, source to rewrite. Read it first (artifact read) when you don't have its current source. Prefer cutting: ` +
	`remove what isn't asked for, keep it small, and answer in a line or two; the artifact is the answer. ` +
	`A message marked "third person: from log" comes from log in the user's main chat, not from the user: take it as context, ` +
	`and act on it only if it says the user asked for it. When something needs the user's decision, flag it (artifact flag {text}): ` +
	`it goes to this artifact's room, and on up to the main chat. ` +
	`Tell a todo's owner; don't gate or set jobs for a todo you don't own.`;

// ---- Rooms ----
// A room is the same kind of thing as an artifact: a durable conversation (its thread) plus a document, here a Room doc
// that holds its members. The root conversation (the main chat) is the outermost room. Every artifact and room has one
// home room (index entry `home`); the home relation is a tree rooted at the main chat. Its home owns it: the home room
// (and the thing's own thread, and the user) may update, move, retitle and delete it; anyone may read it or tell its thread.
// The index is the source of truth: ArtifactIndex.items (artifacts, the shape old views read, plus home)
// and ArtifactIndex.rooms (rooms, the main chat first, with home null); `root` is the main chat's id. Each room's Room
// doc mirrors its members (syncRooms, in the same commit), and a room's thread is told what it contains.
export const Room = defineDoc({
	kind: "rexcel.room",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ title: "", home: null, members: [] }),
	checkpointWhen: () => true, // each write replaces the whole member list
});

const roomOf = (ix, id) => ix.rooms?.find((r) => r.id === id);
const itemOf = (ix, id) => ix.items.find((i) => i.id === id);
const thingOf = (ix, id) => roomOf(ix, id) ?? itemOf(ix, id);
const isRoom = (ix, id) => !!roomOf(ix, id);
// The rooms from the main chat down to id (id itself last), following homes.
const homePath = (ix, id) => {
	const out = [];
	for (let t = thingOf(ix, id); t && out.length < 64; t = t.home == null ? undefined : roomOf(ix, t.home)) out.unshift(t);
	return out;
};
// Where a conversation acts from: a room in itself, an artifact's thread in its home, anything else in the main chat.
const roomFor = (ix, conv) => (isRoom(ix, conv) ? conv : (itemOf(ix, conv)?.home ?? ix.root));
const nameOf = (ix, id) => {
	if (id === ix.root) return "the main chat";
	const r = roomOf(ix, id);
	if (r) return `room ${id} "${r.title}"`;
	const i = itemOf(ix, id);
	return i ? `artifact ${id} "${i.title}"` : String(id);
};
// as: the conversation asking (a tool call's); undefined for the user themselves (the view's HTTP calls).
const mayChange = (ix, id, as) => as === undefined || as === id || (thingOf(ix, id)?.home != null && thingOf(ix, id).home === as);
const mustChange = (ix, id, as, what) => {
	if (!mayChange(ix, id, as))
		throw new Error(`${nameOf(ix, as)} doesn't own ${nameOf(ix, id)}, so it can't ${what} it; its home, ${nameOf(ix, thingOf(ix, id).home)}, does (tell it)`);
};
const roomArg = (ix, raw, as) => {
	const id = raw === undefined || raw === null || raw === "" ? roomFor(ix, as) : idOf(raw);
	if (!isRoom(ix, id)) throw new Error(`no room ${raw}`);
	return id;
};

const members = (ix, roomId) => [
	...ix.rooms.filter((r) => r.home === roomId).map((r) => ({ id: r.id, kind: "room", title: r.title, how: "home" })),
	...ix.items.filter((i) => i.home === roomId).map((i) => ({ id: i.id, kind: "artifact", title: i.title, type: i.type, how: "home" })),
];
const memberLines = (ix, roomId) =>
	members(ix, roomId)
		.map((m) => `- ${m.kind} ${m.id} "${m.title}"${m.type ? ` (${m.type})` : ""}`)
		.join("\n") || "(nothing yet)";

const roomInstructions = (ix, id) => {
	const r = roomOf(ix, id);
	return (
		`You are the thread of room ${id} ("${r.title}") in log, the user's workspace. A room holds artifacts and other rooms, ` +
		`each with its own thread; the main chat is the outermost room. This room's home: ${homePath(ix, id).slice(0, -1).map((x) => nameOf(ix, x.id)).join(" › ")}.\n` +
		`It contains:\n${memberLines(ix, id)}\n` +
		`You own what is homed here: update, move, retitle and delete it with the artifact tool. Anything you can ` +
		`read, and tell its thread (artifact tell {id, text}). Make new things here (artifact create or room, with room ${id}). ` +
		`A message "flag for the user" from a member's thread: settle it yourself if you can, otherwise pass it up with artifact ` +
		`flag {text} (say who it came from), which goes to this room's home and on up to the main chat. ` +
		`A message marked "third person" comes from another thread, not from the user. ` +
		`Tell a todo's owner; don't gate or set jobs for a todo you don't own. Be brief.`
	);
};

// Each room's Room doc and thread instructions, from the index; only rooms whose members changed are written.
const syncRooms = async (tx, ix) => {
	for (const r of ix.rooms) {
		const doc = await tx.doc(Room, r.id);
		const next = { title: r.title, home: r.home ?? null, members: members(ix, r.id) };
		if (JSON.stringify({ title: doc.title, home: doc.home, members: doc.members }) === JSON.stringify(next)) continue;
		Object.assign(doc, next);
		if (r.id !== ix.root) await configure(tx, r.id, { instructions: roomInstructions(ix, r.id) });
	}
};

// The todo tool is offered only in the main chat, the eight organ threads and the Log room (ORGAN_THREADS.md,
// Other threads flag, and lose it both as a tool and from the codemode listing. Set on
// every thread at creation and, for older ones, at start.
export const NO_TODO = { tools: { remove: [{ name: "todo" }] } };
export const HAS_TODO = ORGAN_THREADS;
const noTodo = (id) => (HAS_TODO.has(id) ? {} : NO_TODO);

// Old indexes: the main chat becomes the outermost room, and every artifact without a home is homed there. The cut
// references and second owners (`refs`, `owners`) are stripped. Idempotent; run at every start.
export const migrateRooms = async (tx, rootId) => {
	const ix = await tx.doc(ArtifactIndex);
	ix.rooms ??= [];
	ix.root = rootId;
	if (!roomOf(ix, rootId)) ix.rooms.unshift({ id: rootId, title: "Main chat", home: null, at: Date.now(), updatedAt: Date.now() });
	for (const t of [...ix.items, ...ix.rooms]) {
		const cut = "owners" in t || "refs" in t;
		delete t.owners;
		delete t.refs;
		if (t.id === rootId) continue;
		const fresh = t.home === undefined && !cut;
		if (t.home === undefined || !roomOf(ix, t.home)) t.home = rootId;
		if (fresh && !HAS_TODO.has(t.id)) await configure(tx, t.id, NO_TODO);
	}
	await syncRooms(tx, ix);
	for (const id of ORGAN_THREADS) if (id === rootId || roomOf(ix, id) || ix.items.some((t) => t.id === id)) await restoreTodo(tx, id);
};

// Organ threads may have the tool removed in their stored config; `tools: null` clears the stored filter back to the
// host default (pi-durable configure), which offers todo. Idempotent: clearing an unset filter changes nothing.
export const restoreTodo = async (tx, id) => configure(tx, id, { tools: null });

const roomCreateIn = async (tx, { title, room, as, model, call }) => {
	const ix = await tx.doc(ArtifactIndex);
	const home = roomArg(ix, room, as);
	title = String(title ?? "").trim() || "Untitled room";
	const thread = await tx.createConversation({ ownership: { kind: "ownerless" } });
	const now = Date.now();
	ix.rooms.push({ id: thread.id, title, home, ...(as !== undefined && { from: as }), ...(call && { call }), at: now, updatedAt: now });
	await configure(tx, thread.id, { ...(model && { model: { provider: model.provider, modelId: model.modelId } }), instructions: roomInstructions(ix, thread.id), ...noTodo(thread.id) });
	await syncRooms(tx, ix);
	return { id: thread.id, title, home };
};

// move: {id, room}, asked by the conversation `as`.
const roomActIn = async (tx, action, { id, room, as }) => {
	const ix = await tx.doc(ArtifactIndex);
	const t = thingOf(ix, id);
	if (!t || id === ix.root) throw new Error(id === ix.root ? "the main chat is the outermost room; it has no home" : `no artifact or room ${id}`);
	const r = roomArg(ix, room, as);
	let said;
	if (action === "move") {
		mustChange(ix, id, as, "move");
		if (isRoom(ix, id) && homePath(ix, r).some((x) => x.id === id)) throw new Error(`room ${id} can't move into itself or a room inside it`);
		if (t.home === r) return `${nameOf(ix, id)} is already homed in ${nameOf(ix, r)}.`;
		const from = t.home;
		t.home = r;
		said = `Moved ${nameOf(ix, id)} from ${nameOf(ix, from)} to ${nameOf(ix, r)}.`;
	} else throw new Error(`no room action ${action}`);
	t.updatedAt = Date.now();
	await syncRooms(tx, ix);
	return said[0].toUpperCase() + said.slice(1);
};

// Off the list (its doc, versions and thread stay in the durable history). A room's homed members move up to its
// home.
const deleteIn = async (tx, id, as) => {
	const ix = await tx.doc(ArtifactIndex);
	const t = thingOf(ix, id);
	if (!t) return undefined;
	if (id === ix.root) throw new Error("the main chat can't be deleted");
	mustChange(ix, id, as, "delete");
	const room = isRoom(ix, id);
	if (room) {
		for (const x of [...ix.items, ...ix.rooms]) {
			if (x.home === id) x.home = t.home;
		}
		ix.rooms.splice(ix.rooms.indexOf(t), 1);
	} else ix.items.splice(ix.items.indexOf(t), 1);
	await syncRooms(tx, ix);
	return { title: t.title, room };
};

// The lines a tell or a flag naming todos ends with: each named todo's state, read from the list now (at delivery), not
// from the sender's view of it. items: the todo list; explicit: a todo id the caller gave.
const todoLines = (ix, text, items, explicit) =>
	namedTodos(text, items, explicit)
		.slice(0, 3)
		.map((id) => todoLine(items.find((t) => t.id === id), (o) => nameOf(ix, ownerId(o, ix.root))));
// A third-person message's text: body, then the current lines of the todos `named` (the sender's words) names.
export const withTodoLines = (ix, body, named, items, explicit) => [body, ...todoLines(ix, named, items, explicit)].join("\n");

// Where a flag naming a todo goes: to the todo's owner when that is another thread, not the flagger and not a room the
// flag is passing up through (an owner's home tree stays an ordinary flag: it would only bounce back down); else undefined.
const ownerRoute = (ix, as, text, items, explicit) => {
	for (const id of namedTodos(text, items, explicit)) {
		const owner = ownerId(items.find((t) => t.id === id)?.owner, ix.root);
		if (owner === undefined || owner === as || !thingOf(ix, owner)) continue;
		if (homePath(ix, owner).some((x) => x.id === as)) continue;
		return { to: owner, todo: id };
	}
};

// A flag goes up one room: from a thread to its home room's thread, as a third-person message. Answers where it went.
// A flag naming a todo that another thread owns goes to that owner alone, not up the tree. todos(): the list now.
// main: a flag that is plainly the user's call by kind (a package, spending, a deletion, anything public, a design change)
// skips the rooms and goes straight to the main chat (rooms would only pass such flags up unchanged).
export const flagUp = async (ix, as, text, conversation, context, { todos = async () => [], todo, main = false } = {}) => {
	const items = (await todos()) ?? [];
	const routed = ownerRoute(ix, as, text, items, todo);
	if (as === ix.root && !routed) throw new Error("you are the main chat, the outermost room: make it a gated todo yourself (todo tool, gate)");
	const to = routed ? routed.to : main ? ix.root : (thingOf(ix, as)?.home ?? ix.root);
	const conv = await conversation(to);
	if (!conv) throw new Error(`no thread for ${nameOf(ix, to)}`);
	const ask =
		to === ix.root
			? "Make it a gated todo for the user (todo tool, with gate), unless you can settle it yourself."
			: "Settle it if you can; otherwise pass it up with artifact flag {text}, saying who it came from.";
	const own = routed ? `You own todo ${routed.todo}, so it came to you. ` : "";
	const body = withTodoLines(ix, `Flag for the user from ${nameOf(ix, as)}: ${text}\n\n${own}${ask}`, text, items, todo);
	const draft = { ...thirdInput(body, nameOf(ix, as)), whenBusy: "followUp" };
	const sub = await conv.submit(draft, context);
	if (flagEnv.ctx)
		guardFlag({ ...flagEnv, sub, draft, from: nameOf(ix, as), to: nameOf(ix, to), conversation: () => flagEnv.conversation(to) }).catch((e) =>
			console.error("flag guard:", e.message),
		);
	return nameOf(ix, to);
};

// A flag lost to a failed run: when the run that took it
// ends in an error (a 529, an overload, a credential error: the submission ends unanswered), it is submitted once more
// FLAG_RETRY_MS later; if that run fails too, one third-person line goes to the main chat. In memory only: a restart
// in between drops the retry. The model still decides what the flag means. flagEnv is set by startArtifacts.
const flagEnv = { ctx: undefined, conversation: undefined, note: undefined, index: undefined, home: undefined };
export const FLAG_RETRY_MS = Number(process.env.REXCEL_FLAG_RETRY_MS) || 120_000;
// The error a submission's run ended in, or undefined when it was answered (or the user stopped it).
export const runError = async (sub, ctx) => {
	const rec = await sub.wait(ctx);
	if (rec.status !== "unanswered" || ["aborted", "manual"].includes(rec.reason)) return undefined;
	const why = typeof rec.detail === "string" && rec.detail ? rec.detail : rec.reason;
	return String(why ?? "unanswered").split("\n")[0].slice(0, 200);
};
// conversation(): the flag's thread, for the retry; note(text): one line to the main chat.
export const guardFlag = async ({ sub, draft, from, to, ctx, conversation, note, wait = (ms) => new Promise((r) => setTimeout(r, ms)), ms = FLAG_RETRY_MS }) => {
	if (!(await runError(sub, ctx))) return "handled";
	await wait(ms);
	const error = await runError(await (await conversation()).submit(draft, ctx), ctx);
	if (!error) return "retried";
	await note(`flag from ${from} to ${to} wasn't handled: ${error}`);
	return "noted";
};

// The user's notes dropped by a new version (droppedNotes): one flag to the artifact's home thread, by flagUp, with the
// writer, the diff and a one-step restore. The version itself stays; nothing is blocked or reverted.
const notesFlag = async (id, n, dropped, writer) => {
	if (!flagEnv.ctx || !dropped) return;
	const ix = await flagEnv.index();
	const port = Number(process.env.REXCEL_PORT) || 4747;
	const who = writerText({ writer }, (x) => nameOf(ix, x));
	const count = (k, what) => k && `${what} ${k} line${k === 1 ? "" : "s"}`;
	const did = [count(dropped.lines.length, "removed"), count(dropped.changes.length, "changed")].filter(Boolean).join(" and ");
	const changed = dropped.changes.length ? `\n\nChanged (before → after):\n${dropped.changes.map((c) => `- ${c.before.trim()} → ${c.after.trim()}`).join("\n")}` : "";
	const text =
		`v${n} (writer: ${who}) ${did} of the user's notes (above ## Agent notes). The version stays.${changed}` +
		`\n\n\`\`\`diff\n${dropped.diff}\n\`\`\`\n\nRestore, which puts them back in the newest version (a changed line in place, the rest on top): ` +
		`curl -sX POST http://localhost:${port}/api/artifacts/${id}/restore -H 'content-type: application/json' -H "x-log-token: $(cat ${tokenFile()})" -d '{"version":${n}}'`;
	return flagUp(ix, id, text, flagEnv.conversation, flagEnv.ctx);
};
const flagNotes = (id, a) => a?.dropped && notesFlag(id, a.version, a.dropped, a.writer).catch((e) => console.error("notes flag:", e.message));

const listText = (ix, roomId) => `${homePath(ix, roomId).map((x) => nameOf(ix, x.id)).join(" › ")}\n${memberLines(ix, roomId)}`;

// Whether the newest input of the calling conversation is the user's own (first person, not a cel event or a drop-in).
const maxAsked = async (tx, conversationId) => {
	const page = await tx.scanEntries({ conversationId, order: "descending" }, 60);
	for (const e of page.items) if (e.kind === USER || e.kind === EVENT || e.kind === THIRD) return e.kind === USER;
	return false;
};

// The message that asked for a change: the newest input of the calling conversation (the user's, or a cel event's).
const askingMessage = async (tx, conversationId) => {
	const page = await tx.scanEntries({ conversationId, order: "descending" }, 60);
	for (const e of page.items) {
		if (e.kind === USER || e.kind === EVENT) return String(e.data?.text ?? "").slice(0, 300);
		const m = e.model?.[0];
		if (m?.role === "user") return (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("")).slice(0, 300);
	}
	return "";
};

// Conversation ids are numbers; the model and URLs send them as text.
const idOf = (s) => (/^\d+$/.test(String(s ?? "")) ? Number(s) : s);

const applyEdits = (source, edits) => {
	let out = source;
	for (const [i, e] of edits.entries()) {
		if (typeof e?.oldText !== "string" || typeof e?.newText !== "string" || !e.oldText) throw new Error(`edits[${i}] needs oldText and newText`);
		const at = out.indexOf(e.oldText);
		if (at < 0) throw new Error(`edits[${i}].oldText not found in the current source`);
		if (out.indexOf(e.oldText, at + 1) >= 0) throw new Error(`edits[${i}].oldText occurs more than once; add context to make it unique`);
		out = out.slice(0, at) + e.newText + out.slice(at + e.oldText.length);
	}
	return out;
};

// by: the old free-form author (a conversation id, "http", "outside"), kept so old versions still read. writer: who
// wrote this version, only as far as there is evidence: {kind: "thread", id} (a conversation's
// artifact tool), {kind: "job", id, cel} (a rexcel job whose transcript shows the write), {kind: "commit", hash} (a git
// commit of exactly this content, made just after), {kind: "max", via: "web"} (the view's own save), or
// {kind: "unknown", via?}. Never a guess.
const version = (doc, source, message, by, writer = { kind: "unknown" }) => {
	const n = doc.version + 1;
	doc.source = source;
	doc.version = n;
	doc.versions.push({ n, at: Date.now(), message, by, writer, source });
	return n;
};

// A version's writer as a label, for the view and flags; old versions (no writer) by their `by`.
const writerText = (v, name = String) => {
	const w = v?.writer;
	if (!w) return typeof v?.by === "number" ? name(v.by) : v?.by === "outside" ? "unknown (outside)" : v?.by ? String(v.by) : "";
	if (w.kind === "thread") return name(w.id);
	if (w.kind === "job") return `cel ${w.cel} (job ${w.id})`;
	if (w.kind === "commit") return `commit ${String(w.hash).slice(0, 10)}`;
	if (w.kind === "max") return "The user (web)";
	return w.via ? `unknown (${w.via})` : "unknown";
};
// An HTTP request's writer: the user when the browser says the request came from log's own page (origin.mjs sameOrigin:
// Origin one of the view's own, Sec-Fetch-Site same-origin when sent; a page's script can set neither). A token
// holder (a script) or anything else is an unknown HTTP caller.
const httpWriter = (req) => (sameOrigin(req) ? { kind: "max", via: "web" } : { kind: "unknown", via: "http" });

// ---- the user's notes ----
// In a markdown artifact, everything above the first line that is exactly `## Agent notes` (trimmed) is the user's notes (their words
// on top, AI writing below). A `---` line is only a section break and means nothing here. droppedNotes(before, after, guard): what a new version took from the notes, or undefined when it
// took nothing that flags (no heading before, only additions, edits below the heading, or changes back to the user's own text).
//   - A line diff's hunk that deletes notes lines and inserts others pairs them in order (non-blank lines only): each
//     pair is a change, before → after. The deleted lines left over are removals. An inserted line that was below the
//     heading before moved up; it pairs with nothing.
//   - A removed line whose text still occurs anywhere in the new version, notes or below the heading, isn't removed
//     (extended, or moved), and a change whose old text still occurs isn't a change (extended in place).
//   - Every line above the heading is guarded, whatever wrote it, except guard.moved (notesGuard): AI lines a version not
//     written by the user moved up from below the heading, and that no user-written version has in its notes.
//   - guard.max: the trimmed lines the user had in their notes. A change to one of them doesn't flag (a change back to their
//     wording).
// Returns { lines: [{ at (1-based in before), text }] (removals), changes: [{ at, before, after, alone }], diff (short
// unified diff), block (the removed lines, blanks included, for a restore) }.
const AGENT_HEADING = "## Agent notes";
const isBoundary = (l) => l.trim() === AGENT_HEADING;
export const notesOf = (source) => {
	const lines = String(source ?? "").split("\n");
	const rule = lines.findIndex(isBoundary);
	return rule < 0 ? undefined : lines.slice(0, rule);
};
// A version the user wrote: the view's save, or (before writers were recorded) an HTTP save labelled by the view.
const isUser = (v) => v.writer?.kind === "max" || (!v.writer && v.by === "http" && v.message === "edited by the user");
const trimmed = (lines) => (lines ?? []).map((l) => l.trim()).filter(Boolean);
const belowOf = (source) => {
	const lines = String(source ?? "").split("\n");
	return lines.slice(lines.findIndex(isBoundary) + 1 || lines.length);
};
// What guards the notes, from the versions before n: max, the trimmed lines the user wrote in their notes; moved, the lines a
// version not written by the user moved up from below the heading (above it there, below it in the version before), less
// max's. Only those are unguarded: text any writer added above the heading stays guarded.
export const notesGuard = (versions, n = Infinity) => {
	const vs = versions.filter((v) => v.n < n);
	const max = new Set(vs.filter(isUser).flatMap((v) => trimmed(notesOf(v.source))));
	const moved = new Set();
	vs.forEach((v, k) => {
		const p = vs[k - 1];
		if (!p || isUser(v)) return;
		const [was, below] = [new Set(trimmed(notesOf(p.source))), new Set(trimmed(belowOf(p.source)))];
		for (const l of trimmed(notesOf(v.source))) if (!was.has(l) && below.has(l) && !max.has(l)) moved.add(l);
	});
	return { max, moved };
};
// Two lines that differ only in /media/ paths (a diagram redrawn to aaf-flow-2.svg, -3, ...).
const MEDIA = /\/media\/[^\s)"'\]>]+/g;
export const mediaSwap = (x, y) => x !== y && x.search(MEDIA) >= 0 && x.replace(MEDIA, "\0") === y.replace(MEDIA, "\0");

export const droppedNotes = (before, after, { max = new Set(), moved = new Set() } = {}) => {
	const a = notesOf(before);
	if (!a?.some((l) => l.trim())) return undefined;
	const b = notesOf(after) ?? String(after ?? "").split("\n"); // the heading itself gone: all of it is (old) notes ground
	const bText = String(after ?? ""); // the whole new version: a line moved below the heading is still there
	const his = (l) => max.has(l.trim());
	const guarded = (l) => !moved.has(l.trim());
	const wasBelow = new Set(trimmed(belowOf(before))); // an inserted line from here moved up: no change's new text
	// LCS over the non-blank lines (a blank line matched far away would split a hunk; notes are short, and capped so a
	// huge one can't stall a commit).
	const ai = a.flatMap((l, i) => (l.trim() ? [i] : [])).slice(0, 2000);
	const bi = b.flatMap((l, j) => (l.trim() ? [j] : [])).slice(0, 2000);
	const [A, B] = [ai.map((i) => a[i]), bi.map((j) => b[j])];
	const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
	for (let x = A.length - 1; x >= 0; x--) for (let y = B.length - 1; y >= 0; y--) L[x][y] = A[x] === B[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
	const edits = []; // hunks: { del: [[index in a, index in b where it would sit]], ins: [index in b] }
	for (let x = 0, y = 0, h; x < A.length || y < B.length; ) {
		if (x < A.length && y < B.length && A[x] === B[y]) {
			x++, y++, (h = undefined);
			continue;
		}
		if (!h) edits.push((h = { del: [], ins: [] }));
		if (y < B.length && (x >= A.length || L[x][y + 1] >= L[x + 1][y])) h.ins.push(bi[y++]);
		else h.del.push([ai[x++], bi[y] ?? b.length]);
	}
	const gone = [];
	const changes = [];
	for (const h of edits) {
		const ins = h.ins.filter((j) => !wasBelow.has(b[j].trim()));
		// alone: the hunk is one line for one line, so a restore can put it back in place.
		const alone = h.del.length === 1 && ins.length === 1;
		h.del.forEach(([i, j], k) => {
			if (k >= ins.length) return gone.push([i, j]);
			const after = b[ins[k]];
			if (mediaSwap(a[i], after)) return; // only a /media file path changed (a redrawn image): not a change of words
			if (guarded(a[i]) && !bText.includes(a[i].trim()) && !his(after)) changes.push({ at: i + 1, to: ins[k] + 1, before: a[i], after, alone });
		});
	}
	const kept = (l) => !l.trim() || !guarded(l) || bText.includes(l.trim()); // not a removal of the user's notes
	const lines = gone.filter(([i]) => !kept(a[i])).map(([i]) => ({ at: i + 1, text: a[i] }));
	if (!lines.length && !changes.length) return undefined;
	// Blank lines between two removed lines go with them (the diff matched them to blanks elsewhere), so a run of
	// removed paragraphs is one hunk and a restore keeps its paragraphs apart.
	const removed = new Set(gone.map(([i]) => i));
	for (let i = 0; i < a.length; i++) {
		if (removed.has(i) || a[i].trim()) continue;
		let p = i - 1;
		let q = i + 1;
		while (p >= 0 && !a[p].trim()) p--;
		while (q < a.length && !a[q].trim()) q++;
		if (removed.has(p) && removed.has(q) && a[p].trim() && a[q].trim()) gone.push([i, gone.find(([x]) => x > i)?.[1] ?? 0]);
	}
	gone.sort((x, y) => x[0] - y[0]);
	// Hunks of consecutive removed lines.
	const hunks = [];
	for (const [i, j] of gone) {
		const h = hunks.at(-1);
		if (h && h.i + h.n === i) h.n++;
		else hunks.push({ i, j, n: 1 });
	}
	const shown = hunks.filter((h) => a.slice(h.i, h.i + h.n).some((l) => !kept(l)));
	const parts = [
		...shown.map((h) => ({ at: h.i, text: [`@@ -${h.i + 1},${h.n} +${h.j},0 @@`, ...a.slice(h.i, h.i + h.n).map((l) => `-${l}`)] })),
		...changes.map((c) => ({ at: c.at - 1, text: [`@@ -${c.at},1 +${c.to},1 @@`, `-${c.before}`, `+${c.after}`] })),
	].sort((x, y) => x.at - y.at);
	const out = ["--- notes before", "+++ notes after", ...parts.flatMap((p) => p.text)];
	const diff = out.length > 42 ? [...out.slice(0, 40), `… ${out.length - 40} more lines`].join("\n") : out.join("\n");
	const block = shown.flatMap((h) => a.slice(h.i, h.i + h.n));
	while (block.length && !block.at(-1).trim()) block.pop();
	while (block.length && !block[0].trim()) block.shift();
	return { lines, changes: changes.map(({ to: _, ...c }) => c), diff, block };
};
// The newest source with the user's notes put back: a changed line that was changed alone (one line for one line) and is
// still in the newest notes goes back to its old text in place; removed lines, and other changed lines' old text (the
// new lines stay, as nothing is deleted on a guess), go on top, skipping lines already in the notes, with a blank
// line between them and what follows (keeps the heading on its own). When the newest has no
// `## Agent notes` left, one goes back under them, so the notes stay guarded.
export const restoreNotes = (newest, block, changes = []) => {
	const all = String(newest).split("\n");
	const rule = all.findIndex(isBoundary);
	const put = [...block];
	for (const c of changes) {
		const k = c.alone ? all.findIndex((l, x) => (rule < 0 || x < rule) && l === c.after) : -1;
		if (k >= 0) all[k] = c.before;
		else put.push(...(put.length ? [""] : []), c.before);
	}
	newest = all.join("\n");
	const notes = notesOf(newest);
	const have = (notes ?? []).join("\n");
	put.splice(0, put.length, ...put.filter((l) => !l.trim() || !have.includes(l.trim())));
	if (!put.some((l) => l.trim())) return newest;
	return `${put.join("\n")}\n\n${notes ? "" : `${AGENT_HEADING}\n\n`}${newest.replace(/^\n+/, "")}`;
};

// ---- File-backed artifacts ----
// An artifact can be a file: each version is written to it (temp file + rename, keeping its mode), and a change made
// on disk from outside becomes a version labelled "edited outside" (startArtifacts watches the files). One artifact
// per file. A file the server can't write (or whose folder it can't write, for the rename) opens read-only; binaries
// are refused. The server never commits to git.
const OUTSIDE = "edited outside";
const BINARY = /\.(pdf|png|jpe?g|gif|webp|heic|bmp|ico|tiff?|zip|gz|tgz|bz2|xz|7z|tar|dmg|mp[34]|m4a|wav|mov|mkv|avi|woff2?|ttf|otf|sqlite|db|epub|docx?|xlsx?|pptx?|key|pages|numbers|wasm|o|a|dylib|so|exe|bin|jar|class|pyc)$/i;
const FILE_TYPE = { md: "markdown", markdown: "markdown", html: "html", htm: "html", svg: "svg", tsx: "react", jsx: "react" };
const fileType = (path) => {
	const ext = extname(path).slice(1).toLowerCase();
	return FILE_TYPE[ext] ? { type: FILE_TYPE[ext] } : { type: "code", language: ext || "txt" };
};
const writable = (path) => {
	try {
		accessSync(path, constants.W_OK);
		accessSync(dirname(path), constants.W_OK);
		return true;
	} catch {
		return false;
	}
};
export const fileInfo = (raw) => {
	let p = String(raw ?? "").trim().replace(/^~(?=\/|$)/, homedir());
	if (!isAbsolute(p)) throw new Error(`${raw}: give an absolute path (or ~/...)`);
	try {
		p = realpathSync(p);
	} catch {
		throw new Error(`${raw}: no such file`);
	}
	const st = statSync(p);
	if (!st.isFile()) throw new Error(`${p} is not a file`);
	if (BINARY.test(p)) throw new Error(`${p} is a binary file (${extname(p)}); only text files open as artifacts`);
	if (st.size > 2_000_000) throw new Error(`${p} is too large to open as an artifact (${Math.round(st.size / 1e6)} MB)`);
	const buf = readFileSync(p);
	if (buf.includes(0)) throw new Error(`${p} looks binary; only text files open as artifacts`);
	return { path: p, source: buf.toString("utf8"), readOnly: !writable(p), ...fileType(p) };
};
const writeThrough = (path, source) => {
	const mode = statSync(path).mode & 0o7777;
	const tmp = join(dirname(path), `.${basename(path)}.artifact-${process.pid}-${Date.now()}`);
	try {
		writeFileSync(tmp, source, { mode });
		chmodSync(tmp, mode);
		renameSync(tmp, path);
	} catch (e) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw new Error(`couldn't write ${path}: ${e.message}`);
	}
};
// Set by startArtifacts: read a file's outside change in now (a conflict found it before the watcher did).
let ingestSoon = () => {};

// ---- Who wrote a file from outside ----
// Only evidence counts, cheapest sound kind first; with none the writer is unknown. Two kinds:
//   - a rexcel job: an agent job open around the write whose Claude Code transcript (found by the job's cel block, as
//     jobs.mjs's joinUsage finds it) has a file-writing tool call (Write, Edit, MultiEdit, NotebookEdit) on exactly
//     this path in the JOB_WINDOW before the file's mtime.
//     Exactly one such job, or it stays unknown.
//   - a git commit: the newest commit touching the path, committed at or after the write (git's time is in seconds),
//     within COMMIT_WINDOW, whose copy of the file is exactly this version's source. A commit usually comes after the
//     write, so an unknown version in a repo is looked at again (RECHECK) and its writer filled in once one lands. In
//     memory only: a restart in between leaves it unknown.
// The job is the better answer (who typed it, not who committed it), so it is tried first.
const JOB_WINDOW = 5 * 60_000;
const COMMIT_WINDOW = 15 * 60_000;
const RECHECK = [15_000, 60_000, 3 * 60_000, COMMIT_WINDOW];
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const TAIL = 8 << 20;
// The lines of a session file's last TAIL bytes that hold `needle` (a JSON-escaped file name).
const tailLines = (file, needle) => {
	let fd;
	try {
		const size = statSync(file).size;
		const from = Math.max(0, size - TAIL);
		const buf = Buffer.alloc(size - from);
		fd = openSync(file, "r");
		readSync(fd, buf, 0, buf.length, from);
		return buf.toString("utf8").split("\n").filter((l) => l.includes(needle) && l.includes('"tool_use"'));
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};
// Same file: the same path, or (a symlinked dir) the same real path.
const samePath = (p, path) => {
	if (p === path) return true;
	try {
		return realpathSync(p) === realpathSync(path);
	} catch {
		return false;
	}
};
const wroteIn = (file, path, from, to, cwd) =>
	tailLines(file, JSON.stringify(basename(path)).slice(1, -1)).some((line) => {
		let j;
		try {
			j = JSON.parse(line);
		} catch {
			return false;
		}
		const at = Date.parse(j.timestamp);
		if (j.type !== "assistant" || !(at >= from && at <= to)) return false;
		return (j.message?.content ?? []).some(
			(c) =>
				c.type === "tool_use" &&
				WRITE_TOOLS.has(c.name) && (c.input?.file_path ?? c.input?.notebook_path) === path,
		);
	});
export const jobWriter = (path, mtime, { home, projects = process.env.REXCEL_CLAUDE_PROJECTS || CLAUDE_PROJECTS }) => {
	const from = mtime - JOB_WINDOW;
	const to = mtime + 5_000;
	const jobs = openStore(home)
		.all()
		.filter((j) => j.kind === "agent" && j.block && j.start && j.start <= to && (j.end ?? j.closed ?? Infinity) >= from);
	if (!jobs.length) return undefined;
	const files = sessionsSince(projects, from);
	const hits = jobs.filter((j) =>
		files.some((f) => readSession(f.path)?.blocks.has(j.block) && [f.path, ...f.sub].some((p) => wroteIn(p, path, from, to, j.cwd))),
	);
	return hits.length === 1 ? { kind: "job", id: hits[0].id, cel: hits[0].addr } : undefined;
};
// Never in a folder a container writes (a contained job's worktree or git dir: safegit.mjs sealed), and hardened
// (HARD_FLAGS) elsewhere. A file in ~/Artifacts (a container may write
// it) is looked up through safegit.mjs stagedGit (the data repo's own .git over a Mac-only staging tree; nothing of
// the tree read, so a nested repo there is never found); a file in any other folder a container writes gets no git at
// all (a repo found there would be the container's); elsewhere git runs in the file's folder past repoGuard.
// mk(rel, lit): the args, given the file as a revision path (rel) and as a pathspec (lit).
const git = (path, mk) => {
	const cwd = dirname(path);
	if (sealed(cwd)) return undefined;
	const d = dataRootOf(path);
	if (d) {
		const r = stagedGit(d.root, mk(d.rel, `:(literal)${d.rel}`), { timeout: 5_000, maxBuffer: 4 << 20 });
		return r.status === 0 ? r.stdout : undefined;
	}
	if (inWritable(cwd) || repoGuard(cwd)) return undefined;
	try {
		return execFileSync("git", [...HARD_FLAGS, ...mk(`./${basename(path)}`, basename(path))], { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 4 << 20, stdio: ["ignore", "pipe", "ignore"], env: hardEnv() });
	} catch {
		return undefined;
	}
};
export const commitWriter = (path, mtime, source) => {
	const [hash, ct] = (git(path, (_rel, lit) => ["log", "-1", "--format=%H%x09%ct", "--", lit]) ?? "").trim().split("\t");
	const at = Number(ct) * 1000;
	if (!hash || !(at >= Math.floor(mtime / 1000) * 1000 && at <= mtime + COMMIT_WINDOW)) return undefined;
	return git(path, (rel) => ["show", `${hash}:${rel}`]) === source ? { kind: "commit", hash } : undefined;
};
const inRepo = (path) => git(path, () => ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
export const outsideWriter = (path, mtime, source, opts) => jobWriter(path, mtime, opts) ?? commitWriter(path, mtime, source);

const touch = (index, id, fields) => {
	const item = index.items.find((i) => i.id === id);
	if (item) Object.assign(item, fields, { updatedAt: Date.now() });
};

// Create and update, inside a commit: the tool's, or the HTTP API's (POST /api/artifacts, POST /api/artifacts/<id>).
// file: fileInfo()'s answer, for an artifact backed by a file; a file already open answers its artifact (existed).
const createIn = async (tx, { title, type, source, language, message, from, writer, call, model, file, room, as }) => {
	const index = await tx.doc(ArtifactIndex);
	const home = roomArg(index, room, as);
	if (file) {
		const open = index.items.find((i) => i.path === file.path);
		if (open) return { id: open.id, title: open.title, type: open.type, version: open.version, path: open.path, readOnly: !!open.readOnly, existed: true };
		({ source, type, language } = file);
		title = String(title ?? "").trim() || basename(file.path);
	}
	title = String(title ?? "").trim() || "Untitled";
	type = TYPES.includes(type) ? type : "html";
	if (typeof source !== "string" || (!source && !file)) throw new Error("create needs source (or path)");
	const thread = await tx.createConversation({ ownership: { kind: "ownerless" } });
	await configure(tx, thread.id, { ...(model && { model: { provider: model.provider, modelId: model.modelId } }), instructions: instructions(thread.id, title, file?.path), ...noTodo(thread.id) });
	const doc = await tx.doc(Artifact, thread.id);
	doc.title = title;
	doc.type = type;
	if (language) doc.language = String(language);
	if (file) Object.assign(doc, { path: file.path, readOnly: file.readOnly });
	version(doc, source, message || (file ? `opened ${file.path}` : ""), from, writer);
	const now = Date.now();
	const fileFields = file ? { path: file.path, readOnly: file.readOnly } : {};
	index.items.push({ id: thread.id, title, type, version: 1, ...fileFields, ...(call && { call }), from, at: now, updatedAt: now, home });
	await syncRooms(tx, index);
	return { id: thread.id, title, type, version: 1, ...fileFields, home };
};
// base: the version the change was made from; a file-backed artifact refuses a change made from an older one.
// asked: the user's own message asked the artifact's own thread for this change (the tool sets it); no notes flag then, since
// they asked for the edit and watches the artifact beside its thread.
const updateIn = async (tx, id, { source, edits, message, by, writer, base, title, path, as, asked }) => {
	const ix = await tx.doc(ArtifactIndex);
	if (thingOf(ix, id)) mustChange(ix, id, as, "change");
	if (isRoom(ix, id)) {
		// A room: only its title changes here (its members change by move).
		const name = String(title ?? "").trim();
		if (!name) throw new Error(`${nameOf(ix, id)} is a room: update {id, title} renames it; its members change with move`);
		const r = roomOf(ix, id);
		if (id === ix.root || name === r.title) return { id, title: r.title, room: true, same: true };
		Object.assign(r, { title: name, updatedAt: Date.now() });
		await syncRooms(tx, ix);
		return { id, title: name, room: true };
	}
	const doc = await tx.doc(Artifact, id);
	if (!doc.version) throw new Error(`no artifact ${id}`);
	// A move: a file-backed artifact's file goes to a new path (renamed on disk; folders made). No new version.
	// On an artifact with no file yet, the same call makes it file-backed in place (same id, thread, room, versions):
	// the newest version's source is written to a new file there, and from then on it's like any file-backed artifact.
	let moved = false;
	if (path !== undefined && String(path).trim()) {
		let to = String(path).trim().replace(/^~(?=\/|$)/, homedir());
		if (!isAbsolute(to)) throw new Error(`${path}: give an absolute path (or ~/...)`);
		to = normalize(to);
		const exists = async (p) => existsSync(p);
		const text = async (p) => readFileSync(p, "utf8");
		const canWrite = async (p) => writable(p);
		if (!doc.path) {
			if (BINARY.test(to)) throw new Error(`${to} is a binary file name; an artifact's file is text`);
			const open = ix.items.find((i) => i.path === to);
			if (open) throw new Error(`${to} is already artifact ${open.id}`);
			// A retried commit finds the file already written with the newest source: that's the attach.
			const there = await exists(to);
			if (there && (await text(to)) !== doc.source) throw new Error(`${to} already exists; nothing was written`);
			if (!there) {
				mkdirSync(dirname(to), { recursive: true });
				writeFileSync(to, doc.source);
			}
			doc.path = to;
			doc.readOnly = !(await canWrite(to));
			touch(ix, id, { path: to, readOnly: doc.readOnly });
			await configure(tx, id, { instructions: instructions(id, String(title ?? "").trim() || doc.title, to) });
			moved = true;
		} else if (to !== doc.path) {
			// The same file under another name (a symlinked dir): only re-path; renaming, writing or deleting would lose it.
			const alias = existsSync(doc.path) && existsSync(to) && realpathSync(doc.path) === realpathSync(to);
			// A retried commit finds the file already at `to` (the rename ran, the commit didn't land): that's the move.
			const done = !(await exists(doc.path)) && (await exists(to)) && (await text(to)) === doc.source;
			if (!done && !alias) {
				if (await exists(to)) throw new Error(`${to} already exists; nothing was moved`);
				mkdirSync(dirname(to), { recursive: true });
				if (existsSync(doc.path)) renameSync(doc.path, to);
				else writeFileSync(to, doc.source);
			}
			doc.path = to;
			doc.readOnly = !(await canWrite(to));
			touch(await tx.doc(ArtifactIndex), id, { path: to, readOnly: doc.readOnly });
			await configure(tx, id, { instructions: instructions(id, String(title ?? "").trim() || doc.title, to) });
			moved = true;
		}
	}
	// A rename: the title in the doc, the index, and the thread's instructions. No new version.
	const name = String(title ?? "").trim();
	if (name && name !== doc.title) {
		doc.title = name;
		touch(ix, id, { title: name });
		await configure(tx, id, { instructions: instructions(id, name, doc.path) });
		await syncRooms(tx, ix);
	}
	if (typeof source !== "string" && !Array.isArray(edits)) {
		if (name || moved) return { id, title: doc.title, type: doc.type, version: doc.version, same: true, ...(name && { renamed: true }), ...(moved && { path: doc.path }) };
		throw new Error("update needs source, edits, title or path");
	}
	let disk;
	if (doc.path) {
		if (doc.readOnly || !writable(doc.path)) throw new Error(`read-only: ${doc.path} can't be written by log's server, so artifact ${id} can't change`);
		try {
			disk = readFileSync(doc.path, "utf8");
		} catch (e) {
			throw new Error(`couldn't read ${doc.path}: ${e.message}`);
		}
		const conflict = (why) => new Error(`conflict: ${why}; nothing was written. Read the artifact (artifact read) and make the change again on the newest version.`);
		if (disk !== doc.source) {
			ingestSoon(doc.path);
			throw conflict(`${doc.path} changed on disk since v${doc.version} (it becomes a new version, "${OUTSIDE}")`);
		}
		if (base !== undefined && Number(base) !== doc.version) throw conflict(`this change was made from v${base}, but the newest is v${doc.version}`);
		// A whole new source over an outside edit it may not have seen.
		if (typeof source === "string" && base === undefined && doc.versions.at(-1)?.message === OUTSIDE)
			throw conflict(`v${doc.version} was ${OUTSIDE}; pass base: ${doc.version} once you have read it`);
	}
	const next = typeof source === "string" ? source : applyEdits(doc.source, edits);
	if (next === doc.source) return { id, title: doc.title, type: doc.type, version: doc.version, same: true };
	// Written before the commit lands: a failed write fails the commit, and a commit that failed after it shows up as
	// an outside edit, so the file and the versions never disagree for long.
	if (doc.path) writeThrough(doc.path, next);
	// The user's notes: checked for every writer but the user's own web edits; flagged by the caller once the commit lands.
	const ownAsk = asked && writer?.kind === "thread" && idOf(writer.id) === idOf(id);
	const dropped = doc.type === "markdown" && writer?.kind !== "max" && !ownAsk ? droppedNotes(doc.source, next, notesGuard(doc.versions)) : undefined;
	const n = version(doc, next, message, by, writer);
	touch(await tx.doc(ArtifactIndex), id, { version: n });
	return { id, title: doc.title, type: doc.type, version: n, ...(dropped && { dropped, writer }) };
};

const ACTIONS = ["create", "update", "read", "delete", "tell", "room", "move", "list", "flag", "wear", "panel"];
export const artifactTool = defineTool({
	name: "artifact",
	description:
		"Artifacts: a page, diagram, document or snippet the user sees in its own panel, each with its own thread for iterating " +
		"on it. create {title, type, source} makes one (version 1) and opens its thread; the chat shows a card, so don't " +
		"repeat the source in your answer. update {id, source | edits[]} makes a new version (edits: exact-text " +
		"replacements, like the edit tool); update {id, title} renames it; update {id, path} moves a file-backed artifact's file, or makes one with no file file-backed there (same id, thread and versions); delete {id} takes it off the list (the user asks first); tell {id, text} drops a message from you into its thread, shown as third person (not the user's). read {id, version?} returns the source. Types: react (TSX module whose " +
		"default export is a component; may import react, lucide-react, @xyflow/react, elkjs; Tailwind classes work), " +
		"html (a whole page; Tailwind classes work), markdown, svg, code. No network: everything an artifact uses comes " +
		"from that list or is inline. A file can be an artifact: create {path} opens it (type from its extension; the same " +
		"path opens the same artifact), each version is written to the file, edits made outside become versions, and an " +
		"update made from an older version than the file's is refused as a conflict (pass base: the version you read). " +
		"Files the server can't write open read-only; binaries (PDFs, images) are refused. " +
		"Rooms: a room is a thread that holds artifacts and other rooms; the main chat is the outermost room. Every thing " +
		"has one home room. room {title, room?} makes a room; create {..., room?} makes an artifact in one (default: your " +
		"own room); move {id, room} changes a thing's home; list {room?} shows a room's members. A thing's home room may " +
		"update, move, retitle and delete it; anyone may read it and tell its thread. update {id, title} renames a room; " +
		"delete {id} on a room moves its members up to its home. flag {text}: something needs the user's decision; it goes to " +
		"your home room's thread, which settles it or flags it on up, to the main chat, which makes it a gated todo; flag {text, main: true} " +
		"goes straight to the main chat when it is plainly the user's call by kind (a package, spending, a deletion, anything public, a design change); flag {text, todo} " +
		"about a todo another thread owns goes to its owner instead. A tell or flag that names a todo ends with that todo's state now. " +
		"Clothes: how your thread looks to the user is yours to dress, one call: wear {clothes: {garments, theme?, css?}} " +
		"replaces the whole outfit, wear {put: garment} adds or replaces one (by id), wear {take: id} removes one, wear {} " +
		"reads it. A garment is {id?, where, title?, height?, folded?, bare?} holding one of artifact (an id, live at its " +
		"newest version), cel (an address, its terminal live), view (meaning: your thread's Meaning chart), " +
		"or inline html, svg or markdown. where: top (above the chat), bottom (above the composer), side (a column " +
		"beside the chat), behind (a layer under the messages, e.g. a quiet animation), instead (in place of the chat; the user " +
		"can flip back), full (over the whole view until the user closes it). theme {accent, background, foreground, font: " +
		"sans|serif|mono, radius} takes CSS values; css is nested in your view's root (bare declarations style the root, rules like h1 {…} its insides; :scope does nothing). thread: dress another thread's " +
		"view, only when the user asks. panel {id | cel | view} is shorthand for put at top, off: true takes it; create {..., " +
		"panel: true} makes an artifact and puts it on. Be visual: wear what the user should see while you work. " +
		"Dress beautifully and as yourself: one idea drawn from what your thread is and does, so no two threads look " +
		"alike; restraint over decoration (no stock gradients or starfields, one accent, readable contrast, the chat " +
		"stays the hero); look before you keep it, in dark (the user's) and light (node ~/Workers/tests/clothes-shot.mjs <your " +
		"artifact id>, then read ~/Workers/shots/clothes-<id>-phone-dark.png and -light.png) and beat Plain or stay plain. A " +
		"background or foreground repaints every surface from that pair, so pick the two with strong contrast.",
	parameters: {
		type: "object",
		required: ["action"],
		properties: {
			action: { anyOf: ACTIONS.map((s) => ({ type: "string", const: s })) },
			id: { type: "string", description: "the artifact's or room's id" },
			room: { type: "string", description: "create/room: the home of the new thing; move: the new home; list: which room (default: your own)" },
			title: { type: "string", description: "create: a short name; update: a new name" },
			path: { type: "string", description: "create: open this file as the artifact (absolute or ~/...); update: move the artifact's file there, or give a file-less artifact its file there (written with the newest version)" },
			base: { type: "number", description: "update: the version this change was made from (file-backed artifacts check it)" },
			type: { anyOf: TYPES.map((s) => ({ type: "string", const: s })), description: "create: react | html | markdown | svg | code" },
			language: { type: "string", description: "create, type code: its language (ts, py, ...)" },
			source: { type: "string", description: "create: the source; update: the whole new source" },
			edits: {
				type: "array",
				description: "update: exact-text replacements, applied in order; each oldText must be unique",
				items: { type: "object", required: ["oldText", "newText"], properties: { oldText: { type: "string" }, newText: { type: "string" } } },
			},
			version: { type: "number", description: "read: which version (default the newest)" },
			text: { type: "string", description: "tell: the message for the thread; flag: what the user must decide, and why" },
			main: { type: "boolean", description: "flag: true to skip the rooms and go straight to the main chat, for a call that is plainly the user's by kind (package, spending, deletion, public, design)" },
			panel: { type: "boolean", description: "create: also wear it at the top of your thread's view" },
			clothes: { type: "object", description: "wear: the whole outfit {garments: [garment], theme?, css?}" },
			put: { type: "object", description: "wear: one garment to add or replace (by id)" },
			take: { type: "string", description: "wear: the id of a garment to remove" },
			thread: { type: "number", description: "wear: another thread's id, to dress its view (only when the user asks)" },
			cel: { type: "string", description: "panel: a cel's address to show live (e.g. 1.0)" },
			view: { type: "string", description: "panel: one of Log's views: meaning (your thread's)" },
			height: { type: "number", description: "panel: its height in px (default fits)" },
			off: { type: "boolean", description: "panel: true unpins it" },
			todo: { type: "string", description: "flag: the id of the todo it is about; a flag about a todo another thread owns goes to that owner alone, not up the rooms (\"todo <id>\" in the text names one too)" },
		},
	},
	execute: async (args, api, context) => {
		const as = api.conversationId;
		const index = async () => (await api.snapshot(ArtifactIndex, context)) ?? { items: [], rooms: [] };
		if (args.action === "create") {
			const { model } = await api.agent(context);
			const file = args.path ? await fileInfo(args.path) : undefined;
			const a = await api.commit(async (tx) => createIn(tx, { ...args, file, message: await askingMessage(tx, as), from: as, writer: { kind: "thread", id: as }, as, call: api.callId, model }), context);
			await api.details({ artifact: a }, context);
			if (args.panel === true && !a.existed) told(as, await api.commit((tx) => dress(tx, as, { put: { where: "top", artifact: a.id, ...(args.height && { height: args.height }) } }), context));
			const where = a.path ? ` (the file ${a.path}${a.readOnly ? ", read-only" : ""})` : "";
			return {
				output: [{ type: "text", text: a.existed ? `${a.path} is already artifact ${a.id} "${a.title}", v${a.version}.` : `Created artifact ${a.id} "${a.title}" (${a.type}), v1${where}. The user sees it as a card and iterates on it in its own thread.` }],
			};
		}
		if (args.action === "room") {
			const { model } = await api.agent(context);
			const r = await api.commit(async (tx) => roomCreateIn(tx, { ...args, as, model, call: api.callId }), context);
			await api.details({ artifact: { id: r.id, title: r.title, room: true } }, context);
			return { output: [{ type: "text", text: `Created room ${r.id} "${r.title}" in ${nameOf(await index(), r.home)}. It has its own thread; put things in it with create {room: ${r.id}} or move.` }] };
		}
		if (args.action === "wear" || args.action === "panel") {
			const who = args.thread != null ? Number(args.thread) : as;
			if (!Number.isInteger(who) || who <= 0) throw new Error("thread: a thread id");
			let change = {};
			if (args.action === "panel") {
				const what = args.cel ? { cel: args.cel } : args.view ? { view: args.view } : { artifact: args.id };
				const id = args.cel ? `cel:${String(args.cel).replace(/^cel\(|\)$/g, "")}` : args.view ? `view:${args.view}` : `artifact:${Number(String(args.id ?? "").replace(/^a/, ""))}`;
				change = args.off === true ? { take: id } : { put: { where: "top", ...what, ...(args.title && { title: args.title }), ...(args.height && { height: args.height }) } };
			} else change = args.clothes ? { clothes: args.clothes } : args.put ? { put: args.put } : args.take ? { take: args.take } : {};
			const c = await api.commit((tx) => dress(tx, who, change), context);
			if (args.action === "panel" || args.clothes || args.put || args.take) told(who, c);
			return { output: [{ type: "text", text: `${who === as ? "Your" : `Thread ${who}'s`} view wears: ${describe(c)}.` }] };
		}
		if (args.action === "list") {
			const ix = await index();
			return { output: [{ type: "text", text: listText(ix, roomArg(ix, args.room, as)) }] };
		}
		if (args.action === "flag") {
			// Up one room: to the caller's home room's thread, which settles it or flags it on up; the main chat (the
			// outermost room) makes it a gated todo.
			const said = String(args.text ?? "").trim();
			if (!said) throw new Error("flag needs text");
			const ix = await index();
			const to = await flagUp(ix, as, said, (id) => api.conversation(id, context), context, { todos: () => api.snapshot(Todos, ix.root, context).then((d) => d?.items), todo: args.todo, main: args.main === true });
			return { output: [{ type: "text", text: `Flagged to ${to}.` }] };
		}
		const id = idOf(args.id);
		if (args.action === "move") {
			const said = await api.commit(async (tx) => roomActIn(tx, args.action, { id, room: args.room, as }), context);
			return { output: [{ type: "text", text: said }] };
		}
		if (args.action === "read") {
			const ix = await index();
			if (isRoom(ix, id)) return { output: [{ type: "text", text: listText(ix, id) }] };
			const doc = await api.snapshot(Artifact, id, context);
			if (!doc?.version) throw new Error(`no artifact ${id}`);
			const v = args.version ? doc.versions.find((x) => x.n === Number(args.version)) : undefined;
			if (args.version && !v) throw new Error(`artifact ${id} has versions 1-${doc.version}`);
			const source = v ? v.source : doc.source;
			const file = doc.path ? ` · file ${doc.path}${doc.readOnly ? " (read-only)" : ""}` : "";
			const share = shareLine(id, logHome());
			return { output: [{ type: "text", text: `${doc.title} (${doc.type}) v${v ? v.n : doc.version} of ${doc.version}${file}${share ? ` · ${share}` : ""}\n\n${source}` }] };
		}
		if (args.action === "update") {
			const a = await api.commit(async (tx) => updateIn(tx, id, { ...args, message: await askingMessage(tx, as), by: as, writer: { kind: "thread", id: as }, as, asked: await maxAsked(tx, as) }), context);
			flagNotes(id, a);
			if (a.room) return { output: [{ type: "text", text: a.same ? `No change; room ${id} stays "${a.title}".` : `Room ${id} is now "${a.title}".` }] };
			await api.details({ artifact: { id, title: a.title, type: a.type, version: a.version } }, context);
			return { output: [{ type: "text", text: a.path ? `${id} moved to ${a.path}; still v${a.version}.` : a.renamed ? `${id} is now "${a.title}"; still v${a.version}.` : a.same ? `No change; ${id} stays v${a.version}.` : `${id} is now v${a.version}.` }] };
		}
		if (args.action === "tell") {
			// A third-person message into an artifact's thread: from log, shown between the user and the thread.
			const said = String(args.text ?? "").trim();
			if (!said) throw new Error("tell needs text");
			const conv = await api.conversation(id, context);
			if (!conv) throw new Error(`no artifact thread ${id}`);
			const ix = await index();
			// A todo it names: its state as of now, read here at delivery, not as the sender saw it.
			const items = (await api.snapshot(Todos, ix.root, context))?.items ?? [];
			await conv.submit({ ...thirdInput(withTodoLines(ix, said, said, items), as === ix.root || !thingOf(ix, as) ? "log (main chat)" : nameOf(ix, as)), whenBusy: "followUp" }, context);
			return { output: [{ type: "text", text: `Told ${id}'s thread, in the third person.` }] };
		}
		if (args.action === "delete") {
			// Off the list; its doc, versions and thread stay in the durable history.
			const gone = await api.commit(async (tx) => deleteIn(tx, id, as), context);
			if (!gone) throw new Error(`no artifact or room ${id} on the list`);
			return { output: [{ type: "text", text: `Deleted ${gone.room ? "room " : ""}${id} "${gone.title}" from the list${gone.room ? "; what was homed in it moved up to its home" : ""} (its history stays in the log).` }] };
		}
		throw new Error(`action is ${ACTIONS.join(", ")}`);
	},
});

export const artifactExtension = defineExtension({ name: "artifacts", tools: [artifactTool] });

// The chat's line for an artifact call (log.mjs's toMessage): what it did, and which artifact, for the card.
export const artifactStep = (c) => {
	const a = c.arguments ?? {};
	const summary =
		a.action === "create" && a.path
			? `open ${a.path}`
			: a.action === "create"
				? `create ${a.type ?? ""} "${a.title ?? ""}"${a.room ? ` in room ${a.room}` : ""}`
				: a.action === "room"
					? `room "${a.title ?? ""}"${a.room ? ` in room ${a.room}` : ""}`
					: a.action === "flag"
						? "flag for the user"
						: `${a.action ?? ""} ${a.id ?? a.room ?? ""}${a.version ? ` v${a.version}` : ""}${a.room && a.id ? ` → room ${a.room}` : ""}`;
	const text = a.action === "tell" && String(a.text ?? "").trim();
	return { id: c.id, name: c.name, summary, artifact: { action: a.action, ...(a.id && { id: a.id }), ...(text && { text: text.length > 280 ? `${text.slice(0, 279)}…` : text }), call: c.id } };
};

// ---- Rendering: our own bundle, esbuild, Tailwind ----

const web = (dir) => join(dir, "web", "node_modules");
// Bare imports an artifact may use, mapped to files of the bundle.
const RUNTIME = {
	react: "react.js",
	"react/jsx-runtime": "react-jsx-runtime.js",
	"react/jsx-dev-runtime": "react-jsx-runtime.js",
	"react-dom": "react-dom.js",
	"react-dom/client": "react-dom-client.js",
	"lucide-react": "lucide-react.js",
	"@xyflow/react": "xyflow.js",
	reactflow: "xyflow.js",
	elkjs: "elkjs.js",
	"elkjs/lib/elk.bundled.js": "elkjs.js",
	"elkjs/lib/elk-api": "elkjs.js",
};
// The frame is srcdoc in an opaque origin, so the bundle's URLs are absolute; the view fills in its origin.
const ORIGIN = "__ARTIFACT_ORIGIN__";
const importMap = () =>
	`<script type="importmap">${JSON.stringify({ imports: Object.fromEntries(Object.entries(RUNTIME).map(([k, f]) => [k, `${ORIGIN}/artifact-runtime/${f}`])) })}</script>`;
const script = (s) => JSON.stringify(s).replace(/</g, "\\u003c");
// No network: scripts, styles, images and fonts come from the page itself or our bundle; fetch and the like go nowhere.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: ${ORIGIN}; style-src 'unsafe-inline' ${ORIGIN}; img-src data: blob: ${ORIGIN}; font-src data: ${ORIGIN}; media-src data: blob:; worker-src blob:; connect-src 'none'">`;
const BASE = `${CSP}<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark}html,body{min-height:100%}body{margin:0;font-family:system-ui,-apple-system,sans-serif}</style>`;
// Errors show in the frame and go to the view (artifact:error), so a broken version says why.
const ERRORS = `<script>(()=>{const show=(m)=>{parent.postMessage({type:"artifact:error",message:String(m)},"*");const p=document.createElement("pre");p.style.cssText="margin:0;padding:12px;color:#c00;white-space:pre-wrap;font:12px ui-monospace,monospace";p.textContent=String(m);document.body.prepend(p)};addEventListener("error",(e)=>show(e.error?.stack||e.message));addEventListener("unhandledrejection",(e)=>show(e.reason?.stack||e.reason))})()</script>`;

const errorPage = (message) => `<!doctype html><html><head>${BASE}</head><body><pre style="margin:0;padding:12px;color:#c00;white-space:pre-wrap;font:12px ui-monospace,monospace">${message.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</pre><script>parent.postMessage({type:"artifact:error",message:${script(message)}},"*")</script></body></html>`;

export const makeRenderer = (dir) => {
	const require = createRequire(join(web(dir), "x.js"));
	let esbuild, tailwind, scanner;
	const tools = async () => {
		esbuild ??= await import(join(web(dir), "esbuild", "lib", "main.js"));
		if (!tailwind) {
			const { compile } = await import(join(web(dir), "tailwindcss", "dist", "lib.mjs"));
			const twDir = join(web(dir), "tailwindcss");
			tailwind = await compile('@import "tailwindcss";', {
				base: twDir,
				loadStylesheet: async () => ({ path: join(twDir, "index.css"), base: twDir, content: await readFile(join(twDir, "index.css"), "utf8") }),
			});
		}
		scanner ??= (() => {
			try {
				const { Scanner } = require("@tailwindcss/oxide");
				return (content, extension) => new Scanner({}).scanFiles([{ content, extension }]);
			} catch {
				return (content) => content.split(/[\s"'`{}<>=;]+/).filter(Boolean);
			}
		})();
		return { esbuild, tailwind, scanner };
	};
	// The Tailwind CSS for exactly the classes a source uses: web/'s Tailwind v4, compiled per version and cached, so
	// any class works (arbitrary values too) and the frame carries a few KB rather than a whole prebuilt sheet.
	const css = async (source, extension) => {
		const { tailwind, scanner } = await tools();
		return tailwind.build(scanner(source, extension));
	};
	const frame = async (type, source) => {
		if (type === "react") {
			const { esbuild } = await tools();
			let code;
			try {
				code = (await esbuild.transform(source, { loader: "tsx", jsx: "automatic", format: "esm", target: "es2022", sourcefile: "artifact.tsx" })).code;
			} catch (e) {
				return errorPage(e.message);
			}
			const flow = /["']@xyflow\/react["']|["']reactflow["']/.test(source) ? `<link rel="stylesheet" href="${ORIGIN}/artifact-runtime/xyflow.css">` : "";
			return `<!doctype html><html><head>${BASE}${importMap()}${flow}<style>${await css(source, "tsx")}</style>${ERRORS}</head><body><div id="root"></div><script type="module">
const url = URL.createObjectURL(new Blob([${script(code)}], { type: "text/javascript" }));
const [{ createElement }, { createRoot }, m] = await Promise.all([import("react"), import("react-dom/client"), import(url)]);
if (typeof m.default !== "function") throw new Error("The artifact has no default export (a React component).");
createRoot(document.getElementById("root")).render(createElement(m.default));
</script></body></html>`;
		}
		if (type === "html") {
			const head = `${BASE}${importMap()}<style>${await css(source, "html")}</style>${ERRORS}`;
			return /<head[^>]*>/i.test(source) ? source.replace(/<head[^>]*>/i, (h) => h + head) : `<!doctype html><html><head>${head}</head><body>${source}</body></html>`;
		}
		if (type === "svg")
			return `<!doctype html><html><head>${BASE}<style>body{display:grid;place-items:center;min-height:100vh}svg{max-width:100%;height:auto}</style></head><body>${source}</body></html>`;
		return undefined; // markdown and code render in the view itself
	};
	return { frame };
};

// ---- The server side ----

export const startArtifacts = async ({ harness, root, ctx, dir, home, toMessage, queueOf, input, onStop }) => {
	const renderer = makeRenderer(dir);
	flagEnv.ctx = ctx;
	flagEnv.home = home;
	flagEnv.conversation = (id) => harness.conversation(id, ctx);
	flagEnv.note = (text) => root.submit({ ...thirdInput(text, "log"), whenBusy: "followUp" }, ctx);
	flagEnv.index = () => harness.snapshot(ArtifactIndex, ctx);
	await root.commit(async (tx) => migrateRooms(tx, root.id), ctx);
	const first = await harness.snapshot(ArtifactIndex, ctx);
	let index = first?.items ?? [];
	let rooms = first?.rooms ?? [];
	const known = (id) => index.some((i) => i.id === id) || rooms.some((r) => r.id === id);

	// Files behind artifacts: each folder watched once (an editor's save often replaces the file, which a watch on the
	// file itself would lose), a change read in 300 ms after it settles, and a content that differs from the newest
	// version becomes a version "edited outside". Our own writes read back the same, and change nothing.
	const ingest = async (path) => {
		const item = index.find((i) => i.path === path);
		if (!item) return;
		let source, mtime;
		try {
			source = readFileSync(path, "utf8");
			mtime = statSync(path).mtimeMs;
		} catch {
			return; // gone or unreadable for now: the artifact keeps its versions
		}
		const known = await harness.snapshot(Artifact, item.id, ctx);
		if (!known?.version || known.source === source) return;
		const writer = outsideWriter(path, mtime, source, { home }) ?? { kind: "unknown" };
		const made = await root.commit(async (tx) => {
			const doc = await tx.doc(Artifact, item.id);
			if (!doc.version || doc.source === source) return undefined;
			const dropped = doc.type === "markdown" ? droppedNotes(doc.source, source, notesGuard(doc.versions)) : undefined;
			const n = version(doc, source, OUTSIDE, "outside", writer);
			touch(await tx.doc(ArtifactIndex), item.id, { version: n });
			return { version: n, writer, ...(dropped && { dropped }) };
		}, ctx);
		if (!made) return;
		flagNotes(item.id, made);
		if (writer.kind === "unknown" && inRepo(path)) recheck(item.id, made.version, path, mtime, source);
	};
	// An unknown outside version, looked at again for a commit (or a job's transcript) that has since appeared; the
	// writer is filled in only while it is still unknown.
	const recheck = (id, n, path, mtime, source, i = 0) => {
		if (i >= RECHECK.length) return;
		setTimeout(async () => {
			const w = outsideWriter(path, mtime, source, { home });
			if (!w) return recheck(id, n, path, mtime, source, i + 1);
			await fillWriter(id, n, w);
		}, RECHECK[i] - (i ? RECHECK[i - 1] : 0)).unref?.();
	};
	// A version's writer filled in from evidence found later, only over a weaker one: unknown, or a commit when the new
	// writer is a job (outsideWriter's order: who typed it beats who committed it). at: the version's time, when given,
	// must match too.
	const weaker = (v, w) => !v.writer || v.writer.kind === "unknown" || (v.writer.kind === "commit" && w.kind === "job");
	const fillWriter = (id, n, w, at) =>
		root.commit(async (tx) => {
			const v = (await tx.doc(Artifact, id)).versions.find((x) => x.n === n && (at === undefined || x.at === at));
			if (v && weaker(v, w)) v.writer = w;
		}, ctx);
	const timers = new Map();
	ingestSoon = (path) => {
		clearTimeout(timers.get(path));
		timers.set(path, setTimeout(() => ingest(path).catch((e) => console.log(`artifacts: reading ${path} failed`, e.message)), 300));
	};
	// Every version of an artifact whose file is in ~/Artifacts is a git commit there, once its commit lands: log's
	// writes, outside edits (each becomes a version) and moves (old and new path in one commit, so git sees the
	// rename). Only those paths are committed; anything else changed in ~/Artifacts is left as it was. Files elsewhere
	// (a repo in ~/Code) are their repo's business.
	// Why: nothing committed, and ~/Artifacts git fell 12 paths behind (Log room's audit).
	const gitRoot = process.env.ARTIFACTS_GIT || placePath("artifacts");
	let gitQueue = Promise.resolve();
	// Through stagedGitAsync (~/Artifacts' own .git over a Mac-only staging tree of copies). opts: what to copy.
	const gitRun = async (args, opts = {}) => {
		const r = await stagedGitAsync(gitRoot, args, { timeout: 15_000, ...opts });
		if (r.status !== 0) throw new Error(r.why ?? r.stderr);
		return r.stdout;
	};
	// A file under an open data-repo job's --cwd (or one done and not yet committed, or being reverted)
	// is that job's to commit: its version is made here as for any outside edit, its git commit is the job's one commit
	// (jobs.mjs landData, Job: and Todo: trailers), so the job's edits revert as one.
	const held = () => {
		try {
			return heldDataDirs(logHome());
		} catch {
			return [];
		}
	};
	const versionCommits = (before, items) => {
		if (!gitRoot) return;
		let jobDirs; // read once, and only when some version needs a commit
		const realDir = (x) => {
			try {
				return join(realpathSync(dirname(x)), basename(x));
			} catch {
				return x;
			}
		};
		const byJob = (x) => {
			jobDirs ??= held();
			return jobDirs.length > 0 && [x, realDir(x)].some((y) => jobDirs.some((d) => y.startsWith(`${d}/`)));
		};
		for (const i of items) {
			const was = before.get(i.id);
			if (!i.path || !was || (was.version === i.version && was.path === i.path)) continue;
			const paths = [...new Set([was.path, i.path])].filter((x) => x && x.startsWith(`${gitRoot}/`) && !byJob(x)).map((x) => x.slice(gitRoot.length + 1));
			if (!paths.length) continue;
			const message = `${i.title} v${i.version}${was.path && was.path !== i.path ? ` (moved from ${was.path.replace(`${gitRoot}/`, "")})` : ""}\n\nArtifact ${i.id}.`;
			gitQueue = gitQueue
				.then(async () => {
					for (const x of paths)
						await gitRun(["add", "-A", "--", `:(literal)${x}`], { copy: "named", paths: [x], verify: "index" }).catch((e) => {
							if (/refused/.test(e.message)) console.log(`artifacts: ${x} not staged`, e.message); // else an untracked old path, gone
						});
					const staged = (await gitRun(["diff", "--cached", "--no-ext-diff", "--ignore-submodules=all", "--no-renames", "--name-only", "-z", "--", ...paths.map((x) => `:(literal)${x}`)])).split("\0").filter(Boolean);
					if (staged.length) await gitRun(["commit", "-q", "-m", message, "--", ...staged.map((x) => `:(literal)${x}`)], { copy: "named", paths: staged });
				})
				.catch((e) => console.log(`artifacts: git commit of ${paths.join(", ")} failed`, e.message));
		}
	};
	const folders = new Map();
	const follow = () => {
		for (const { path } of index) {
			if (!path || folders.has(dirname(path))) continue;
			const folder = dirname(path);
			try {
				folders.set(
					folder,
					watch(folder, (_e, name) => {
						for (const i of index) if (i.path && dirname(i.path) === folder && (!name || String(name) === basename(i.path))) ingestSoon(i.path);
					}),
				);
			} catch (e) {
				console.log(`artifacts: can't watch ${folder}`, e.message);
			}
		}
	};
	follow();
	for (const { path } of index) if (path) ingestSoon(path); // edits made while log was down


	// Artifact events ride each view's own stream (log's /api/events, attach() below), one stream per tab: browsers
	// allow 6 connections per host, so a second stream per tab starved the third tab. Every event is "artifact:...":
	// the list always (with what this stream has open), and the open artifact's thread and versions.
	const clients = new Set(); // { res, view, open }
	const write = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
	const listEvent = (open) => ({ type: "artifact:list", artifacts: index, rooms, open: open ?? null });
	const indexWatch = await harness.watchDoc(ArtifactIndex, ctx);
	let seen;
	indexWatch.start(async (call) => {
		if (call.kind !== "value") return;
		const items = call.value?.items ?? [];
		if (seen) versionCommits(seen, items);
		seen = new Map(items.map((i) => [i.id, { version: i.version, path: i.path }]));
		index = items;
		rooms = call.value?.rooms ?? [];
		follow();
		for (const c of clients) write(c.res, listEvent(c.open));
	});
	onClothes((thread, clothes) => { for (const c of clients) write(c.res, { type: "artifact:clothes", thread, clothes }); });
	// Tonight's panels (log_state "panels", panels.mjs before clothes) become garments at the top, once.
	for (const [thread, list] of stateEntries("panels")) {
		if (!Array.isArray(list) || !list.length) {
			stateDel("panels", thread);
			continue;
		}
		await root.commit(async (tx) => {
			for (const p of list) await dress(tx, Number(thread), { put: { where: "top", ...(p.kind === "artifact" ? { artifact: p.id } : p.kind === "cel" ? { cel: p.addr } : { view: p.name }), ...(p.title && { title: p.title }), ...(p.height && { height: p.height }) } });
		}, ctx);
		stateDel("panels", thread);
	}

	// An artifact as the view gets it: everything but the versions' sources, which come one at a time.
	// who: the version's writer as a label (writerText).
	const nameIn = (x) => nameOf({ root: root.id, rooms, items: index }, x);
	const meta = (id, doc) => ({ id, title: doc.title, type: doc.type, language: doc.language, path: doc.path, readOnly: doc.readOnly, version: doc.version, versions: doc.versions.map(({ source: _, ...v }) => ({ ...v, who: writerText(v, nameIn) })) });

	// An open thread: its messages (the main chat's shape, by log.mjs's toMessage), its run, its queue (inputs sent
	// while it was busy, by log.mjs's queueOf), where its steps are, and its document, kept while a view has it open
	// and for a minute after.
	const threads = new Map();
	const thread = async (id) => {
		let t = threads.get(id);
		if (t) return t.ready;
		const conv = await harness.conversation(id, ctx);
		if (!conv || !known(id) || id === root.id) return undefined;
		t = { id, conv, messages: [], lastEntry: 0, live: { busy: false, text: "" }, queue: [], value: undefined, tools: new Map(), doc: undefined, runTask: undefined, stops: [], idle: undefined };
		threads.set(id, t);
		const send = (event) => {
			for (const c of clients) if (c.open === id) write(c.res, event);
		};
		const add = (entry) => {
			if (entry.id <= t.lastEntry) return undefined;
			t.lastEntry = entry.id;
			// Where each tool call and its result are, for the step's view (log.mjs's /api/tool/<id>).
			const model = entry.model?.[0];
			if (model?.role === "assistant") for (const c of model.content ?? []) c.type === "toolCall" && t.tools.set(c.id, { call: entry.id });
			else if (model?.role === "toolResult" && t.tools.has(model.toolCallId)) t.tools.get(model.toolCallId).result = entry.id;
			const m = toMessage(entry);
			if (m) t.messages.push(m);
			return m;
		};
		const after = async (from, until) => {
			const out = [];
			let cursor;
			do {
				const page = await conv.entries({ minEntryId: from + 1, ...(until !== undefined && { maxEntryId: until }), order: "ascending" }, 500, cursor, ctx);
				out.push(...page.items);
				cursor = page.next;
			} while (cursor !== undefined);
			return out;
		};
		t.ready = (async () => {
			const view = await conv.watch(ctx);
			for (const e of await after(0)) add(e);
			const update = async (value) => {
				const gap = value.before !== undefined && value.before > t.lastEntry ? await after(t.lastEntry, value.before) : [];
				for (const e of [...gap, ...value.entries]) {
					const m = add(e);
					if (m) send({ type: "artifact:message", id, message: m });
				}
				t.value = value;
				const queue = queueOf(value);
				if (JSON.stringify(queue) !== JSON.stringify(t.queue)) send({ type: "artifact:queue", id, queue });
				t.queue = queue;
			};
			await update(view.value);
			view.start(async (call) => call.kind === "value" && (await update(call.value)));
			const live = await harness.watchDoc(LiveDoc, id, ctx);
			live?.start(async (call) => {
				if (call.kind !== "value") return;
				t.runTask = call.value?.run?.taskId;
				const block = call.value?.generation?.message?.content?.find((c) => c.type === "text");
				const next = { busy: call.value?.run !== undefined, text: block?.text ?? "" };
				if (next.busy !== t.live.busy || next.text !== t.live.text) send({ type: "artifact:live", id, ...next });
				t.live = next;
			});
			const docWatch = await harness.watchDoc(Artifact, id, ctx);
			t.doc = docWatch?.value;
			docWatch?.start(async (call) => {
				if (call.kind !== "value" || call.retired) return;
				// A writer filled in later (a commit found after the write) changes no version, but is news too.
				const writers = (d) => JSON.stringify(d?.versions?.map((v) => v.writer) ?? []);
				const changed = call.value?.version !== t.doc?.version || writers(call.value) !== writers(t.doc);
				t.doc = call.value;
				if (changed) send({ type: "artifact:meta", id, artifact: meta(id, t.doc) });
			});
			t.stops = [view, live, docWatch].filter(Boolean);
			return t;
		})();
		t.ready.catch(() => threads.delete(id));
		return t.ready;
	};
	const release = (id) => {
		const t = threads.get(id);
		if (!t || [...clients].some((c) => c.open === id)) return;
		clearTimeout(t.idle);
		t.idle = setTimeout(() => {
			if ([...clients].some((c) => c.open === id)) return;
			threads.delete(id);
			for (const w of t.stops) w.stop().catch(() => {});
		}, 60_000);
	};

	// Point one stream at an artifact (or none): its thread's messages and run, and its versions.
	const setOpen = async (c, open) => {
		if (c.open === open) return;
		const was = c.open;
		c.open = open;
		if (was !== undefined) release(was);
		write(c.res, listEvent(open));
		if (open === undefined) return;
		const t = await thread(open).catch(() => undefined);
		if (c.open !== open || !clients.has(c)) return;
		if (!t) return write(c.res, { type: "artifact:missing", id: open });
		clearTimeout(t.idle);
		write(c.res, { type: "artifact:reset", id: open, messages: t.messages, ...t.live, queue: t.queue });
		if (t.doc) write(c.res, { type: "artifact:meta", id: open, artifact: meta(open, t.doc) });
	};
	// A stream joins (?view=<id>, and ?open=<artifact id> to start with one open); returns its leaving.
	const attach = (res, url) => {
		const c = { res, view: url.searchParams.get("view") || undefined, open: undefined };
		clients.add(c);
		const open = idOf(url.searchParams.get("open") || undefined);
		if (open === undefined) write(res, listEvent());
		else setOpen(c, open).catch((e) => console.log("artifacts: open failed", e));
		return () => {
			clients.delete(c);
			if (c.open !== undefined) release(c.open);
		};
	};

	const docOf = async (id) => (index.some((i) => i.id === id) ? harness.snapshot(Artifact, id, ctx) : undefined);
	const frames = new Map(); // id:n -> html, the newest 100
	const frameOf = async (id, n) => {
		const key = `${id}:${n}`;
		if (frames.has(key)) return frames.get(key);
		const doc = await docOf(id);
		const v = doc?.versions.find((x) => x.n === n);
		if (!v) return undefined;
		const html = (await renderer.frame(doc.type, v.source)) ?? null;
		frames.set(key, html);
		if (frames.size > 100) frames.delete(frames.keys().next().value);
		return html;
	};

	// The bundle, read once (and compressed by `send`, kept with it); the frame's opaque origin needs CORS for modules.
	const runtimeDir = join(dir, "web", "dist-runtime");
	const runtimeFiles = new Map();
	const MIME = { ".js": "text/javascript", ".css": "text/css" };

	const handle = async (req, res, url, { json, body, send }) => {
		const p = url.pathname;
		if (p.startsWith("/artifact-runtime/")) {
			const file = normalize(join(runtimeDir, p.slice("/artifact-runtime/".length)));
			if (!file.startsWith(runtimeDir + "/")) return res.writeHead(403).end(), true;
			try {
				let entry = runtimeFiles.get(file);
				if (!entry) runtimeFiles.set(file, (entry = { data: await readFile(file) }));
				send(req, res, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" }, entry.data, entry);
			} catch {
				res.writeHead(404).end();
			}
			return true;
		}
		if (!p.startsWith("/api/artifacts") && p !== "/api/rooms" && p !== "/api/clothes") return false;
		if (p === "/api/artifacts" && req.method === "POST") {
			// Create without a model call: {title, type, source}, or {path} to open a file (the view's "Open as artifact"),
			// limited to what the file viewer may show (files.mjs); the same path answers its artifact.
			const a = JSON.parse((await body(req)) || "{}");
			const { model } = await root.agent(ctx);
			try {
				let file;
				if (a.path) {
					const at = await locate(String(a.path), join(home, "media"));
					if (at.error) return res.writeHead(at.status, { "content-type": "text/plain" }).end(`${a.path}: ${at.error}`), true;
					file = await fileInfo(at.real);
				}
				return json(req, res, await root.commit((tx) => createIn(tx, { ...a, file, message: String(a.message ?? ""), from: "http", writer: httpWriter(req), model }), ctx)), true;
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(e.message), true;
			}
		}
		if (p === "/api/artifacts") return json(req, res, index), true;
		// A thread's clothes (clothes.mjs): GET ?thread=ID; POST {thread, take: garment id} as the user (taking one off).
		if (p === "/api/clothes" && req.method === "GET") return json(req, res, (await harness.snapshot(Clothes, Number(url.searchParams.get("thread")) || root.id, ctx).catch(() => undefined)) ?? { garments: [] }), true;
		if (p === "/api/clothes" && req.method === "POST") {
			const a = JSON.parse((await body(req)) || "{}");
			try {
				const t = Number(a.thread) || root.id;
				return json(req, res, told(t, await root.commit((tx) => dress(tx, t, a.take ? { take: a.take } : {}), ctx))), true;
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(e.message), true;
			}
		}
		if (p === "/api/rooms" && req.method === "GET") return json(req, res, { root: root.id, rooms, artifacts: index }), true;
		if (p === "/api/rooms" && req.method === "POST") {
			// Rooms without a model call, as the user: {action: room|rename|move|delete, id, room, title}, and
			// flag {from, text} (as if the thread `from` flagged it).
			const a = JSON.parse((await body(req)) || "{}");
			try {
				const id = idOf(a.id);
				if (a.action === "room") {
					const { model } = await root.agent(ctx);
					return json(req, res, await root.commit((tx) => roomCreateIn(tx, { title: a.title, room: a.room, model }), ctx)), true;
				}
				if (a.action === "rename") {
					if (!String(a.title ?? "").trim()) throw new Error("rename needs a title");
					return json(req, res, await root.commit((tx) => updateIn(tx, id, { title: a.title }), ctx)), true;
				}
				if (a.action === "delete") {
					const gone = await root.commit((tx) => deleteIn(tx, id), ctx);
					return gone ? json(req, res, gone) : res.writeHead(404).end(), true;
				}
				if (a.action === "flag") {
					const ix = await harness.snapshot(ArtifactIndex, ctx);
					return json(req, res, { to: await flagUp(ix, idOf(a.from), String(a.text ?? ""), (c) => harness.conversation(c, ctx), ctx, { todos: () => harness.snapshot(Todos, ix.root, ctx).then((d) => d?.items), todo: a.todo }) }), true;
				}
				if (a.action === "move") return json(req, res, { said: await root.commit((tx) => roomActIn(tx, "move", { id, room: a.room }), ctx) }), true;
				throw new Error(`no room action ${a.action}`);
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(e.message), true;
			}
		}
		if (p === "/api/artifacts/events") {
			// A stream of artifact events alone (tests, tools); views get them on /api/events.
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const detach = attach(res, url);
			req.on("close", detach);
			return true;
		}
		if (p === "/api/artifacts/embed") {
			// A .tsx or .html file's frame, for a memo that embeds it (`![…](x.tsx)` in markdown): the same frame a react
			// or html artifact gets, for the files the file viewer may show (files.mjs), rebuilt when the file changes.
			const at = await locate(String(url.searchParams.get("path") ?? ""), join(home, "media"));
			if (at.error) return res.writeHead(at.status, { "content-type": "text/plain" }).end(at.error), true;
			const type = /\.tsx$/i.test(at.real) ? "react" : /\.html?$/i.test(at.real) ? "html" : undefined;
			if (!type) return res.writeHead(415, { "content-type": "text/plain" }).end("only .tsx and .html embed"), true;
			const key = `${at.real}:${statSync(at.real).mtimeMs}`;
			if (!frames.has(key)) {
				frames.set(key, await renderer.frame(type, await readFile(at.real, "utf8")));
				if (frames.size > 100) frames.delete(frames.keys().next().value);
			}
			send(req, res, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }, Buffer.from(frames.get(key)));
			return true;
		}
		if (p === "/api/artifacts/open" && req.method === "POST") {
			// What a view has open: {view, id} (id null for none). The view's stream then carries that thread.
			const { view, id: open } = JSON.parse((await body(req)) || "{}");
			for (const c of clients) if (c.view && c.view === view) await setOpen(c, open == null ? undefined : idOf(open));
			res.writeHead(204).end();
			return true;
		}
		const m = p.match(/^\/api\/artifacts\/([^/]+)(?:\/(\w+))?$/);
		if (!m) return false;
		const [, raw, what] = m;
		const id = idOf(decodeURIComponent(raw));
		if (!what && req.method === "POST") {
			// A new version without a model call: {source} or {edits: [{oldText, newText}]}, and an optional message.
			const a = JSON.parse((await body(req)) || "{}");
			if (!index.some((i) => i.id === id)) return res.writeHead(404).end(), true;
			try {
				const r = await root.commit((tx) => updateIn(tx, id, { ...a, message: String(a.message ?? ""), by: "http", writer: httpWriter(req) }), ctx);
				flagNotes(id, r);
				const { dropped: _, ...out } = r;
				return json(req, res, out), true;
			} catch (e) {
				return res.writeHead(/^conflict/.test(e.message) ? 409 : /^read-only/.test(e.message) ? 403 : 400, { "content-type": "text/plain" }).end(e.message), true;
			}
		}
		if (what === "restore" && req.method === "POST") {
			// {version: n}: the notes version n removed or changed (from n-1), put back in the newest version (restoreNotes),
			// as a new version: the one-step restore a notes flag names. Lines already back are skipped; nothing to put back
			// is 200.
			const n = Number(JSON.parse((await body(req)) || "{}").version);
			const doc = await docOf(id);
			const v = doc?.versions.find((x) => x.n === n);
			const prev = doc?.versions.find((x) => x.n === n - 1);
			if (!v || !prev) return res.writeHead(404, { "content-type": "text/plain" }).end(`no version ${n} (with one before it) of artifact ${id}`), true;
			const d = droppedNotes(prev.source, v.source, notesGuard(doc.versions, n));
			if (!d) return json(req, res, { id, version: doc.version, same: true, why: `v${n} removed or changed none of the user's notes` }), true;
			const next = restoreNotes(doc.source, d.block, d.changes);
			if (next === doc.source) return json(req, res, { id, version: doc.version, same: true, why: "the notes are already back" }), true;
			try {
				const r = await root.commit((tx) => updateIn(tx, id, { source: next, base: doc.version, message: `restored the user's notes removed in v${n}`, by: "http", writer: httpWriter(req) }), ctx);
				const { dropped: _, ...out } = r;
				return json(req, res, out), true;
			} catch (e) {
				return res.writeHead(/^conflict/.test(e.message) ? 409 : 400, { "content-type": "text/plain" }).end(e.message), true;
			}
		}
		if (!what && req.method === "GET") {
			// ?version=n (default the newest): that version's source with the artifact's meta.
			const doc = await docOf(id);
			if (!doc) return res.writeHead(404).end(), true;
			const n = Number(url.searchParams.get("version")) || doc.version;
			const v = doc.versions.find((x) => x.n === n);
			if (!v) return res.writeHead(404).end(), true;
			return json(req, res, { ...meta(id, doc), n, source: v.source, message: v.message, at: v.at }), true;
		}
		if (what === "pdf" && req.method === "GET") {
			// The newest markdown version as a PDF, printed on demand (pdf.mjs); ?short=1 stops at the `## Agent notes` line,
			// ?download=1 makes it an attachment.
			const doc = await docOf(id);
			if (!doc) return res.writeHead(404).end(), true;
			if (doc.type !== "markdown") return res.writeHead(415, { "content-type": "text/plain" }).end("only markdown artifacts print to PDF"), true;
			const short = url.searchParams.get("short") === "1";
			try {
				const file = await artifactPdf({ home, dir, port: Number(process.env.REXCEL_PORT) || 4747, id, doc, short });
				const name = pdfName(doc.title, short);
				const how = url.searchParams.get("download") === "1" ? "attachment" : "inline";
				send(req, res, { "content-type": "application/pdf", "cache-control": "no-cache", "content-disposition": `${how}; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}` }, await readFile(file));
			} catch (e) {
				res.writeHead(500, { "content-type": "text/plain" }).end(`Couldn't print the PDF: ${e.message}`);
			}
			return true;
		}
		if (what === "versions") {
			const doc = await docOf(id);
			if (!doc) return res.writeHead(404).end(), true;
			return json(req, res, meta(id, doc).versions), true;
		}
		if (what === "frame") {
			// The frame's srcdoc for one version; markdown and code have none (204), the view renders those itself.
			const doc = await docOf(id);
			if (!doc) return res.writeHead(404).end(), true;
			const html = await frameOf(id, Number(url.searchParams.get("version")) || doc.version);
			if (html === undefined) return res.writeHead(404).end(), true;
			if (html === null) return res.writeHead(204).end(), true;
			send(req, res, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }, Buffer.from(html));
			return true;
		}
		if (what === "raw") {
			// The thread's raw durable view: every entry as stored (raw.mjs). Read-only.
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			const out = conv && (await rawView(conv, ctx, url.searchParams).catch(() => undefined));
			return out ? json(req, res, out) : res.writeHead(404).end(), true;
		}
		if (what === "context") {
			// What fills the thread's context, live (context.mjs). Read-only.
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			const out = conv && (await contextView(conv, ctx, { compactAt: COMPACT_AT, limit: CONTEXT_LIMIT }).catch((e) => (console.log(`log: context ${id}: ${e?.message ?? e}`), undefined)));
			return out ? json(req, res, out) : res.writeHead(404).end(), true;
		}
		if (what === "recent") {
			// ?n=2: the thread's newest said things, for a preview (hover or long-press on a tile), without opening it:
			// [{who, text, at}], oldest first; text only (the user's, the thread's, a third's), no tool output or events.
			const want = Math.min(Math.max(Number(url.searchParams.get("n")) || 2, 1), 10);
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			if (!conv) return res.writeHead(404).end(), true;
			const out = [];
			let cursor;
			let seen = 0;
			do {
				const page = await conv.entries({ order: "descending" }, 50, cursor, ctx);
				for (const e of page.items) {
					const m = toMessage(e);
					const said = m && m.role !== "event" && String(m.text ?? "").trim();
					if (said) out.push({ who: m.role === "user" ? "User" : m.role === "third" ? (m.by ?? "someone") : "thread", text: said.slice(0, 400), at: m.at ?? e.at });
					if (out.length >= want) break;
				}
				seen += page.items.length;
				cursor = page.next;
			} while (cursor !== undefined && out.length < want && seen < 400);
			return json(req, res, out.reverse()), true;
		}
		if (what === "send" && req.method === "POST") {
			// {text, images?, replyTo?, via?}: replyTo is a message id in this thread; via "card" from a live block (log.mjs userInput).
			const t = known(id) ? await thread(id).catch(() => undefined) : undefined;
			if (!t) return res.writeHead(404).end(), true;
			const sent = JSON.parse((await body(req)) || "{}");
			// A retried send (lib/send.ts postOnce) carries the same nonce: answered, not submitted again.
			if (repeated(sent.nonce)) return res.writeHead(204).end(), true;
			const draft = await input(req, sent, t.messages, id);
			if (!draft) return res.writeHead(204).end(), true;
			await t.conv.submit({ ...draft, whenBusy: "followUp" }, ctx);
			release(id);
			res.writeHead(204).end();
			return true;
		}
		if (what === "steer" && req.method === "POST") {
			// {id}: a queued follow-up joins the running work after its current tool round, which is cut short (as
			// log's /api/steer does; a streaming answer isn't cut here, the steer waits for it).
			const { id: item, nonce } = JSON.parse((await body(req)) || "{}");
			if (repeated(nonce)) return res.writeHead(204).end(), true;
			const t = known(id) ? await thread(id).catch(() => undefined) : undefined;
			const queued = t?.value && (t.value.docs["pi.inbox"]?.items ?? []).find((i) => i.id === item && i.mode === "followUp");
			if (!queued) return res.writeHead(404).end(), true;
			if ((await harness.abortSubmission(item, ctx, id)) === "aborted") {
				await t.conv.submit({ type: "input", content: queued.content, entry: queued.entry, whenBusy: "steer" }, ctx);
				await interrupt(harness, await harness.snapshot(LiveDoc, id, ctx).catch(() => undefined), () => false, ctx);
			}
			release(id);
			res.writeHead(204).end();
			return true;
		}
		if (what === "retry" && req.method === "POST") {
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx));
			if (!conv) return res.writeHead(404).end(), true;
			const ok = await conv.submit({ type: "continue" }, ctx).then(() => true, () => false);
			res.writeHead(ok ? 204 : 409).end();
			return true;
		}
		if (what === "stop" && req.method === "POST") {
			const live = await harness.snapshot(LiveDoc, id, ctx).catch(() => undefined);
			if (live?.run?.taskId !== undefined) await harness.abortTask(live.run.taskId, ctx);
			onStop?.(id);
			res.writeHead(204).end();
			return true;
		}
		return false;
	};
	// The contact card's model switch reaches every thread, not just the main chat (new threads start on the current
	// model: createIn gets it from the root agent). A thread mid-reply picks it up at its next model call.
	const setModel = async (model) => {
		for (const i of [...index, ...rooms.filter((r) => r.id !== root.id)]) {
			const conv = await harness.conversation(i.id, ctx).catch(() => undefined);
			if (conv) await conv.configure({ model }, ctx).catch((e) => console.error("artifact thread model:", i.id, e.message));
		}
	};
	// For log.mjs: a step in an open thread (its conversation and entries), and a message of one.
	const toolWhere = (callId) => {
		for (const t of threads.values()) if (t.tools.has(callId)) return { conv: t.conv, ...t.tools.get(callId) };
	};
	const message = (mid) => {
		for (const t of threads.values()) {
			const m = t.messages.find((x) => x.id === mid);
			if (m) return m;
		}
	};
	// A thread's title (an artifact's or a room's), for POST /api/dispatch; undefined when there's no such thread.
	const title = (id) => (index.find((i) => i.id === id) ?? rooms.find((r) => r.id === id))?.title;
	// A thread's view messages (loaded if need be), for a todo's "Said about it" (todos.mjs); [] when there is no such thread.
	const threadMessages = async (id) => (await thread(id).catch(() => undefined))?.messages ?? [];
	return { handle, attach, list: () => index, rooms: () => rooms, setModel, toolWhere, message, title, threadMessages };
};
