// What the user attaches in the view. An image is shrunk and re-encoded by the view first (longest side 2048px, which also
// drops its EXIF, location included) and POSTed to /api/upload; it lands in the media folder as <timestamp>-<name>,
// served at /media/<name>, and the input the model gets carries it as image content after its text. Any other file
// (a deck, a PDF, a zip, …) is kept as it is, under its own name, sanitized, and named to log by its path, for it to
// read with its tools; it never goes to the model as content.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// BRIEF-safegit-7: the log shell writes the media folder (~/.log/media, a mount of its own there: the folder itself
// can't be swapped, only what is in it). So a name the Mac reads there is opened O_NOFOLLOW and must be a regular file
// (a symlink planted there would otherwise hand the model any image on the Mac), and a file the Mac writes there is
// made O_EXCL (never through a planted symlink). Names here are flat (no "/"), so the last component is the only one.
export const readNoFollow = async (p, max = MAX_BYTES) => {
	const fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = await fh.stat();
		if (!st.isFile()) throw new Error(`${p} is not a regular file`);
		if (st.size > max) throw new Error(`${p} is too large`);
		return await fh.readFile();
	} finally {
		await fh.close();
	}
};
// A new file in the media folder: O_EXCL (a symlink or file already at the name refuses it).
export const writeNew = (p, data) => writeFile(p, data, { flag: "wx" });
const MAX_BYTES = 20 * 1024 * 1024;
const FILE_BYTES = 100 * 1024 * 1024;
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/heic": ".heic", "image/heif": ".heif" };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
// What the model takes as is; anything else (HEIC, when the browser couldn't decode it) is converted to JPEG here.
const MODEL_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MEDIA_NAME = /^\/media\/([^/]+)$/;
// A file name as the media folder keeps it: <timestamp>-<rand>-<base>.<ext>, word characters, dots and dashes only.
const fileName = (path) => {
	const s = path.split(/[\\/]/).pop() ?? "";
	const dot = s.lastIndexOf(".");
	const ext = dot > 0 ? s.slice(dot).toLowerCase().replace(/[^.\w]+/g, "").slice(0, 12) : "";
	return `${safeName(s, "file")}${ext.length > 1 ? ext : ""}`;
};

const safeName = (s, fallback = "image") =>
	(s || fallback)
		.replace(/\.[^.]*$/, "")
		.normalize("NFKD")
		.replace(/[^\w-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60) || fallback;

const raw = (req, limit = MAX_BYTES) =>
	new Promise((resolve, reject) => {
		const parts = [];
		let size = 0;
		req.on("data", (d) => {
			size += d.length;
			if (size > limit) {
				reject(new Error("too large"));
				req.destroy();
			} else parts.push(d);
		});
		req.on("end", () => resolve(Buffer.concat(parts)));
		req.on("error", reject);
	});

// Strips a JPEG's APP1 segments (EXIF and XMP, where a phone keeps the location).
export const stripExif = (buf) => {
	if (buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
	const keep = [buf.subarray(0, 2)];
	let i = 2;
	while (i + 4 <= buf.length && buf[i] === 0xff) {
		const marker = buf[i + 1];
		if (marker === 0xda) break; // start of scan: the rest is image data
		const len = buf.readUInt16BE(i + 2);
		if (marker !== 0xe1) keep.push(buf.subarray(i, i + 2 + len));
		i += 2 + len;
	}
	keep.push(buf.subarray(i));
	return Buffer.concat(keep);
};

// An image the browser couldn't decode (HEIC on a desktop browser) goes through sips, macOS's own converter: JPEG,
// longest side at most 2048px, then without its EXIF.
const toJpeg = async (file) => {
	const out = file.replace(/\.[^.]*$/, "") + ".jpg";
	// out is a new random name (handleUpload's stem): sips makes it; read back without following a link, then replaced
	// by a fresh O_EXCL file.
	await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "85", "-Z", "2048", file, "--out", out], { timeout: 30_000 });
	const jpeg = stripExif(await readNoFollow(out));
	await rm(out, { force: true });
	await writeNew(out, jpeg);
	if (out !== file) await rm(file, { force: true });
	return out;
};

// POST /api/upload: the body is the image or document, its type in content-type and its name in x-name. Answers { url, type }.
// With ?dryRun=1 it does everything but keep the file, so a test leaves nothing behind.
export async function handleUpload(req, res, url, { media, json }) {
	if (url.pathname !== "/api/upload" || req.method !== "POST") return false;
	const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
	let given = "";
	try {
		given = decodeURIComponent(String(req.headers["x-name"] ?? ""));
	} catch {}
	const image = !!EXT[type];
	let data;
	try {
		data = await raw(req, image ? MAX_BYTES : FILE_BYTES);
	} catch {
		res.writeHead(413).end("too large");
		return true;
	}
	if (!data.length) {
		res.writeHead(400).end("empty");
		return true;
	}
	const stem = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-`;
	const name = stem + (image ? safeName(given) + EXT[type] : fileName(given));
	let file = join(media, name);
	if (!image) {
		const kind = type || "application/octet-stream";
		if (url.searchParams.get("dryRun")) {
			json(req, res, { url: `/media/${name}`, type: kind, size: data.length, dryRun: true });
			return true;
		}
		await writeNew(file, data);
		json(req, res, { url: `/media/${name}`, type: kind, size: data.length });
		return true;
	}
	await writeNew(file, type === "image/jpeg" ? stripExif(data) : data);
	let mime = type;
	if (!MODEL_TYPES.has(type)) {
		try {
			file = await toJpeg(file);
			mime = "image/jpeg";
		} catch (e) {
			await rm(file, { force: true });
			res.writeHead(415).end(`could not convert ${type}: ${e.message}`);
			return true;
		}
	}
	const final = file.slice(media.length + 1);
	if (url.searchParams.get("dryRun")) {
		const size = (await readFile(file)).length;
		await rm(file, { force: true });
		json(req, res, { url: `/media/${final}`, type: mime, size, dryRun: true });
		return true;
	}
	json(req, res, { url: `/media/${final}`, type: mime });
	return true;
}

// The media URLs a send names, kept to images in the media folder that exist, in order, at most 10.
export async function imagesFor(list, media) {
	const out = [];
	for (const src of Array.isArray(list) ? list.slice(0, 10) : []) {
		const m = MEDIA_NAME.exec(String(src));
		if (!m) continue;
		let name;
		try {
			name = decodeURIComponent(m[1]);
		} catch {
			continue;
		}
		if (name.includes("/") || name.startsWith(".")) continue;
		const mimeType = MIME[name.slice(name.lastIndexOf(".")).toLowerCase()];
		if (!MODEL_TYPES.has(mimeType)) continue;
		try {
			const data = (await readNoFollow(join(media, name))).toString("base64");
			out.push({ src: `/media/${name}`, content: { type: "image", data, mimeType } });
		} catch {}
	}
	return out;
}

// The files a send names that are not images the model takes: media URLs that exist, as { src, path }, at most 10.
export async function filesFor(list, media) {
	const out = [];
	for (const src of Array.isArray(list) ? list.slice(0, 10) : []) {
		const m = MEDIA_NAME.exec(String(src));
		if (!m) continue;
		let name;
		try {
			name = decodeURIComponent(m[1]);
		} catch {
			continue;
		}
		if (name.includes("/") || name.startsWith(".") || MODEL_TYPES.has(MIME[name.slice(name.lastIndexOf(".")).toLowerCase()])) continue;
		const path = join(media, name);
		try {
			if ((await lstat(path)).isFile()) out.push({ src: `/media/${name}`, path });
		} catch {}
	}
	return out;
}

// What the model reads for attached files: their paths after the text, to open with its tools.
export const withFiles = (text, files) => (files.length ? `${text}\n\n[attached, read with your tools: ${files.map((d) => d.path).join(", ")}]` : text);

// The model's input: the stamped text, then each image. Plain text stays a string.
export const withImages = (text, images) => (images.length ? [{ type: "text", text }, ...images.map((i) => i.content)] : text);
