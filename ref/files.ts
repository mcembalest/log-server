// Read-only file viewing for the log view: GET /api/file?path=… (the bytes, or ?meta=1 for what the viewer needs to
// show it) and GET /api/dir?path=… (a folder as a list). Only under a few roots, real paths only (no ../ or symlink
// way out), and never a secret, wherever it sits. Also serves /media/<name>, the files log shows in the chat.
import { constants, createReadStream, type Stats } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { cachedPdfTail } from "../artifacts/pdftail.ts";
import { COMPRESSIBLE } from "../server/http.ts";
import { resolvePlaceAlias, roots as placeRoots } from "../server/places.ts";

const home = homedir();
const ROOTS = placeRoots(home); // places.ts: .log, Ref, Artifacts, Code
let realRoots: string[] | undefined;
const roots = async (): Promise<string[]> =>
	(realRoots ??= (await Promise.all(ROOTS.map((r) => realpath(r).catch(() => undefined)))).filter((r): r is string => Boolean(r)));

// Secrets are refused anywhere, by name or by any folder on the way to them.
const SECRET_NAME = /^(auth\.json|\.env.*|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|.*keychain.*|.*\.sqlite.*|\.netrc|\.npmrc|credentials(\.json)?|api-token)$/i;
const SECRET_DIR = /^(\.wrangler|\.ssh|\.pi|\.gnupg|\.aws|.*keychain.*)$/i;
export const secret = (path: string) => {
	const parts = path.split(sep).filter(Boolean);
	return SECRET_NAME.test(parts.at(-1) ?? "") || parts.slice(0, -1).some((p) => SECRET_DIR.test(p) || /^\.env/i.test(p));
};

const TEXT = "text/plain; charset=utf-8";
// By extension: [content type, how the viewer shows it]. Anything else is sniffed: text unless it has NUL bytes.
const KINDS: Record<string, [string, string]> = {
	".md": ["text/markdown; charset=utf-8", "markdown"],
	".markdown": ["text/markdown; charset=utf-8", "markdown"],
	".json": ["application/json; charset=utf-8", "json"],
	".jsonl": [TEXT, "code"],
	".csv": ["text/csv; charset=utf-8", "csv"],
	".tsv": ["text/tab-separated-values; charset=utf-8", "tsv"],
	".txt": [TEXT, "text"],
	".log": [TEXT, "text"],
	".pdf": ["application/pdf", "pdf"],
	".png": ["image/png", "image"],
	".jpg": ["image/jpeg", "image"],
	".jpeg": ["image/jpeg", "image"],
	".gif": ["image/gif", "image"],
	".webp": ["image/webp", "image"],
	".avif": ["image/avif", "image"],
	".svg": ["image/svg+xml", "image"],
	".ico": ["image/x-icon", "image"],
	".mp4": ["video/mp4", "video"],
	".m4v": ["video/x-m4v", "video"],
	".mov": ["video/quicktime", "video"],
	".webm": ["video/webm", "video"],
	".mp3": ["audio/mpeg", "binary"],
	".m4a": ["audio/mp4", "binary"],
	".wav": ["audio/wav", "binary"],
	".zip": ["application/zip", "binary"],
	".gz": ["application/gzip", "binary"],
	".wasm": ["application/wasm", "binary"],
	".woff2": ["font/woff2", "binary"],
};
// Shown as highlighted code; served as plain text, so HTML or script never runs from this origin.
const CODE = new Set(
	".js .mjs .cjs .jsx .ts .tsx .mts .lua .py .rb .go .rs .c .h .cc .cpp .hpp .java .kt .swift .m .sh .bash .zsh .fish .css .scss .html .htm .xml .yaml .yml .toml .ini .conf .sql .graphql .diff .patch .tex .bib .r .jl .ex .exs .zig .vue .svelte .dockerfile .make .mk .nix .el .vim .astro .proto .cfg .plist .lock .gitignore .env.example".split(" "),
);

// src: a path, or a FileHandle already open (the /media route), read at position 0.
const sniff = async (path: string, size: number, src: string | FileHandle = path) => {
	if (!size) return false;
	const fh = typeof src === "string" ? await open(src, "r") : src;
	try {
		const buf = Buffer.alloc(Math.min(size, 8192));
		await fh.read(buf, 0, buf.length, 0);
		return buf.includes(0);
	} finally {
		if (fh !== src) await fh.close();
	}
};

// A file in the media folder, which the log shell writes (its own mount there: the folder itself
// can't be swapped). Opened without following a symlink anywhere: every folder on the way lstat()ed a real folder, the
// file O_NOFOLLOW and a regular file, then the folders and the file checked again (same dev/ino), so a swap while it
// was opened is caught. The response is served from this handle, not by path. A FileHandle, or undefined.
const openMedia = async (media: string, name: string): Promise<FileHandle | undefined> => {
	const parts = name.split("/");
	const ids = async () => {
		const out: string[] = [];
		for (let i = 1; i < parts.length; i++) {
			const st = await lstat(join(media, ...parts.slice(0, i)));
			if (!st.isDirectory()) return undefined;
			out.push(`${st.dev}:${st.ino}`);
		}
		return out.join(" ");
	};
	try {
		const before = await ids();
		if (before === undefined) return undefined;
		const fh = await open(join(media, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const st = await fh.stat();
			const at = await lstat(join(media, name));
			if (st.isFile() && at.dev === st.dev && at.ino === st.ino && (await ids()) === before) return fh;
		} catch {}
		await fh.close();
	} catch {}
	return undefined;
};

const describe = async (path: string, st: Stats, src?: string | FileHandle) => {
	const ext = extname(path).toLowerCase();
	const known = KINDS[ext];
	if (known) return { type: known[0], kind: known[1] };
	if (CODE.has(ext) || CODE.has(basename(path).toLowerCase()) || /^(makefile|dockerfile|readme|license)$/i.test(basename(path)))
		return { type: TEXT, kind: CODE.has(ext) ? "code" : "text" };
	return (await sniff(path, st.size, src)) ? { type: "application/octet-stream", kind: "binary" } : { type: TEXT, kind: "text" };
};

// "~/x", an absolute path, or "/media/<name>" (the chat's media folder). Answers the real path, or why not.
export const locate = async (raw: string | null, media: string): Promise<{ status: number; error: string; path?: string } | { real: string; path: string; root: string }> => {
	if (!raw) return { status: 400, error: "no path" };
	let path = raw.trim();
	// ../ is refused outright, before anything resolves it away.
	if (path.split(/[\\/]/).includes("..")) return { status: 403, error: "not viewable" };
	if (/^\/media\/[^/]+(\/[^/]+)*$/.test(path)) path = join(media, path.slice(7));
	else if (path === "~" || path.startsWith("~/")) path = join(home, path.slice(1));
	if (!isAbsolute(path)) return { status: 400, error: "not an absolute path" };
	path = resolve(path);
	if (secret(path)) return { status: 403, error: "not viewable", path };
	let real: string;
	try {
		real = await realpath(path);
	} catch {
		const aliased = resolvePlaceAlias(path, home);
		if (!aliased || secret(aliased)) return { status: 404, error: "not found", path };
		try {
			real = await realpath(aliased);
			path = aliased;
		} catch {
			return { status: 404, error: "not found", path };
		}
	}
	const under = (await roots()).filter((r) => real === r || real.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0];
	if (!under || secret(real)) return { status: 403, error: "not viewable", path };
	// Show it by the path that was asked for when that is itself under a root (a symlink inside a root is fine).
	const shown = ROOTS.some((r) => path === r || path.startsWith(r + sep)) ? path : real;
	const matchedRoot = ROOTS.filter((r) => shown === r || shown.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0];
	return { real, path: shown, root: matchedRoot ?? under };
};

const tilde = (p: string) => (p === home ? "~" : p.startsWith(home + sep) ? "~" + p.slice(home.length) : p);

const sendJson = (res: any, status: number, value: unknown) => {
	const data = Buffer.from(JSON.stringify(value));
	res.writeHead(status, { "content-type": "application/json", "content-length": data.length, "cache-control": "no-cache" }).end(data);
};

// "bytes=a-b", "bytes=a-", "bytes=-n" → [start, end] inclusive, or undefined when absent, or null when unsatisfiable.
// When openMax is set, open-ended "bytes=a-" ranges cap at openMax bytes so mobile/tailnet video seeks don't pump tens
// of megabytes before abort and browsers can cache each completed 206 chunk.
const range = (header: string | undefined, size: number, openMax?: number): [number, number] | null | undefined => {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
	if (!m) return undefined;
	let start: number, end: number;
	if (m[1] === "") {
		if (m[2] === "") return null;
		start = Math.max(0, size - Number(m[2]));
		end = size - 1;
	} else {
		start = Number(m[1]);
		if (m[2] === "") end = openMax ? Math.min(size - 1, start + openMax - 1) : size - 1;
		else end = Math.min(Number(m[2]), size - 1);
	}
	return start > end || start >= size ? null : [start, end];
};

// Files up to this size go out whole (and compressed); bigger ones by range, and the viewer pages through text.
const WHOLE = 2 * 1024 * 1024;
// Open-ended video Range responses cap at 2 MiB (~7 s of 2.2 Mbps video): caps wasted tailnet bytes on pause/seek and
// lets browsers commit completed 206 chunks to HTTP cache instead of discarding aborted streams.
export const MAX_OPEN_VIDEO_RANGE = 2 * 1024 * 1024;

// Strong ETag from size + mtime (+ optional virtual tail length so ?reader=1 never collides with raw bytes).
const etagOf = (st: Stats, tail: Buffer | null) =>
	`"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}${tail ? `-${tail.length.toString(16)}` : ""}"`;

const etagMatches = (header: string, etag: string): boolean => {
	const trimmed = header.trim();
	if (trimmed === "*") return true;
	return trimmed.split(",").some((part) => part.trim().replace(/^W\//, "") === etag);
};

// tail: bytes served after the file's own (a PDF's page dictionaries, for the reader; see pdftail.ts).
// Returns true when it attached a read stream to `real` (which then owns closing an open FileHandle via `onClose`).
export const serveFile = async (
	req: any,
	res: any,
	send: any,
	real: string | FileHandle,
	st: Stats,
	type: string,
	cache: string,
	tail: Buffer | null = null,
	onClose?: () => void,
	extraHeaders?: Record<string, string>,
) => {
	const etag = etagOf(st, tail);
	const lastModified = st.mtime.toUTCString();
	const headers: Record<string, string> = {
		"content-type": type,
		"accept-ranges": "bytes",
		etag,
		"last-modified": lastModified,
		"cache-control": cache,
		"x-content-type-options": "nosniff",
		...extraHeaders,
	};
	// Nothing served here runs: an SVG opened on its own can't script this origin. (A PDF keeps the browser's own
	// viewer, which a sandbox would block. Video and audio opened on their own become the browser's media document,
	// which loads the file as a subresource: default-src 'none' with no media-src, or a sandbox, stops it playing its
	// own bytes, so they get media-src 'self' and no sandbox. Still nothing that can script: no script-src.)
	if (/^(video|audio)\//.test(type)) headers["content-security-policy"] = "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'";
	else if (type !== "application/pdf") headers["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
	const size = st.size + (tail?.length ?? 0);
	const head = req.method === "HEAD";
	const reqHeaders = req.headers ?? {};

	// Conditional GET/HEAD (without Range): answer 304 without reading or streaming any bytes.
	if (!reqHeaders.range) {
		const inm = typeof reqHeaders["if-none-match"] === "string" ? reqHeaders["if-none-match"] : "";
		if (inm) {
			if (etagMatches(inm, etag)) {
				res.writeHead(304, { etag, "last-modified": lastModified, "cache-control": cache }).end();
				return false;
			}
		} else if (typeof reqHeaders["if-modified-since"] === "string") {
			const ims = Date.parse(reqHeaders["if-modified-since"]);
			if (Number.isFinite(ims) && Math.floor(st.mtimeMs / 1000) * 1000 <= ims) {
				res.writeHead(304, { etag, "last-modified": lastModified, "cache-control": cache }).end();
				return false;
			}
		}
	}

	// Bytes start..end (inclusive) of the file followed by its tail.
	// real: a path, or an open FileHandle (the /media route), read by position, closed when the stream ends.
	const stream = (o: { start: number; end: number }) => {
		const file = typeof real === "string" ? createReadStream(real, o) : createReadStream("", { ...o, fd: real, autoClose: false });
		if (onClose) {
			file.once("close", onClose);
			file.once("error", onClose);
		}
		res.once("close", () => file.destroy());
		if (res.destroyed) {
			file.destroy();
			onClose?.();
		}
		return file;
	};
	const body = (start: number, end: number) => {
		if (!tail || end < st.size) {
			stream({ start, end }).pipe(res);
			return true;
		}
		const piece = tail.subarray(Math.max(0, start - st.size), end - st.size + 1);
		if (start >= st.size) {
			res.end(piece);
			return false;
		}
		const file = stream({ start, end: st.size - 1 });
		file.pipe(res, { end: false });
		file.on("end", () => res.end(piece));
		return true;
	};
	// If-Range: honor Range only when the validator matches; otherwise fall through to a full 200.
	const ifRange = typeof reqHeaders["if-range"] === "string" ? reqHeaders["if-range"].trim() : "";
	const rangeAllowed = !ifRange || ifRange === etag || ifRange === lastModified;
	const isDownload = Boolean(res.getHeader?.("content-disposition") || extraHeaders?.["content-disposition"]);
	const openMax = /^video\//.test(type) && !isDownload ? MAX_OPEN_VIDEO_RANGE : undefined;
	const r = rangeAllowed ? range(reqHeaders.range, size, openMax) : undefined;
	if (r === null) return res.writeHead(416, { "content-range": `bytes */${size}` }).end(), false;
	if (r) {
		const [start, end] = r;
		res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
		if (head) return res.end(), false;
		return body(start, end);
	}
	if (head || size === 0) {
		res.writeHead(200, { ...headers, "content-length": size }).end();
		return false;
	}
	const whole = async () => (typeof real === "string" ? readFile(real) : real.readFile());
	if (size <= WHOLE && COMPRESSIBLE.test(type)) {
		const data = await whole();
		onClose?.();
		send(req, res, headers, tail ? Buffer.concat([data, tail]) : data);
		return false;
	}
	res.writeHead(200, { ...headers, "content-length": size });
	return body(0, size - 1);
};

// Answers true when it handled the request.
// Types a browser renders as active content when opened on their own (html and xml are served as text/plain here).
const ACTIVE_TYPES = new Set(["application/pdf", "image/svg+xml"]);
export async function handleFiles(req: any, res: any, url: URL, { media, send, pageOnEmbed }: { media: string; send: any; pageOnEmbed?: (req: any, res: any) => boolean }) {
	const p = url.pathname;
	if (p === "/api/file" || p === "/api/dir") {
		const at = await locate(url.searchParams.get("path"), media);
		if ("error" in at) return sendJson(res, at.status, { error: at.error, path: at.path && tilde(at.path) }), true;
		const st = await stat(at.real);
		const base = { path: tilde(at.path), name: basename(at.path) || at.path, root: tilde(at.root), size: st.size, mtime: st.mtimeMs };
		if (st.isDirectory()) {
			if (p === "/api/file" && !url.searchParams.has("meta")) return sendJson(res, 400, { error: "a folder", ...base }), true;
			if (p === "/api/file") return sendJson(res, 200, { ...base, kind: "dir" }), true;
			const entries: { name: string; dir: boolean; size?: number; mtime: number; denied?: true }[] = [];
			for (const d of await readdir(at.real, { withFileTypes: true })) {
				if (d.name === ".DS_Store") continue;
				const full = join(at.real, d.name);
				let s: Stats;
				try {
					s = await stat(full);
				} catch {
					continue; // a broken link
				}
				const dir = s.isDirectory();
				entries.push({ name: d.name, dir, size: dir ? undefined : s.size, mtime: s.mtimeMs, denied: secret(join(at.path, d.name)) || undefined });
			}
			entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
			return sendJson(res, 200, { ...base, kind: "dir", entries }), true;
		}
		if (p === "/api/dir") return sendJson(res, 400, { error: "not a folder", ...base }), true;
		const { type, kind } = await describe(at.real, st);
		if (url.searchParams.has("meta")) return sendJson(res, 200, { ...base, kind, type }), true;
		// The main port: a PDF or SVG (by the type served, whatever the name) that a browser would render as a page goes
		// to the embed origin (origin.ts embedFile; log.ts passes pageOnEmbed on the main port only).
		if (pageOnEmbed && ACTIVE_TYPES.has(type) && pageOnEmbed(req, res)) return true;
		// The reader (?reader=1) gets a PDF's page dictionaries again at its end; a download gets the file as it is.
		const tail = kind === "pdf" && url.searchParams.has("reader") ? await cachedPdfTail(at.real, st) : null;
		// ?download=1: saved, not shown (the reader's Download button; iOS offers Save to Files).
		if (url.searchParams.has("download")) res.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(basename(at.path))}`);
		// Versioned viewer URLs (?v=<mtime>-<size>) that match disk stat are immutable for this file version, so repeated
		// opens and range fetches hit browser cache instead of re-downloading over the tailnet; stale or unversioned URLs
		// stay no-cache.
		const fileVer = `${Math.floor(st.mtimeMs)}-${st.size}`;
		const cache = url.searchParams.get("v") === fileVer ? "private, max-age=86400, immutable" : "no-cache";
		await serveFile(req, res, send, at.real, st, type, cache, tail);
		return true;
	}
	if (p.startsWith("/media/")) {
		// Plain names only, optionally in subfolders (night/x.svg): no dot files, nothing that climbs out of the folder.
		let name: string;
		try {
			name = decodeURIComponent(p.slice("/media/".length));
		} catch {
			return res.writeHead(400).end(), true;
		}
		const parts = name.split("/");
		if (!parts.every((s) => /^\w[\w .-]*$/.test(s)) || parts.some((s) => secret(s))) return res.writeHead(404).end(), true;
		const fh = await openMedia(media, name);
		if (!fh) return res.writeHead(404).end(), true;
		let closed = false;
		const close = () => closed || ((closed = true), fh.close().catch(() => {}));
		if (res.destroyed || res.writableEnded) return close(), true;
		res.once("close", close);
		res.once("finish", close);
		let streamed = false;
		try {
			const st = await fh.stat();
			const { type, kind } = await describe(join(media, name), st, fh);
			if (res.destroyed || res.writableEnded) return true;
			// An image keeps its name, so a week is safe; a note may be rewritten.
			streamed = await serveFile(req, res, send, fh, st, type, kind === "image" ? "public, max-age=604800" : "no-cache", undefined, close);
		} finally {
			if (!streamed) close();
		}
		return true;
	}
	return false;
}
