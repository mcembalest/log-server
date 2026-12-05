// A PDF's page dictionaries, copied to its end, for the reader. pdf.js opens a document by fetching every page
// dictionary the top of the page tree lists. A scan with a flat page tree keeps each one beside its page's image, so
// over a slow link the first page waits for nearly the whole file. Appended as an incremental update (the same
// objects, a new xref section pointing at the copies, /Prev to the old one), they sit together in a few KB at the end.
// Only plain old-style PDFs: one xref table chain, no encryption, page objects not in object streams. Anything else
// gets null and is served as it is.
import { open } from "node:fs/promises";

const MIN_PAGES = 16; // below this the walk is cheap anyway
const MAX_TAIL = 4 * 1024 * 1024;

const latin = (b) => b.toString("latin1");

async function readAt(fh, pos, len) {
	const buf = Buffer.alloc(len);
	const { bytesRead } = await fh.read(buf, 0, len, pos);
	return buf.subarray(0, bytesRead);
}

// The xref table at pos: { entries: Map(num -> [offset, gen]), trailer: text }, or null when it isn't a table.
async function readTable(fh, pos, size) {
	let text = "";
	for (let len = 64 * 1024; ; len *= 4) {
		text = latin(await readAt(fh, pos, Math.min(len, size - pos)));
		if (!text.startsWith("xref")) return null;
		const t = text.indexOf("trailer");
		if (t >= 0 && text.indexOf(">>", t) >= 0) break;
		if (pos + len >= size) return null;
	}
	const t = text.indexOf("trailer");
	const end = text.indexOf("startxref", t);
	const trailer = text.slice(t + 7, end < 0 ? undefined : end);
	const entries = new Map();
	const lines = text.slice(4, t).split(/\r\n|\r|\n/);
	let num = 0;
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		let m = /^(\d+)\s+(\d+)$/.exec(line);
		if (m) {
			num = Number(m[1]);
			continue;
		}
		m = /^(\d{10})\s+(\d{5})\s+([nf])$/.exec(line);
		if (!m) return null;
		if (m[3] === "n") entries.set(num, [Number(m[1]), Number(m[2])]);
		num++;
	}
	return { entries, trailer };
}

// "n g obj ... endobj" at offset, as text, when it is a plain object (no stream).
async function readObject(fh, at, num, gen, size) {
	for (let len = 8192; len <= 1024 * 1024; len *= 4) {
		const text = latin(await readAt(fh, at, Math.min(len, size - at)));
		if (!new RegExp(`^${num}\\s+${gen}\\s+obj\\b`).test(text)) return null;
		const e = text.indexOf("endobj");
		if (e >= 0) {
			const body = text.slice(0, e + 6);
			return /\bstream\b/.test(body) ? null : body;
		}
		if (at + len >= size) return null;
	}
	return null;
}

export async function pdfTail(real, size) {
	const fh = await open(real, "r");
	try {
		const end = latin(await readAt(fh, Math.max(0, size - 1024), Math.min(1024, size)));
		const sx = [...end.matchAll(/startxref\s+(\d+)/g)].at(-1);
		if (!sx) return null;
		const start = Number(sx[1]);
		// Newest section first; an older one never overrides a newer entry.
		const entries = new Map();
		let trailer;
		const seen = new Set();
		for (let pos = start; pos !== undefined; ) {
			if (seen.has(pos) || pos >= size) return null;
			seen.add(pos);
			const table = await readTable(fh, pos, size);
			if (!table) return null;
			if (/\/(Encrypt|XRefStm)\b/.test(table.trailer)) return null;
			trailer ??= table.trailer;
			for (const [k, v] of table.entries) if (!entries.has(k)) entries.set(k, v);
			const prev = /\/Prev\s+(\d+)/.exec(table.trailer);
			pos = prev ? Number(prev[1]) : undefined;
		}
		const ref = (re, text) => {
			const m = re.exec(text);
			return m && [Number(m[1]), Number(m[2])];
		};
		const get = async ([num, gen]) => {
			const e = entries.get(num);
			return e && e[1] === gen ? readObject(fh, e[0], num, gen, size) : null;
		};
		const root = ref(/\/Root\s+(\d+)\s+(\d+)\s+R/, trailer);
		const sizeM = /\/Size\s+(\d+)/.exec(trailer);
		if (!root || !sizeM) return null;
		const catalog = await get(root);
		const pagesRef = catalog && ref(/\/Pages\s+(\d+)\s+(\d+)\s+R/, catalog);
		const pages = pagesRef && (await get(pagesRef));
		const kidsM = pages && /\/Kids\s*\[([^\]]*)\]/.exec(pages);
		if (!kidsM) return null;
		const kids = [...kidsM[1].matchAll(/(\d+)\s+(\d+)\s+R/g)].map((m) => [Number(m[1]), Number(m[2])]);
		if (kids.length < MIN_PAGES) return null;
		// Every kid a page (a flat tree): copy each one as it is.
		const parts = ["\n"];
		let at = size + 1;
		const offsets = [];
		let total = 0;
		for (const kid of kids) {
			const obj = await get(kid);
			if (!obj || !/\/Type\s*\/Page(?![a-zA-Z])/.test(obj) || /\/Kids\b/.test(obj)) return null;
			offsets.push([kid[0], at, kid[1]]);
			const chunk = obj + "\n";
			parts.push(chunk);
			at += chunk.length;
			total += chunk.length;
			if (total > MAX_TAIL) return null;
		}
		// The new xref section: one subsection per run of consecutive object numbers.
		offsets.sort((a, b) => a[0] - b[0]);
		const xref = ["xref\n"];
		for (let i = 0; i < offsets.length; ) {
			let j = i;
			while (j + 1 < offsets.length && offsets[j + 1][0] === offsets[j][0] + 1) j++;
			xref.push(`${offsets[i][0]} ${j - i + 1}\n`);
			for (let k = i; k <= j; k++) xref.push(`${String(offsets[k][1]).padStart(10, "0")} ${String(offsets[k][2]).padStart(5, "0")} n\r\n`);
			i = j + 1;
		}
		const info = /\/Info\s+\d+\s+\d+\s+R/.exec(trailer);
		const id = /\/ID\s*\[[^\]]*\]/.exec(trailer);
		const tr = `trailer\n<< /Size ${sizeM[1]} /Root ${root[0]} ${root[1]} R${info ? " " + info[0] : ""}${id ? " " + id[0] : ""} /Prev ${start} >>\n`;
		parts.push(...xref, tr, `startxref\n${at}\n%%EOF\n`);
		return Buffer.from(parts.join(""), "latin1");
	} finally {
		await fh.close();
	}
}

// Cached by path, size and time, so the work is done once per file version.
const cache = new Map();
export function cachedPdfTail(real, st) {
	const key = `${real}\0${st.size}\0${st.mtimeMs}`;
	let p = cache.get(key);
	if (!p) {
		p = pdfTail(real, st.size).catch(() => null);
		if (cache.size > 200) cache.clear();
		cache.set(key, p);
	}
	return p;
}
