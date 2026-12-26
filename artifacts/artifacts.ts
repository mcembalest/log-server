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
// web/ by vite.artifact.config.ts): React, ReactDOM, lucide-react, @xyflow/react, elkjs and shadcn/ui (ui.ts), no CDN. React/TSX
// sources are compiled here with esbuild, and their Tailwind classes compiled with web/'s Tailwind, per version.
import type { IncomingMessage, ServerResponse } from "node:http";
import { rawView } from "./raw.ts";
import { initialTurns, liveThinking, recent } from "../server/messages.ts";
import { contextView } from "../harness/context.ts";
import { COMPACT_AT, CONTEXT_LIMIT } from "../usage/cost.ts";
import { readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, extname, join, normalize } from "node:path";
import { locate, serveFile } from "../ref/files.ts";
import { artifactPdf, fileName as pdfName } from "./pdf.ts";
import { heldDataDirs } from "../workers/jobs.ts";
import { interrupt } from "../server/steer.ts";
import { checkSubmitted, senderScope, submitOnce } from "../server/nonce.ts";
import { Todos } from "../todos/todos.ts";
import { LiveDoc } from "@earendil-works/pi-durable";
import { stagedGitAsync } from "../workers/safegit.ts";
import { logHome, placePath } from "../server/places.ts";
import { Clothes, dress, onClothes, prune, told } from "./clothes.ts";
import { del as stateDel, entries as stateEntries } from "../server/state.ts";
import { makeRenderer } from "./render.ts";
import { deleteIn, flagEnv, flagNotes, flagUp, httpWriter, idOf, migrateRooms, nameOf, roomActIn, roomCreateIn, version, writerText } from "./rooms.ts";
import { Artifact, ArtifactIndex, thirdInput, type ArtifactDoc, type ArtifactEntry, type ArtifactVersion, type ArtifactWriter, type RoomEntry } from "./docs.ts";
import { inRepo, outsideWriter, RECHECK } from "./writers.ts";
import { droppedNotes, notesGuard, restoreNotes } from "./notes.ts";
import { fileInfo, ingestSoon, OUTSIDE, setIngestSoon } from "./filebacked.ts";
import { createIn, touch, updateIn } from "./tool.ts";
import { onMailChange, pendingMail } from "../harness/mail.ts";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface Client {
	res: ServerResponse;
	view?: string;
	open?: number;
}

interface ThreadState {
	id: number;
	conv: any;
	messages: any[];
	lastEntry: number;
	oldest: number;
	moreEntries: boolean;
	live: { busy: boolean; text: string; thinking: string };
	queue: any[];
	value: any;
	tools: Map<string, { call?: number; result?: number }>;
	doc: ArtifactDoc | undefined;
	runTask: unknown;
	stops: { stop: () => Promise<unknown> }[];
	idle: ReturnType<typeof setTimeout> | undefined;
	loadOlder?: (wantAll?: boolean) => Promise<void>;
	ready?: Promise<ThreadState>;
}

interface HandleHelpers {
	json: (req: IncomingMessage, res: ServerResponse, data: unknown) => void;
	body: (req: IncomingMessage) => Promise<string>;
	send: (req: IncomingMessage, res: ServerResponse, headers: Record<string, string>, data: Buffer, cache?: any) => void;
}

// ---- The server side ----

export const startArtifacts = async ({
	harness, root, ctx, dir, home, toMessage, queueOf, input, onStop, leanSections, onLive,
}: {
	harness: any; root: any; ctx: any; dir: string; home: string; toMessage: any; queueOf: any; input: any; onStop: any;
	leanSections?: (cid: number) => Promise<Record<string, string | null>> | Record<string, string | null>;
	onLive?: (id: number, live: { busy: boolean; text: string; thinking: string }) => void;
}) => {
	const renderer = makeRenderer(dir);
	flagEnv.ctx = ctx;
	flagEnv.home = home;
	flagEnv.conversation = (id: number) => harness.conversation(id, ctx);
	flagEnv.note = (text: string) => root.submit({ ...thirdInput(text, "log"), whenBusy: "followUp" }, ctx);
	flagEnv.index = () => harness.snapshot(ArtifactIndex, ctx);
	await root.commit(async (tx: any) => migrateRooms(tx, root.id), ctx);
	const first = await harness.snapshot(ArtifactIndex, ctx);
	let index: ArtifactEntry[] = first?.items ?? [];
	let rooms: RoomEntry[] = first?.rooms ?? [];
	const known = (id: number | string | undefined): boolean => index.some((i) => i.id === id) || rooms.some((r) => r.id === id);

	// Files behind artifacts: each folder watched once (an editor's save often replaces the file, which a watch on the
	// file itself would lose), a change read in 300 ms after it settles, and a content that differs from the newest
	// version becomes a version "edited outside". Our own writes read back the same, and change nothing.
	const ingest = async (path: string): Promise<void> => {
		const item = index.find((i) => i.path === path);
		if (!item) return;
		let source: string, mtime: number;
		try {
			source = readFileSync(path, "utf8");
			mtime = statSync(path).mtimeMs;
		} catch {
			return; // gone or unreadable for now: the artifact keeps its versions
		}
		const knownDoc: ArtifactDoc | undefined = await harness.snapshot(Artifact, item.id, ctx);
		if (!knownDoc?.version || knownDoc.source === source) return;
		const writer: ArtifactWriter = outsideWriter(path, mtime, source, { home }) ?? { kind: "unknown" };
		const made = await root.commit(async (tx: any) => {
			const doc: ArtifactDoc = await tx.doc(Artifact, item.id);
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
	const recheck = (id: number, n: number, path: string, mtime: number, source: string, i = 0): void => {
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
	const weaker = (v: ArtifactVersion, w: ArtifactWriter): boolean => !v.writer || v.writer.kind === "unknown" || (v.writer.kind === "commit" && w.kind === "job");
	const fillWriter = (id: number, n: number, w: ArtifactWriter, at?: number) =>
		root.commit(async (tx: any) => {
			const v = (await tx.doc(Artifact, id) as ArtifactDoc).versions.find((x) => x.n === n && (at === undefined || x.at === at));
			if (v && weaker(v, w)) v.writer = w;
		}, ctx);
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	setIngestSoon((path: string) => {
		clearTimeout(timers.get(path));
		timers.set(path, setTimeout(() => ingest(path).catch((e) => console.log(`artifacts: reading ${path} failed`, errMsg(e))), 300));
	});
	// Every version of an artifact whose file is in ~/Artifacts is a git commit there, once its commit lands: log's
	// writes, outside edits (each becomes a version) and moves (old and new path in one commit, so git sees the
	// rename). Only those paths are committed; anything else changed in ~/Artifacts is left as it was. Files elsewhere
	// (a repo in ~/Code) are their repo's business.
	// Why: nothing committed, and ~/Artifacts git fell 12 paths behind (Log room's audit).
	const gitRoot = process.env.ARTIFACTS_GIT || placePath("artifacts");
	let gitQueue = Promise.resolve();
	// Through stagedGitAsync (~/Artifacts' own .git over a Mac-only staging tree of copies). opts: what to copy.
	const gitRun = async (args: string[], opts: Record<string, unknown> = {}): Promise<string> => {
		const r = await stagedGitAsync(gitRoot, args, { timeout: 15_000, ...opts });
		if (r.status !== 0) throw new Error(r.why ?? r.stderr);
		return r.stdout;
	};
	// A file under an open data-repo job's --cwd (or one done and not yet committed, or being reverted)
	// is that job's to commit: its version is made here as for any outside edit, its git commit is the job's one commit
	// (jobs.ts landData, Job: and Todo: trailers), so the job's edits revert as one.
	const held = (): string[] => {
		try {
			return heldDataDirs(logHome());
		} catch {
			return [];
		}
	};
	const versionCommits = (before: Map<number, { version: number; path?: string }>, items: ArtifactEntry[]): void => {
		if (!gitRoot) return;
		let jobDirs: string[] | undefined; // read once, and only when some version needs a commit
		const realDir = (x: string): string => {
			try {
				return join(realpathSync(dirname(x)), basename(x));
			} catch {
				return x;
			}
		};
		const byJob = (x: string): boolean => {
			jobDirs ??= held();
			return jobDirs.length > 0 && [x, realDir(x)].some((y) => jobDirs!.some((d) => y.startsWith(`${d}/`)));
		};
		for (const i of items) {
			const was = before.get(i.id);
			if (!i.path || !was || (was.version === i.version && was.path === i.path)) continue;
			const paths = [...new Set([was.path, i.path])].filter((x): x is string => !!x && x.startsWith(`${gitRoot}/`) && !byJob(x)).map((x) => x.slice(gitRoot.length + 1));
			if (!paths.length) continue;
			const message = `${i.title} v${i.version}${was.path && was.path !== i.path ? ` (moved from ${was.path.replace(`${gitRoot}/`, "")})` : ""}\n\nArtifact ${i.id}.`;
			gitQueue = gitQueue
				.then(async () => {
					for (const x of paths)
						await gitRun(["add", "-A", "--", `:(literal)${x}`], { copy: "named", paths: [x], verify: "index" }).catch((e) => {
							if (/refused/.test(errMsg(e))) console.log(`artifacts: ${x} not staged`, errMsg(e)); // else an untracked old path, gone
						});
					const staged = (await gitRun(["diff", "--cached", "--no-ext-diff", "--ignore-submodules=all", "--no-renames", "--name-only", "-z", "--", ...paths.map((x) => `:(literal)${x}`)])).split("\0").filter(Boolean);
					if (staged.length) await gitRun(["commit", "-q", "-m", message, "--", ...staged.map((x) => `:(literal)${x}`)], { copy: "named", paths: staged });
				})
				.catch((e) => console.log(`artifacts: git commit of ${paths.join(", ")} failed`, errMsg(e)));
		}
	};
	const folders = new Map<string, FSWatcher>();
	const follow = (): void => {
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
				console.log(`artifacts: can't watch ${folder}`, errMsg(e));
			}
		}
	};
	follow();
	for (const { path } of index) if (path) ingestSoon(path); // edits made while log was down

	// Artifact events ride each view's own stream (log's /api/events, attach() below), one stream per tab: browsers
	// allow 6 connections per host, so a second stream per tab starved the third tab. Every event is "artifact:...":
	// the list always (with what this stream has open), and the open artifact's thread and versions.
	const clients = new Set<Client>(); // { res, view, open }
	const write = (res: ServerResponse, event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
	const listEvent = (open?: number) => ({ type: "artifact:list", artifacts: index, rooms, open: open ?? null });
	const indexWatch = await harness.watchDoc(ArtifactIndex, ctx);
	let seen: Map<number, { version: number; path?: string }> | undefined;
	indexWatch.start(async (call: any) => {
		if (call.kind !== "value") return;
		const items: ArtifactEntry[] = call.value?.items ?? [];
		if (seen) versionCommits(seen, items);
		seen = new Map(items.map((i) => [i.id, { version: i.version, path: i.path }]));
		index = items;
		rooms = call.value?.rooms ?? [];
		follow();
		for (const c of clients) write(c.res, listEvent(c.open));
	});
	onClothes((thread, clothes) => { for (const c of clients) write(c.res, { type: "artifact:clothes", thread, clothes }); });
	onMailChange((cid) => {
		const mail = pendingMail(cid, home);
		for (const c of clients) if (c.open === cid) write(c.res, { type: "artifact:mail", id: cid, pendingMail: mail });
	});
	// Tonight's panels (log_state "panels", panels.mjs before clothes) become garments at the top, once.
	for (const [thread, list] of stateEntries("panels")) {
		if (!Array.isArray(list) || !list.length) {
			stateDel("panels", thread);
			continue;
		}
		await root.commit(async (tx: any) => {
			for (const p of list) await dress(tx, Number(thread), { put: { where: "top", ...(p.kind === "artifact" ? { artifact: p.id } : p.kind === "cel" ? { cel: p.addr } : { view: p.name }), ...(p.title && { title: p.title }), ...(p.height && { height: p.height }) } });
		}, ctx);
		stateDel("panels", thread);
	}

	// An artifact as the view gets it: everything but the versions' sources, which come one at a time.
	// who: the version's writer as a label (writerText).
	const nameIn = (x: number | string) => nameOf({ root: root.id, rooms, items: index }, x);
	const meta = (id: number | string, doc: ArtifactDoc) => ({ id, title: doc.title, type: doc.type, language: doc.language, path: doc.path, readOnly: doc.readOnly, version: doc.version, versions: doc.versions.map(({ source: _, ...v }) => ({ ...v, who: writerText(v, nameIn) })) });

	// An open thread: its messages (the main chat's shape, by log.ts's toMessage), its run, its queue (inputs sent
	// while it was busy, by log.ts's queueOf), where its steps are, and its document, kept while a view has it open
	// and for a minute after.
	const threads = new Map<number, ThreadState>();
	const thread = async (id: number): Promise<ThreadState | undefined> => {
		let t = threads.get(id);
		if (t) return t.ready;
		const conv = await harness.conversation(id, ctx);
		if (!conv || !known(id) || id === root.id) return undefined;
		t = { id, conv, messages: [], lastEntry: 0, oldest: Infinity, moreEntries: false, live: { busy: false, text: "", thinking: "" }, queue: [], value: undefined, tools: new Map(), doc: undefined, runTask: undefined, stops: [], idle: undefined };
		threads.set(id, t);
		const send = (event: unknown) => {
			for (const c of clients) if (c.open === id) write(c.res, event);
		};
		const indexTool = (entry: any) => {
			// Where each tool call and its result are, for the step's view (log.ts's /api/tool/<id>).
			const model = entry.model?.[0];
			if (model?.role === "assistant") for (const c of model.content ?? []) c.type === "toolCall" && t.tools.set(c.id, { ...(t.tools.get(c.id) ?? {}), call: entry.id });
			else if (model?.role === "toolResult") t.tools.set(model.toolCallId, { ...(t.tools.get(model.toolCallId) ?? {}), result: entry.id });
		};
		const add = (entry: any) => {
			if (entry.id <= t.lastEntry) return undefined;
			t.lastEntry = entry.id;
			if (entry.id < t.oldest) t.oldest = entry.id;
			indexTool(entry);
			const m = toMessage(entry);
			if (m) t.messages.push(m);
			return m;
		};
		const after = async (from: number, until?: number): Promise<any[]> => {
			const out: any[] = [];
			let cursor: any;
			do {
				const page: any = await conv.entries({ minEntryId: from + 1, ...(until !== undefined && { maxEntryId: until }), order: "ascending" }, 500, cursor, ctx);
				out.push(...page.items);
				cursor = page.next;
			} while (cursor !== undefined);
			return out;
		};
		// Load older entries on demand (Show earlier) in descending pages so cold opens stay instant on long threads.
		t.loadOlder = async (wantAll = false) => {
			if (!t.moreEntries || !Number.isFinite(t.oldest)) return;
			const prepend: any[] = [];
			let cursor: any;
			do {
				const page: any = await conv.entries({ maxEntryId: t.oldest - 1, order: "descending" }, 400, cursor, ctx);
				if (!page.items.length) {
					t.moreEntries = false;
					break;
				}
				const batch = [...page.items].reverse();
				t.oldest = batch[0].id;
				t.moreEntries = page.next !== undefined;
				for (const e of batch) {
					indexTool(e);
					const m = toMessage(e);
					if (m) prepend.push(m);
				}
				cursor = wantAll ? page.next : undefined;
			} while (wantAll && cursor !== undefined);
			if (prepend.length) t.messages = [...prepend, ...t.messages].sort((a, b) => a.id - b.id);
		};
		t.ready = (async () => {
			const view = await conv.watch(ctx);
			// Tail-only initial load: 400 newest entries (~20-40 turns) instead of scanning thousands of historical entries.
			const tail = await conv.entries({ order: "descending" }, 400, undefined, ctx);
			t.moreEntries = tail.next !== undefined;
			for (const e of [...tail.items].reverse()) add(e);
			const update = async (value: any) => {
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
			view.start(async (call: any) => call.kind === "value" && (await update(call.value)));
			const live = await harness.watchDoc(LiveDoc, id, ctx);
			live?.start(async (call: any) => {
				if (call.kind !== "value") return;
				t.runTask = call.value?.run?.taskId;
				const block = call.value?.generation?.message?.content?.find((c: any) => c.type === "text");
				const next = { busy: call.value?.run !== undefined, text: block?.text ?? "", thinking: liveThinking(call.value) };
				if (next.busy !== t.live.busy || next.text !== t.live.text || next.thinking !== t.live.thinking) {
					send({ type: "artifact:live", id, ...next });
					onLive?.(id, next);
				}
				t.live = next;
			});
			const docWatch = await harness.watchDoc(Artifact, id, ctx);
			t.doc = docWatch?.value;
			docWatch?.start(async (call: any) => {
				if (call.kind !== "value" || call.retired) return;
				// A writer filled in later (a commit found after the write) changes no version, but is news too.
				const writers = (d: ArtifactDoc | undefined) => JSON.stringify(d?.versions?.map((v) => v.writer) ?? []);
				const changed = call.value?.version !== t.doc?.version || writers(call.value) !== writers(t.doc);
				t.doc = call.value;
				if (changed && t.doc) send({ type: "artifact:meta", id, artifact: meta(id, t.doc) });
			});
			t.stops = [view, live, docWatch].filter(Boolean);
			return t;
		})();
		t.ready.catch(() => threads.delete(id));
		return t.ready;
	};
	const release = (id: number) => {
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
	const setOpen = async (c: Client, open: number | undefined): Promise<void> => {
		if (c.open === open) return;
		const was = c.open;
		c.open = open;
		if (was !== undefined) release(was);
		write(c.res, listEvent(open));
		if (open === undefined) return;
		const t = await thread(open).catch(() => undefined);
		if (c.open !== open || !clients.has(c)) return;
		if (!t) { write(c.res, { type: "artifact:missing", id: open }); return; }
		clearTimeout(t.idle);
		const slice = recent(t.messages);
		write(c.res, { type: "artifact:reset", id: open, messages: slice.messages, more: slice.more || t.moreEntries, ...t.live, queue: t.queue, pendingMail: pendingMail(open, home) });
		if (t.doc) write(c.res, { type: "artifact:meta", id: open, artifact: meta(open, t.doc) });
	};
	// A stream joins (?view=<id>, and ?open=<artifact id> to start with one open); returns its leaving.
	const attach = (res: ServerResponse, url: URL) => {
		const c: Client = { res, view: url.searchParams.get("view") || undefined, open: undefined };
		clients.add(c);
		const open = idOf(url.searchParams.get("open") || undefined);
		if (typeof open !== "number") write(res, listEvent());
		else setOpen(c, open).catch((e) => console.log("artifacts: open failed", e));
		return () => {
			clients.delete(c);
			if (c.open !== undefined) release(c.open);
		};
	};

	const docOf = async (id: number | string): Promise<ArtifactDoc | undefined> => (index.some((i) => i.id === id) ? harness.snapshot(Artifact, id, ctx) : undefined);
	const frames = new Map<string, string | null>(); // id:n -> html, the newest 100
	const frameOf = async (id: number | string, n: number): Promise<string | null | undefined> => {
		const key = `${id}:${n}`;
		if (frames.has(key)) return frames.get(key);
		const doc = await docOf(id);
		const v = doc?.versions.find((x) => x.n === n);
		if (!v) return undefined;
		const html = (await renderer.frame(doc!.type, v.source)) ?? null;
		frames.set(key, html);
		if (frames.size > 100) {
			const firstKey = frames.keys().next().value;
			if (firstKey !== undefined) frames.delete(firstKey);
		}
		return html;
	};

	// The bundle, read once (and compressed by `send`, kept with it); the frame's opaque origin needs CORS for modules.
	const runtimeDir = join(dir, "web", "dist-runtime");
	const runtimeFiles = new Map<string, { data: Buffer }>();
	const MIME: Record<string, string> = { ".js": "text/javascript", ".css": "text/css" };

	const handle = async (req: IncomingMessage, res: ServerResponse, url: URL, { json, body, send }: HandleHelpers): Promise<boolean> => {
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
			// limited to what the file viewer may show (files.ts); the same path answers its artifact.
			const a = JSON.parse((await body(req)) || "{}");
			const { model } = await root.agent(ctx);
			try {
				let file: Awaited<ReturnType<typeof fileInfo>> | undefined;
				if (a.path) {
					const at = await locate(String(a.path), join(home, "media"));
					if ("error" in at) return res.writeHead(at.status, { "content-type": "text/plain" }).end(`${a.path}: ${at.error}`), true;
					file = await fileInfo(at.real);
				}
				return json(req, res, await root.commit((tx: any) => createIn(tx, { ...a, file, message: String(a.message ?? ""), from: "http", writer: httpWriter(req), model }), ctx)), true;
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(errMsg(e)), true;
			}
		}
		if (p === "/api/artifacts") return json(req, res, index), true;
		// A thread's clothes (clothes.ts): GET ?thread=ID; POST {thread, put | take} to update or take a garment off.
		if (p === "/api/clothes" && req.method === "GET") return json(req, res, prune((await harness.snapshot(Clothes, Number(url.searchParams.get("thread")) || root.id, ctx).catch(() => undefined)) ?? { garments: [] })), true;
		if (p === "/api/clothes" && req.method === "POST") {
			const a = JSON.parse((await body(req)) || "{}");
			try {
				const t = Number(a.thread) || root.id;
				const change = a.clear ? { clothes: { garments: [] } } : a.take ? { take: a.take } : a.put ? { put: a.put } : {};
				return json(req, res, told(t, await root.commit((tx: any) => dress(tx, t, change), ctx))), true;
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(errMsg(e)), true;
			}
		}
		if (p === "/api/rooms" && req.method === "GET") return json(req, res, { root: root.id, rooms, artifacts: index }), true;
		if (p === "/api/rooms" && req.method === "POST") {
			// Rooms without a model call, as the user: {action: room|rename|move|delete, id, room, title}, and
			// flag {from, text} (as if the thread `from` flagged it).
			const a = JSON.parse((await body(req)) || "{}");
			try {
				const id = idOf(a.id)!;
				if (a.action === "room") {
					const { model } = await root.agent(ctx);
					return json(req, res, await root.commit((tx: any) => roomCreateIn(tx, { title: a.title, room: a.room, model }), ctx)), true;
				}
				if (a.action === "rename") {
					if (!String(a.title ?? "").trim()) throw new Error("rename needs a title");
					return json(req, res, await root.commit((tx: any) => updateIn(tx, id, { title: a.title }), ctx)), true;
				}
				if (a.action === "delete") {
					const gone = await root.commit((tx: any) => deleteIn(tx, id), ctx);
					return gone ? json(req, res, gone) : res.writeHead(404).end(), true;
				}
				if (a.action === "flag") {
					const ix = await harness.snapshot(ArtifactIndex, ctx);
					return json(req, res, { to: await flagUp(ix, idOf(a.from)!, String(a.text ?? ""), (c) => harness.conversation(c, ctx), ctx, { todos: () => harness.snapshot(Todos, ix.root, ctx).then((d: any) => d?.items), todo: a.todo }) }), true;
				}
				if (a.action === "move") return json(req, res, { said: await root.commit((tx: any) => roomActIn(tx, "move", { id, room: a.room }), ctx) }), true;
				throw new Error(`no room action ${a.action}`);
			} catch (e) {
				return res.writeHead(400, { "content-type": "text/plain" }).end(errMsg(e)), true;
			}
		}
		if (p === "/api/artifacts/by-path" && req.method === "GET") {
			const raw = String(url.searchParams.get("path") ?? "").trim();
			if (!raw) return res.writeHead(400, { "content-type": "application/json" }).end('{"error":"missing path"}'), true;
			const target = normalize(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
			const item = index.find((i) => i.path && normalize(i.path) === target);
			if (!item) return res.writeHead(404, { "content-type": "application/json" }).end('{"error":"no artifact for path"}'), true;
			return json(req, res, { id: item.id, thread_id: item.id, title: item.title, type: item.type, version: item.version, path: item.path, home: item.home }), true;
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
			// or html artifact gets, for the files the file viewer may show (files.ts), rebuilt when the file changes.
			const at = await locate(String(url.searchParams.get("path") ?? ""), join(home, "media"));
			if ("error" in at) return res.writeHead(at.status, { "content-type": "text/plain" }).end(at.error), true;
			const type = /\.tsx$/i.test(at.real) ? "react" : /\.html?$/i.test(at.real) ? "html" : undefined;
			if (!type) return res.writeHead(415, { "content-type": "text/plain" }).end("only .tsx and .html embed"), true;
			const key = `${at.real}:${statSync(at.real).mtimeMs}`;
			if (!frames.has(key)) {
				frames.set(key, (await renderer.frame(type, await readFile(at.real, "utf8"))) ?? null);
				if (frames.size > 100) {
					const firstKey = frames.keys().next().value;
					if (firstKey !== undefined) frames.delete(firstKey);
				}
			}
			send(req, res, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }, Buffer.from(frames.get(key) ?? ""));
			return true;
		}
		if (p === "/api/artifacts/open" && req.method === "POST") {
			// What a view has open: {view, id} (id null for none). The view's stream then carries that thread.
			const { view, id: open } = JSON.parse((await body(req)) || "{}");
			const openId = open == null ? undefined : idOf(open);
			for (const c of clients) if (c.view && c.view === view) await setOpen(c, typeof openId === "number" ? openId : undefined);
			res.writeHead(204).end();
			return true;
		}
		const m = p.match(/^\/api\/artifacts\/([^/]+)(?:\/(\w+))?$/);
		if (!m) return false;
		const [, raw, what] = m;
		const id = idOf(decodeURIComponent(raw))!;
		if (!what && req.method === "POST") {
			// A new version without a model call: {source} or {edits: [{oldText, newText}]}, and an optional message.
			const a = JSON.parse((await body(req)) || "{}");
			if (!index.some((i) => i.id === id)) return res.writeHead(404).end(), true;
			try {
				const r = await root.commit((tx: any) => updateIn(tx, id, { ...a, message: String(a.message ?? ""), by: "http", writer: httpWriter(req) }), ctx);
				flagNotes(id, r);
				const { dropped: _, ...out } = r;
				return json(req, res, out), true;
			} catch (e) {
				const msg = errMsg(e);
				return res.writeHead(/^conflict/.test(msg) ? 409 : /^read-only/.test(msg) ? 403 : 400, { "content-type": "text/plain" }).end(msg), true;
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
			if (!doc || !v || !prev) return res.writeHead(404, { "content-type": "text/plain" }).end(`no version ${n} (with one before it) of artifact ${id}`), true;
			const d = droppedNotes(prev.source, v.source, notesGuard(doc.versions, n));
			if (!d) return json(req, res, { id, version: doc.version, same: true, why: `v${n} removed or changed none of the user's notes` }), true;
			const next = restoreNotes(doc.source, d.block, d.changes);
			if (next === doc.source) return json(req, res, { id, version: doc.version, same: true, why: "the notes are already back" }), true;
			try {
				const r = await root.commit((tx: any) => updateIn(tx, id, { source: next, base: doc.version, message: `restored the user's notes removed in v${n}`, by: "http", writer: httpWriter(req) }), ctx);
				const { dropped: _, ...out } = r;
				return json(req, res, out), true;
			} catch (e) {
				const msg = errMsg(e);
				return res.writeHead(/^conflict/.test(msg) ? 409 : 400, { "content-type": "text/plain" }).end(msg), true;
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
		if (what === "pdf" && (req.method === "GET" || req.method === "HEAD")) {
			// The newest markdown version as a PDF, printed on demand (pdf.ts); ?short=1 stops at the `## Agent notes` line,
			// ?download=1 makes it an attachment. Served through ref/files.ts serveFile for HEAD, 206 ranges, ETag/304 & streaming.
			const doc = await docOf(id);
			if (!doc) return res.writeHead(404).end(), true;
			if (doc.type !== "markdown") return res.writeHead(415, { "content-type": "text/plain" }).end("only markdown artifacts print to PDF"), true;
			const short = url.searchParams.get("short") === "1";
			try {
				const file = await artifactPdf({ home, dir, port: Number(process.env.REXCEL_PORT) || 4747, id, doc, short });
				const name = pdfName(doc.title, short);
				const how = url.searchParams.get("download") === "1" ? "attachment" : "inline";
				await serveFile(req, res, send, file, await stat(file), "application/pdf", "no-cache", null, undefined, {
					"content-disposition": `${how}; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
				});
			} catch (e) {
				res.writeHead(500, { "content-type": "text/plain" }).end(`Couldn't print the PDF: ${errMsg(e)}`);
			}
			return true;
		}
		if (what === "check") {
			// A file-backed artifact whose folder holds an executable `check` (e.g. a proof checker's playground) gets a
			// Check button: GET says whether it has one, POST runs it there (60 s) and returns {code, text}.
			const doc = await docOf(id);
			const script = doc?.path && join(dirname(doc.path), "check");
			const has = !!script && (() => { try { return (statSync(script).mode & 0o111) !== 0; } catch { return false; } })();
			if (req.method === "GET") return json(req, res, { has }), true;
			if (req.method !== "POST" || !has || !doc?.path || !script) return res.writeHead(404).end(), true;
			const r = await new Promise((done) => execFile(script, [], { cwd: dirname(doc.path!), timeout: 60_000, maxBuffer: 1 << 24 }, (e, out, err) => done({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, text: `${out}${err}`.trimEnd() })));
			return json(req, res, r), true;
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
			// The thread's raw durable view: every entry as stored (raw.ts). Read-only.
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			const out = conv && (await rawView(conv, ctx, url.searchParams).catch(() => undefined));
			return out ? json(req, res, out) : res.writeHead(404).end(), true;
		}
		if (what === "context") {
			// What fills the thread's context, live (context.ts). Read-only.
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			const out = conv && (await contextView(conv, ctx, { compactAt: COMPACT_AT, limit: CONTEXT_LIMIT, leanSections }).catch((e) => (console.log(`log: context ${id}: ${errMsg(e)}`), undefined)));
			return out ? json(req, res, out) : res.writeHead(404).end(), true;
		}
		if (what === "recent") {
			// ?n=2: the thread's newest said things, for a preview (hover or long-press on a tile), without opening it:
			// [{who, text, at}], oldest first; text only (the user's, the thread's, a third's), no tool output or events.
			const want = Math.min(Math.max(Number(url.searchParams.get("n")) || 2, 1), 10);
			const conv = known(id) && id !== root.id && (await harness.conversation(id, ctx).catch(() => undefined));
			if (!conv) return res.writeHead(404).end(), true;
			const out: { who: string; text: string; at: unknown }[] = [];
			let cursor: any;
			let seenCount = 0;
			do {
				const page: any = await conv.entries({ order: "descending" }, 50, cursor, ctx);
				for (const e of page.items) {
					const m = toMessage(e);
					const said = m && m.role !== "event" && String(m.text ?? "").trim();
					if (said) out.push({ who: m.role === "user" ? "User" : m.role === "third" ? (m.by ?? "someone") : "thread", text: said.slice(0, 400), at: m.at ?? e.at });
					if (out.length >= want) break;
				}
				seenCount += page.items.length;
				cursor = page.next;
			} while (cursor !== undefined && out.length < want && seenCount < 400);
			return json(req, res, out.reverse()), true;
		}
		if (what === "messages" && req.method === "GET") {
			const numId = typeof id === "number" ? id : undefined;
			const t = numId !== undefined && known(numId) ? await thread(numId).catch(() => undefined) : undefined;
			if (!t) return res.writeHead(404).end(), true;
			const before = Number(url.searchParams.get("before"));
			const all = url.searchParams.get("turns") === "all";
			const want = all ? Infinity : Number(url.searchParams.get("turns")) || initialTurns();
			if (all) await t.loadOlder?.(true);
			else {
				let end = before > 0 ? t.messages.findIndex((m: any) => m.id >= before) : t.messages.length;
				while (t.moreEntries && recent(t.messages.slice(0, end < 0 ? t.messages.length : end), want).more === false) {
					await t.loadOlder?.(false);
					end = before > 0 ? t.messages.findIndex((m: any) => m.id >= before) : t.messages.length;
				}
			}
			const end = before > 0 ? t.messages.findIndex((m: any) => m.id >= before) : t.messages.length;
			const older = t.messages.slice(0, end < 0 ? t.messages.length : end);
			const slice = recent(older, want);
			return json(req, res, { messages: slice.messages, more: slice.more || t.moreEntries, pendingMail: pendingMail(numId!, home) }), true;
		}
		if (what === "send" && req.method === "POST") {
			// {text, images?, replyTo?, via?}: replyTo is a message id in this thread; via "card" from a live block (log.ts userInput).
			const numId = typeof id === "number" ? id : undefined;
			const t = numId !== undefined && known(numId) ? await thread(numId).catch(() => undefined) : undefined;
			if (!t) return res.writeHead(404).end(), true;
			const sent = JSON.parse((await body(req)) || "{}");
			const draft = await input(req, sent, t.messages, numId);
			if (!draft) return res.writeHead(204).end(), true;
			const sub = await submitOnce(t.conv, draft, {
				scope: "artifact-send",
				sender: senderScope(req),
				nonce: sent.nonce,
				payload: { text: sent.text ?? "", replyTo: sent.replyTo ?? null, images: sent.images ?? [], via: sent.via ?? null },
				ctx,
			});
			release(numId!);
			res.writeHead(sub.status === "conflict" ? 409 : 204).end();
			return true;
		}
		if (what === "steer" && req.method === "POST") {
			// {id}: a queued follow-up joins the running work after its current tool round, which is cut short (as
			// log's /api/steer does; a streaming answer isn't cut here, the steer waits for it).
			const { id: item, nonce } = JSON.parse((await body(req)) || "{}");
			const numId = typeof id === "number" ? id : undefined;
			const t = numId !== undefined && known(numId) ? await thread(numId).catch(() => undefined) : undefined;
			if (!t) return res.writeHead(404).end(), true;
			const idemp = { scope: "artifact-steer", sender: senderScope(req), nonce, payload: { item }, ctx };
			const seenSub = await checkSubmitted(t.conv, idemp);
			if (seenSub === "conflict") return release(numId!), res.writeHead(409).end(), true;
			if (seenSub === "duplicate") return release(numId!), res.writeHead(204).end(), true;
			const queued = t.value && (t.value.docs["pi.inbox"]?.items ?? []).find((i: any) => i.id === item && i.mode === "followUp");
			if (!queued) return release(numId!), res.writeHead(404).end(), true;
			if ((await harness.abortSubmission(item, ctx, numId)) === "aborted") {
				const sub = await submitOnce(t.conv, { type: "input", content: queued.content, entry: queued.entry, whenBusy: "steer" }, idemp);
				if (sub.status === "conflict") return release(numId!), res.writeHead(409).end(), true;
				await interrupt(harness, await harness.snapshot(LiveDoc, numId, ctx).catch(() => undefined), () => false, ctx);
			}
			release(numId!);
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
	const setModel = async (model: unknown) => {
		for (const i of [...index, ...rooms.filter((r) => r.id !== root.id)]) {
			const conv = await harness.conversation(i.id, ctx).catch(() => undefined);
			if (conv) await conv.configure({ model }, ctx).catch((e: unknown) => console.error("artifact thread model:", i.id, errMsg(e)));
		}
	};
	// For log.ts: a step in an open thread (its conversation and entries), and a message of one.
	const toolWhere = (callId: string) => {
		for (const t of threads.values()) if (t.tools.has(callId)) return { conv: t.conv, ...t.tools.get(callId) };
	};
	const message = (mid: number) => {
		for (const t of threads.values()) {
			const m = t.messages.find((x) => x.id === mid);
			if (m) return m;
		}
	};
	// A thread's title (an artifact's or a room's), for POST /api/dispatch; undefined when there's no such thread.
	const title = (id: number) => (index.find((i) => i.id === id) ?? rooms.find((r) => r.id === id))?.title;
	// A thread's view messages (loaded if need be), for a todo's "Said about it" (todos.ts); [] when there is no such thread.
	const threadMessages = async (id: number) => (await thread(id).catch(() => undefined))?.messages ?? [];
	return { handle, attach, list: () => index, rooms: () => rooms, setModel, toolWhere, message, title, threadMessages };
};
