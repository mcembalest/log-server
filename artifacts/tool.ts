import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, normalize } from "node:path";
import { Todos } from "../todos/todos.ts";
import { configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { logHome } from "../server/places.ts";
import { shareLine } from "../server/sharing.ts";
import { describe, dress, told } from "./clothes.ts";
import { Artifact, ArtifactIndex, instructions, thirdInput, TYPES } from "./docs.ts";
import { applyEdits, askingMessage, deleteIn, flagNotes, flagUp, idOf, isRoom, listText, maxAsked, mustChange, nameOf, noTodo, roomActIn, roomArg, roomCreateIn, roomOf, syncRooms, thingOf, version, withTodoLines } from "./rooms.ts";
import { BINARY, fileInfo, ingestSoon, OUTSIDE, writable, writeThrough } from "./filebacked.ts";
import { droppedNotes, notesGuard } from "./notes.ts";
import { post } from "../harness/mail.ts";
import { checkRefs, refsLine } from "../harness/refs.ts";

export const touch = (index, id, fields) => {
	const item = index.items.find((i) => i.id === id);
	if (item) Object.assign(item, fields, { updatedAt: Date.now() });
};

// Create and update, inside a commit: the tool's, or the HTTP API's (POST /api/artifacts, POST /api/artifacts/<id>).
// file: fileInfo()'s answer, for an artifact backed by a file; a file already open answers its artifact (existed).
export const createIn = async (tx, { title, type, source, language, message, from, writer, call, model, file, room, as }) => {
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
export const updateIn = async (tx, id, { source, edits, message, by, writer, base, title, path, as, asked }) => {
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
		"default export is a component; may import react, lucide-react, @xyflow/react, elkjs, and shadcn/ui as in web/src: @/components/ui/<name> and cn from @/lib/utils, with log's theme in light and dark; Tailwind classes work), " +
		"html (a whole page; Tailwind classes work), markdown, svg, code. No network: everything an artifact uses comes " +
		"from that list or is inline. A file can be an artifact: create {path} opens it (type from its extension; the same " +
		"path opens the same artifact), each version is written to the file, edits made outside become versions, and an " +
		"update made from an older version than the file's is refused as a conflict (pass base: the version you read). " +
		"Files the server can't write open read-only; binaries (PDFs, images) are refused. " +
		"Rooms: a room is a thread that holds artifacts and other rooms; the main chat is the outermost room. Every thing " +
		"has one home room. room {title, room?} makes a room; create {..., room?} makes an artifact in one (default: your " +
		"own room); move {id, room} changes a thing's home; list {room?} shows a room's members. A thing's home room may " +
		"update, move, retitle and delete it; anyone may read it and tell its thread (tell is mail: read now if the thread is working, else at its next wake; tell {id, text, now: true} wakes it, only when the answer can't wait, e.g. The user is waiting on it; give a tell its kind (ask, report, fyi) and refs the receiver can check, e.g. refs [commit:249751f, entry:12345], instead of claims to take on trust). update {id, title} renames a room; " +
		"delete {id} on a room moves its members up to its home. flag {text}: something needs the user's decision; it goes " +
		"straight to the main chat, which makes it a gated todo; flag {text, todo} " +
		"about a todo another thread owns goes to its owner instead. A tell or flag that names a todo ends with that todo's state now. " +
		"Clothes: the whole window your thread lives in (thread, artifact, the way the two share it) is yours to shape, liquid and unlike any other thread's; the user says when something looks wrong. One call: wear {clothes: {garments, theme?, css?, layout?}} " +
		"replaces the whole outfit, wear {put: garment} adds or replaces one (by id), wear {take: id} removes one, wear {layout} sets only the layout, wear {} " +
		"reads it. A garment is {id?, where, title?, height?, folded?, bare?} holding one of artifact (an id, live at its " +
		"newest version), cel (an address, its terminal live), view (meaning: your thread's Meaning chart), url (an https " +
		"page shown live in its own origin, e.g. a notebook served on the tailnet; inline html can't host one), or inline html, svg or markdown. where: top (above the chat), bottom (above the composer), side (a column " +
		"beside the chat), behind (a layer under the messages, e.g. a quiet animation), instead (in place of the chat; the user " +
		"can flip back), full (over the whole view until the user closes it), room (a room's own panel, above its grid and sized to it: the place for canvases, visualizations and tui apps, since the user finds a room's panel the better stage; top in a thread that is not a room). theme {accent, background, foreground, font: " +
		"sans|serif|mono, radius} takes CSS values and paints the whole window; css is nested in the whole window (header, artifact and thread: bare declarations style its root, rules like h1 {…} or [data-artifact-thread] {…} its insides; :scope does nothing). layout {split: the thread's share of the width 0.15-0.85, side: left|right for the thread, stack: true puts the thread above the artifact} (the user can drag the divider; their drag wins). thread: dress another thread's " +
		"view, only when the user asks. panel {id | cel | view} is shorthand for put at top, off: true takes it; create {..., " +
		"panel: true} makes an artifact and puts it on. Be visual: wear what the user should see while you work. " +
		"Dress beautifully and as yourself: one idea drawn from what your thread is and does, so no two threads look " +
		"alike, and let it change as your work changes (a wide artifact while it is being written, a wide thread while talking); " +
		"no stock gradients or starfields, readable contrast. The user wants it flawless and beautiful as built, fast to appear (never a blank wait; keep the last picture while fetching) and smooth in motion where it moves: no overprinted labels, clipped charts or seams; look before you keep it, in dark (the user's) and light (node ~/Workers/tests/clothes-shot.mjs <your " +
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
			now: { type: "boolean", description: "tell: true to wake the thread now instead of mailing it; only when the answer can't wait" },
			kind: { type: "string", enum: ["ask", "report", "fyi"], description: "tell: what the message is: ask (wants an answer or an action), report (says what was done), fyi (context, no reply)" },
			refs: { type: "array", items: { type: "string" }, description: "tell: what the receiver can check instead of taking your word: commit:<hash>[@<repo>], entry:<id>, todo:<id>, path:<file>; each is checked on send and shown ✓/✗" },
			panel: { type: "boolean", description: "create: also wear it at the top of your thread's view" },
			clothes: { type: "object", description: "wear: the whole outfit {garments: [garment], theme?, css?, layout?}" },
			layout: { type: "object", description: "wear: only the layout {split?, side?, stack?}; {} clears it" },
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
			} else change = args.clothes ? { clothes: args.clothes } : args.put ? { put: args.put } : args.take ? { take: args.take } : args.layout ? { layout: args.layout } : {};
			const c = await api.commit((tx) => dress(tx, who, change), context);
			if (args.action === "panel" || args.clothes || args.put || args.take) told(who, c);
			return { output: [{ type: "text", text: `${who === as ? "Your" : `Thread ${who}'s`} view wears: ${describe(c)}.` }] };
		}
		if (args.action === "list") {
			const ix = await index();
			return { output: [{ type: "text", text: listText(ix, roomArg(ix, args.room, as)) }] };
		}
		if (args.action === "flag") {
			// Straight to the main chat, which makes it a gated todo (a todo another thread owns: to its owner).
			const said = String(args.text ?? "").trim();
			if (!said) throw new Error("flag needs text");
			const ix = await index();
			const to = await flagUp(ix, as, said, (id) => api.conversation(id, context), context, { todos: () => api.snapshot(Todos, ix.root, context).then((d) => d?.items), todo: args.todo, main: true });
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
			// Typed between threads: a kind, and refs checked here.
			const kind = ["ask", "report", "fyi"].includes(args.kind) ? args.kind : undefined;
			const checked = checkRefs(args.refs, { todoIds: new Set(items.map((t) => t.id)), db: `${logHome()}/log.sqlite` });
			const head = kind ? `(${kind}) ` : "";
			const draft = thirdInput(withTodoLines(ix, head + said + refsLine(checked), said, items), as === ix.root || !thingOf(ix, as) ? "log (main chat)" : nameOf(ix, as));
			Object.assign(draft.entry.data, { to: Number(id), ...(kind && { kind }), ...(checked.length && { refs: checked }), how: args.now === true ? "now" : "mail" });
			if (args.now === true) {
				await conv.submit({ ...draft, whenBusy: "followUp" }, context);
				return { output: [{ type: "text", text: `Told ${id}'s thread now, in the third person.` }] };
			}
			// Mail (harness/mail.ts): joins its current work if it is busy, else waits for its next wake.
			try {
				await conv.submit({ ...draft, whenBusy: "steer", whenIdle: "reject" }, context);
				return { output: [{ type: "text", text: `Told ${id}'s thread; it was working, so it reads it now.` }] };
			} catch (e) {
				if (e?.name !== "ConversationIdle" && !/idle/i.test(String(e?.message))) throw e;
				post(id, { text: draft.content, by: draft.entry.data.by, at: draft.entry.data.at, data: draft.entry.data }, logHome());
				return { output: [{ type: "text", text: `Mailed to ${id}'s thread; it reads it when it next wakes (add now: true if it can't wait).` }] };
			}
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
