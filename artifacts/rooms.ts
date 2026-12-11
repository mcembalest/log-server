import { sameOrigin, tokenFile } from "../server/origin.ts";
import { ORGAN_THREADS } from "../usage/cost-items.ts";
import { namedTodos, ownerId, todoLine } from "../todos/todos.ts";
import { configure, defineDoc } from "@earendil-works/pi-durable";
import { ArtifactIndex, EVENT, THIRD, thirdInput, USER } from "./docs.ts";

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

export const roomOf = (ix, id) => ix.rooms?.find((r) => r.id === id);
const itemOf = (ix, id) => ix.items.find((i) => i.id === id);
export const thingOf = (ix, id) => roomOf(ix, id) ?? itemOf(ix, id);
export const isRoom = (ix, id) => !!roomOf(ix, id);
// The rooms from the main chat down to id (id itself last), following homes.
const homePath = (ix, id) => {
	const out = [];
	for (let t = thingOf(ix, id); t && out.length < 64; t = t.home == null ? undefined : roomOf(ix, t.home)) out.unshift(t);
	return out;
};
// Where a conversation acts from: a room in itself, an artifact's thread in its home, anything else in the main chat.
const roomFor = (ix, conv) => (isRoom(ix, conv) ? conv : (itemOf(ix, conv)?.home ?? ix.root));
export const nameOf = (ix, id) => {
	if (id === ix.root) return "the main chat";
	const r = roomOf(ix, id);
	if (r) return `room ${id} "${r.title}"`;
	const i = itemOf(ix, id);
	return i ? `artifact ${id} "${i.title}"` : String(id);
};
// as: the conversation asking (a tool call's); undefined for the user themselves (the view's HTTP calls).
const mayChange = (ix, id, as) => as === undefined || as === id || (thingOf(ix, id)?.home != null && thingOf(ix, id).home === as);
export const mustChange = (ix, id, as, what) => {
	if (!mayChange(ix, id, as))
		throw new Error(`${nameOf(ix, as)} doesn't own ${nameOf(ix, id)}, so it can't ${what} it; its home, ${nameOf(ix, thingOf(ix, id).home)}, does (tell it)`);
};
export const roomArg = (ix, raw, as) => {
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
		`When something needs the user's decision, flag it (artifact flag {text}): it goes straight to the main chat. ` +
		`A question that waits on the user goes on a todo, as its gate if you own it or a flag {text, todo} to its owner, never only as a card in your own chat, which they may not open. ` +
		`A message marked "third person" comes from another thread, not from the user. ` +
		`Tell a todo's owner; don't gate or set jobs for a todo you don't own. Be brief.`
	);
};

// Each room's Room doc and thread instructions, from the index; only rooms whose members changed are written.
export const syncRooms = async (tx, ix) => {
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
export const noTodo = (id) => (HAS_TODO.has(id) ? {} : NO_TODO);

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

export const roomCreateIn = async (tx, { title, room, as, model, call }) => {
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
export const roomActIn = async (tx, action, { id, room, as }) => {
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
export const deleteIn = async (tx, id, as) => {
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
// main: a flag that is plainly the user's call by kind (a package, spending, a deletion, anything public; design and UX ship revertible, not flagged)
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
export const flagEnv = { ctx: undefined, conversation: undefined, note: undefined, index: undefined, home: undefined };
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
export const flagNotes = (id, a) => a?.dropped && notesFlag(id, a.version, a.dropped, a.writer).catch((e) => console.error("notes flag:", e.message));

export const listText = (ix, roomId) => `${homePath(ix, roomId).map((x) => nameOf(ix, x.id)).join(" › ")}\n${memberLines(ix, roomId)}`;

// Whether the newest input of the calling conversation is the user's own (first person, not a cel event or a drop-in).
export const maxAsked = async (tx, conversationId) => {
	const page = await tx.scanEntries({ conversationId, order: "descending" }, 60);
	for (const e of page.items) if (e.kind === USER || e.kind === EVENT || e.kind === THIRD) return e.kind === USER;
	return false;
};

// The message that asked for a change: the newest input of the calling conversation (the user's, or a cel event's).
export const askingMessage = async (tx, conversationId) => {
	const page = await tx.scanEntries({ conversationId, order: "descending" }, 60);
	for (const e of page.items) {
		if (e.kind === USER || e.kind === EVENT) return String(e.data?.text ?? "").slice(0, 300);
		const m = e.model?.[0];
		if (m?.role === "user") return (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("")).slice(0, 300);
	}
	return "";
};

// Conversation ids are numbers; the model and URLs send them as text.
export const idOf = (s) => (/^\d+$/.test(String(s ?? "")) ? Number(s) : s);

export const applyEdits = (source, edits) => {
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
export const version = (doc, source, message, by, writer = { kind: "unknown" }) => {
	const n = doc.version + 1;
	doc.source = source;
	doc.version = n;
	doc.versions.push({ n, at: Date.now(), message, by, writer, source });
	return n;
};

// A version's writer as a label, for the view and flags; old versions (no writer) by their `by`.
export const writerText = (v, name = String) => {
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
export const httpWriter = (req) => (sameOrigin(req) ? { kind: "max", via: "web" } : { kind: "unknown", via: "http" });
