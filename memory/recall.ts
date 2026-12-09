// Recall (Memory reads otherwise barely happen): when the user
// writes in a thread, the few memory paragraphs and past messages of their that are nearest in meaning ride along with
// his message, as a small <recall> block with their sources (topic, entry id), so a thread meets what Memory holds
// without having to think of reading it. It goes into the message itself, not the system prompt, so the prompt cache
// holds. Local embeddings (nomic-embed-text v1.5 on llama.cpp, free), kept in <home>/recall.sqlite. A recall that
// can't finish in RECALL_MS adds nothing. Which threads get it: <home>/recall.json {"threads": [ids]} or "all".
// Every recall is measured in <home>/recall.jsonl (thread, entry, ms, hits) for the report.
import { TZ } from "../server/organs.ts";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { pinPaths } from "./pins.ts";

const PORT = 8092;
const LLAMA = "/opt/homebrew/bin/llama-server";
const MODEL = `${homedir()}/.cache/huggingface/hub/models--nomic-ai--nomic-embed-text-v1.5-GGUF/snapshots/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q8_0.gguf`;
const ARGS = ["-m", MODEL, "--embedding", "--pooling", "mean", "-np", "1", "-c", "2048", "-b", "2048", "-ub", "2048", "--port", String(PORT), "--host", "127.0.0.1"];
const RECALL_MS = 2500;
const IDLE = 30 * 60e3; // the server (about 250 MB) stops after 30 idle minutes; it starts again in about 0.2 s
const MIN_SCORE = { memory: 0.66, max: 0.68 }; // cosine floors; raised 12-05 after 30 real recalls: hits below these were mostly noise
const TOP = { memory: 3, max: 3 };
const CHARS = 280; // per hit

const url = `http://127.0.0.1:${PORT}`;
const healthy = () => fetch(`${url}/health`, { signal: AbortSignal.timeout(300) }).then((r) => r.ok, () => false);
let idleTimer, starting;
const server = async () => {
	clearTimeout(idleTimer);
	idleTimer = setTimeout(() => spawn("pkill", ["-f", `llama-server.*--port ${PORT}`]), IDLE);
	idleTimer.unref();
	if (await healthy()) return true;
	starting ??= (async () => {
		if (!existsSync(MODEL)) return false;
		spawn(LLAMA, ARGS, { detached: true, stdio: "ignore" }).unref();
		for (let i = 0; i < 50; i++) { if (await healthy()) return true; await new Promise((ok) => setTimeout(ok, 100)); }
		return false;
	})().finally(() => (starting = undefined));
	return starting;
};
const unit = (e) => { const s = Math.hypot(...e) || 1; return Float32Array.from(e, (x) => x / s); };
const embed = async (texts) => {
	const r = await (await fetch(`${url}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: texts }) })).json();
	if (!r.data) throw new Error(`embed: ${JSON.stringify(r).slice(0, 200)}`);
	return r.data.sort((a, b) => a.index - b.index).map((d) => unit(d.embedding));
};

// A topic's paragraphs: blocks between blank lines, each top-level bullet its own, under the nearest heading.
export const paragraphs = (text) => {
	const out = [];
	let head = "", cur = [];
	const flush = () => { const t = cur.join("\n").trim(); if (t.length > 40) out.push({ head, text: t }); cur = []; };
	for (const line of text.split("\n")) {
		if (/^#{1,6} /.test(line)) { flush(); head = line.replace(/^#+ /, ""); continue; }
		if (!line.trim() || /^[-*] /.test(line)) flush();
		if (line.trim()) cur.push(line);
	}
	flush();
	return out;
};

// Messages sent from the user's devices that aren't their words: relays from another agent ("[From Claude Code …", "Not the user
// speaking") and old handoffs. Their shared boilerplate made them recall each other.
const notMax = (t: string) => /^\[(From |Handoff)/.test(t.trim()) || /Not the user speaking/.test(t.slice(0, 300));

export function openRecall({ dbPath, home }) {
	const store = new DatabaseSync(`${home}/recall.sqlite`);
	store.exec(`CREATE TABLE IF NOT EXISTS vecs (key TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, thread INTEGER, at INTEGER, text TEXT NOT NULL, v BLOB NOT NULL)`);
	const log = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
	const mem = new Map(); // key → { kind, ref, thread, at, text, v } (all of it in RAM: a few MB)
	store.exec("DELETE FROM vecs WHERE kind = 'max' AND (text LIKE '[From %' OR text LIKE '[Handoff%' OR substr(text, 1, 300) LIKE '%Not the user speaking%')");
	for (const r of store.prepare("SELECT * FROM vecs").all()) mem.set(r.key, { ...r, v: new Float32Array(new Uint8Array(r.v).buffer) });
	const put = store.prepare("INSERT OR REPLACE INTO vecs (key, kind, ref, thread, at, text, v) VALUES (?, ?, ?, ?, ?, ?, ?)");
	const del = store.prepare("DELETE FROM vecs WHERE key = ?");
	const add = async (items, prefix) => {
		for (let i = 0; i < items.length; i += 32) {
			const batch = items.slice(i, i + 32);
			const vs = await embed(batch.map((x) => prefix + x.text.slice(0, 1500)));
			batch.forEach((x, j) => { put.run(x.key, x.kind, x.ref, x.thread ?? null, x.at ?? null, x.text, Buffer.from(vs[j].buffer)); mem.set(x.key, { ...x, v: vs[j] }); });
		}
	};

	// Bring the index up to date: live, unpinned topics by paragraph; the user's own messages (four words or more).
	let lastMemory = -1, lastEntry = Math.max(0, ...[...mem.values()].filter((x) => x.kind === "max").map((x) => Number(x.ref.slice(1))));
	// One at a time: a second caller waits for the running one.
	let refreshing;
	const refresh = () => (refreshing ??= update().finally(() => (refreshing = undefined)));
	const update = async () => {
		if (!(await server())) throw new Error("embedding server down");
		const top = log.prepare("SELECT max(id) m FROM memory").get().m ?? 0;
		const pins = pinPaths(home).join("|");
		if (`${top}|${pins}` !== lastMemory) {
			const pinned = new Set(pinPaths(home).map((p) => p.replace(/\.md$/, "")));
			const want = new Map();
			for (const t of log.prepare(`SELECT m.id, m.topic, m.text FROM memory m WHERE m.id = (SELECT max(n.id) FROM memory n WHERE n.topic = m.topic) AND m.deleted = 0`).all()) {
				if (pinned.has(t.topic)) continue;
				for (const p of paragraphs(String(t.text))) {
					const text = p.head ? `${p.head}: ${p.text}` : p.text;
					want.set("m:" + createHash("sha1").update(t.topic + "\n" + text).digest("hex"), { kind: "memory", ref: t.topic, text });
				}
			}
			for (const [k, x] of mem) if (x.kind === "memory" && !want.has(k)) { del.run(k); mem.delete(k); }
			await add([...want].filter(([k]) => !mem.has(k)).map(([key, x]) => ({ key, ...x })), "search_document: ");
			lastMemory = `${top}|${pins}`;
		}
		const rows = log
			.prepare(`SELECT id, conversation_id c, json_extract(record,'$.data.text') t, json_extract(record,'$.data.at') at FROM entries
				WHERE id > ? AND json_extract(record,'$.kind') = 'log.user' ORDER BY id LIMIT 2000`)
			.all(lastEntry);
		const items = rows
			.filter((r) => typeof r.t === "string" && r.t.trim().split(/\s+/).length >= 4 && !notMax(r.t))
			.map((r) => ({ key: `u:${r.id}`, kind: "max", ref: `e${r.id}`, thread: r.c, at: r.at, text: r.t.trim() }));
		await add(items, "search_document: ");
		if (rows.length) lastEntry = rows.at(-1).id;
	};

	const threads = () => {
		try { const j = JSON.parse(readFileSync(`${home}/recall.json`, "utf8")); return j.threads === "all" ? "all" : new Set((j.threads ?? []).map(Number)); } catch { return new Set(); }
	};
	const lastCompaction = (thread) =>
		log.prepare(`SELECT max(id) m FROM entries WHERE conversation_id = ? AND json_extract(record,'$.kind') = 'pi.compaction'`).get(thread)?.m ?? 0;
	const day = (at) => (at ? new Date(at).toLocaleDateString("en-CA", { timeZone: TZ }).slice(5) : "");
	const clip = (s) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > CHARS ? t.slice(0, CHARS - 1) + "…" : t; };

	const search = async (text, thread) => {
		await refresh();
		const [q] = await embed(["search_query: " + text.slice(0, 2000)]);
		const since = lastCompaction(thread); // what this thread still holds verbatim is not recalled
		const scored = [];
		for (const x of mem.values()) {
			if (x.kind === "max" && x.thread === thread && Number(x.ref.slice(1)) > since) continue;
			if (x.kind === "max" && x.text.trim() === text.trim()) continue;
			let s = 0;
			for (let i = 0; i < q.length; i++) s += q[i] * x.v[i];
			if (s >= MIN_SCORE[x.kind]) scored.push({ ...x, s });
		}
		scored.sort((a, b) => b.s - a.s);
		const pick = (kind) => { const seen = new Set(); return scored.filter((x) => x.kind === kind && !seen.has(x.text) && seen.add(x.text)).slice(0, TOP[kind]); };
		return [...pick("memory"), ...pick("max")];
	};

	// The <recall> block for the user's message text in thread (empty when off, short, slow or nothing is near).
	const recall = async (text, thread) => {
		const t0 = Date.now();
		thread = Number(thread);
		const on = threads();
		if (!(on === "all" || on.has(thread)) || typeof text !== "string" || text.trim().split(/\s+/).length < 4) return "";
		let hits = [], error;
		try {
			hits = await Promise.race([
				(async () => ((await server()) ? search(text, thread) : []))(),
				new Promise((ok) => setTimeout(() => ok(null), RECALL_MS)),
			]);
			if (hits === null) { error = "timeout"; hits = []; }
		} catch (e) { error = e.message; }
		try { appendFileSync(`${home}/recall.jsonl`, JSON.stringify({ at: t0, thread, ms: Date.now() - t0, ...(error && { error }), hits: hits.map((h) => ({ ref: h.ref, s: +h.s.toFixed(3), text: h.text.slice(0, 80) })) }) + "\n"); } catch {}
		if (!hits.length) return "";
		const lines = hits.map((h) =>
			h.kind === "memory" ? `- memory ${h.ref}: ${clip(h.text)}` : `- the user, ${h.ref} (${day(h.at)}, thread ${h.thread}): "${clip(h.text)}"`,
		);
		return `\n\n<recall>\nFrom Memory and the user's past messages, nearest in meaning to this message (found automatically, may be off; open the source before relying on it):\n${lines.join("\n")}\n</recall>`;
	};
	// A first index in the background, so the first recall doesn't wait for it.
	setTimeout(() => refresh().catch((e) => console.log("log: recall index", e.message)), 5000).unref?.();
	return { recall, search, refresh };
}

// Appends text to a message's content (a string, or parts with a first text part).
export const withRecall = (content, extra) => {
	if (!extra) return content;
	if (typeof content === "string") return content + extra;
	const i = content.findIndex((c) => c.type === "text");
	return i < 0 ? [{ type: "text", text: extra.trim() }, ...content] : content.map((c, j) => (j === i ? { ...c, text: c.text + extra } : c));
};
