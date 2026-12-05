import { accessSync, chmodSync, constants, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";

// ---- File-backed artifacts ----
// An artifact can be a file: each version is written to it (temp file + rename, keeping its mode), and a change made
// on disk from outside becomes a version labelled "edited outside" (startArtifacts watches the files). One artifact
// per file. A file the server can't write (or whose folder it can't write, for the rename) opens read-only; binaries
// are refused. The server never commits to git.
export const OUTSIDE = "edited outside";
export const BINARY = /\.(pdf|png|jpe?g|gif|webp|heic|bmp|ico|tiff?|zip|gz|tgz|bz2|xz|7z|tar|dmg|mp[34]|m4a|wav|mov|mkv|avi|woff2?|ttf|otf|sqlite|db|epub|docx?|xlsx?|pptx?|key|pages|numbers|wasm|o|a|dylib|so|exe|bin|jar|class|pyc)$/i;
const FILE_TYPE = { md: "markdown", markdown: "markdown", html: "html", htm: "html", svg: "svg", tsx: "react", jsx: "react" };
const fileType = (path) => {
	const ext = extname(path).slice(1).toLowerCase();
	return FILE_TYPE[ext] ? { type: FILE_TYPE[ext] } : { type: "code", language: ext || "txt" };
};
export const writable = (path) => {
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
export const writeThrough = (path, source) => {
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
export let ingestSoon = () => {};
export const setIngestSoon = (f) => (ingestSoon = f);
