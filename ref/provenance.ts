// GET /api/library/provenance?path=... (alias /api/ref/provenance) — follow a Library source to its versioned file fingerprint, catalog provenance,
// citing artifacts (with versions), memory/decisions, threads and todos.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { placePath, roots as placeRoots } from "../server/places.ts";
import { secret } from "./files.ts";
import { makeMentions, type MentionRow } from "./mentions.ts";

export type ArtifactSummary = { id: number; title: string; version: number; path?: string; type?: string };
export type TodoSummary = { id: string; text: string; status: string; owner?: number | string; detail?: string; next?: string; outcome?: string };
export type RefProvenance = {
	path: string;
	stem: string;
	file: { size: number; mtime: number; sha256: string } | null;
	catalog: { key: string; section: string; text: string } | null;
	artifacts: { id: number; title: string; version: number; path?: string; count: number }[];
	memory: { topic: string; id: number; at: number; cites: number[]; isDecision: boolean }[];
	threads: MentionRow[];
	todos: { id: string; text: string; status: string; owner?: number | string }[];
};

const stripExt = (s: string): string => s.replace(/\.[^/.]+$/, "");
const GENERIC_STEMS = new Set(["readme", "index", "notes", "summary", "main", "changelog", "overview"]);
const deriveStem = (rel: string): string => {
	const parts = rel.split("/");
	const raw = stripExt(parts.at(-1) ?? "").replace(/-annotated$/i, "");
	return GENERIC_STEMS.has(raw.toLowerCase()) && parts.length >= 2 ? parts[parts.length - 2] : raw;
};
const cleanCatalogText = (raw: string): string => raw.trim().replace(/^—\s*/, "").trim();
const cleanSection = (raw: string): string => raw.trim().replace(/^#+\s*/, "").trim();
const countHits = (haystack: string, needle: string): number => {
	if (!needle) return 0;
	const low = haystack.toLowerCase();
	let n = 0;
	let i = 0;
	while ((i = low.indexOf(needle, i)) !== -1) {
		n++;
		i += needle.length;
	}
	return n;
};

const hashCache = new Map<string, string>();
const sha256Prefix = async (filePath: string, key: string): Promise<string> => {
	const hit = hashCache.get(key);
	if (hit) return hit;
	const h = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) h.update(chunk);
	const digest = h.digest("hex").slice(0, 12);
	hashCache.set(key, digest);
	if (hashCache.size > 500) hashCache.delete(hashCache.keys().next().value!);
	return digest;
};

function relativeRefPath(raw: string, home: string, refDir: string): string | null {
	if (!raw || raw.includes("\0")) return null;
	const expanded = raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
	const norm = normalize(expanded);
	const candidates = [...new Set([refDir, join(home, ".log-server", "library"), join(home, "Ref"), join(home, "Reference")])];
	for (const base of candidates) {
		const prefix = base.endsWith(sep) ? base : base + sep;
		if (!norm.startsWith(prefix)) continue;
		const rel = norm.slice(prefix.length).replace(/\\/g, "/");
		if (!rel || rel.startsWith("..") || rel.includes("/../")) return null;
		return rel;
	}
	return null;
}

const tildeOf = (dir: string, home: string): string =>
	dir === home ? "~" : dir.startsWith(home + sep) ? `~/${dir.slice(home.length + 1).replace(/\\/g, "/")}` : dir;

function lookupCatalog(dbPath: string, rel: string): RefProvenance["catalog"] {
	if (!dbPath || !existsSync(dbPath)) return null;
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const rows = db.prepare("SELECT key, value FROM log_state WHERE store = 'ref-catalog' AND key != ''").all() as Array<{ key: string; value: string }>;
		const relStem = stripExt(rel);
		const parts = rel.split("/");
		const folderKeys = new Set<string>();
		for (let i = 1; i < parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			folderKeys.add(p);
			folderKeys.add(`${p}/`);
		}
		let best: { rank: number; key: string; val: { section?: string; text?: string } } | null = null;
		for (const row of rows) {
			if (row.key.startsWith("#")) continue;
			const k = row.key.replace(/\/$/, "");
			let rank = 99;
			if (row.key === rel || k === rel) rank = 0;
			else if (stripExt(k) === relStem) rank = 1;
			else if (folderKeys.has(row.key) || folderKeys.has(k)) rank = 2;
			else continue;
			if (!best || rank < best.rank) {
				try {
					best = { rank, key: row.key, val: JSON.parse(row.value) };
				} catch {}
			}
		}
		if (!best) return null;
		return {
			key: best.key,
			section: cleanSection(String(best.val.section ?? "")),
			text: cleanCatalogText(String(best.val.text ?? "")),
		};
	} catch {
		return null;
	} finally {
		db.close();
	}
}

function lookupMemory(dbPath: string, needle: string): RefProvenance["memory"] {
	if (!dbPath || needle.length < 4 || !existsSync(dbPath)) return [];
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const rows = db
			.prepare(
				`SELECT m.id, m.topic, m.at, m.cites
				 FROM memory m
				 JOIN (SELECT topic, max(id) AS max_id FROM memory GROUP BY topic) latest
				   ON latest.topic = m.topic AND latest.max_id = m.id
				 WHERE m.deleted = 0 AND instr(lower(m.text), ?) > 0`,
			)
			.all(needle) as Array<{ id: number; topic: string; at: number; cites: string }>;
		return rows
			.map((r) => {
				let cites: number[] = [];
				try {
					const parsed = JSON.parse(r.cites);
					if (Array.isArray(parsed)) cites = parsed.map(Number).filter(Number.isFinite);
				} catch {}
				const isDecision = r.topic === "decisions" || r.topic.startsWith("decisions/");
				return { topic: r.topic, id: Number(r.id), at: Number(r.at), cites, isDecision };
			})
			.sort((a, b) => Number(b.isDecision) - Number(a.isDecision) || b.at - a.at)
			.slice(0, 25);
	} catch {
		return [];
	} finally {
		db.close();
	}
}

export function makeProvenance({
	dbPath,
	userHome = homedir(),
	refDir = placePath("library", userHome),
	allowedRoots,
	artifacts,
	readArtifact,
	mentions,
	allTodos,
}: {
	dbPath: string;
	userHome?: string;
	refDir?: string;
	allowedRoots?: string[];
	artifacts: () => ArtifactSummary[];
	readArtifact: (item: ArtifactSummary) => Promise<string | undefined>;
	mentions: (path: string) => Promise<MentionRow[] | undefined>;
	allTodos: () => Promise<TodoSummary[]>;
}) {
	const srcCache = new Map<number, { version: number; source: string }>();
	const respCache = new Map<string, { at: number; data: RefProvenance }>();
	let realRoots: string[] | undefined;

	const getRoots = async (): Promise<string[]> => {
		if (realRoots) return realRoots;
		const raw = allowedRoots ?? [refDir, ...placeRoots(userHome)];
		const resolved = await Promise.all(raw.map((r) => realpath(r).catch(() => undefined)));
		return (realRoots = [...new Set(resolved.filter((r): r is string => Boolean(r)))]);
	};

	const fileVersion = async (rel: string): Promise<RefProvenance["file"]> => {
		const target = join(refDir, rel);
		const real = await realpath(target).catch(() => undefined);
		if (!real || secret(real)) return null;
		const roots = await getRoots();
		if (!roots.some((r) => real === r || real.startsWith(r + sep))) return null;
		const st = await stat(real).catch(() => undefined);
		if (!st || !st.isFile()) return null;
		const sha256 = await sha256Prefix(real, `${real}:${st.mtimeMs}:${st.size}`).catch(() => "");
		return { size: st.size, mtime: st.mtimeMs, sha256 };
	};

	const scanArtifacts = async (needle: string): Promise<RefProvenance["artifacts"]> => {
		if (needle.length < 4) return [];
		const list = artifacts();
		const active = new Set<number>();
		const out: RefProvenance["artifacts"] = [];
		for (const item of list) {
			active.add(item.id);
			let cached = srcCache.get(item.id);
			if (!cached || cached.version !== item.version) {
				const source = await readArtifact(item).catch(() => undefined);
				if (typeof source !== "string") continue;
				cached = { version: item.version, source };
				srcCache.set(item.id, cached);
			}
			const count = countHits(cached.source, needle);
			if (count > 0) out.push({ id: item.id, title: item.title, version: item.version, ...(item.path && { path: item.path }), count });
		}
		for (const id of srcCache.keys()) if (!active.has(id)) srcCache.delete(id);
		return out.sort((a, b) => b.count - a.count || b.version - a.version).slice(0, 25);
	};

	const scanTodos = async (needle: string): Promise<RefProvenance["todos"]> => {
		if (needle.length < 4) return [];
		const list = await allTodos().catch(() => []);
		const rank = (s: string) => (s === "active" ? 0 : s === "pending" ? 1 : 2);
		return list
			.filter((t) => [t.text, t.detail, t.next, t.outcome].some((f) => typeof f === "string" && f.toLowerCase().includes(needle)))
			.sort((a, b) => rank(a.status) - rank(b.status))
			.slice(0, 25)
			.map(({ id, text, status, owner }) => ({ id, text, status, ...(owner !== undefined && { owner }) }));
	};

	return async (req: IncomingMessage, res: ServerResponse, url: URL, { json }: { json: (req: IncomingMessage, res: ServerResponse, v: unknown) => void }) => {
		if ((url.pathname !== "/api/library/provenance" && url.pathname !== "/api/ref/provenance") || req.method !== "GET") return false;
		const rawPath = url.searchParams.get("path");
		const rel = rawPath ? relativeRefPath(rawPath, userHome, refDir) : null;
		if (!rawPath || !rel) return res.writeHead(400).end("path"), true;

		const hit = respCache.get(rel);
		if (hit && Date.now() - hit.at < 30_000) return json(req, res, hit.data), true;

		const stem = deriveStem(rel);
		const needle = stem.toLowerCase();
		const [file, artHits, threadHits, todoHits] = await Promise.all([
			fileVersion(rel),
			scanArtifacts(needle),
			mentions(rawPath).catch(() => undefined),
			scanTodos(needle),
		]);
		if (res.destroyed) return true;
		const data: RefProvenance = {
			path: `${tildeOf(refDir, userHome)}/${rel}`,
			stem,
			file,
			catalog: lookupCatalog(dbPath, rel),
			artifacts: artHits,
			memory: lookupMemory(dbPath, needle),
			threads: threadHits ?? [],
			todos: todoHits,
		};
		respCache.set(rel, { at: Date.now(), data });
		if (respCache.size > 100) respCache.delete(respCache.keys().next().value!);
		json(req, res, data);
		return true;
	};
}

// Combined HTTP handler for GET /api/mentions and GET /api/library/provenance (/api/ref/provenance), sharing one mentions scanner & cache.
export function makeRefTrace(opts: {
	dbPath: string;
	userHome?: string;
	title: (id: number) => string | undefined;
	artifacts: () => ArtifactSummary[];
	readSnapshot: (id: number) => Promise<string | undefined>;
	allTodos: () => Promise<TodoSummary[]>;
}) {
	const mentions = makeMentions({ dbPath: opts.dbPath, title: opts.title });
	const provenance = makeProvenance({
		dbPath: opts.dbPath,
		userHome: opts.userHome,
		artifacts: opts.artifacts,
		readArtifact: (item) => (item.path ? readFile(item.path, "utf8").catch(() => opts.readSnapshot(item.id)) : opts.readSnapshot(item.id)),
		mentions: mentions.find,
		allTodos: opts.allTodos,
	});
	return async (req: IncomingMessage, res: ServerResponse, url: URL, ctx: { json: (req: IncomingMessage, res: ServerResponse, v: unknown) => void }) =>
		(await mentions(req, res, url, ctx)) || (await provenance(req, res, url, ctx));
}
