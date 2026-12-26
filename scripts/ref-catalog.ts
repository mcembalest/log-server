// ~/Ref/README.md as a view: the catalog is records in log_state, store `ref-catalog`,
// one per entry, key = the entry's path as written ("reading/zipf-…", a glob), value { section, text, order }.
// `section` is the heading line; `text` is everything after the entry's backticked path, verbatim, through its
// continuation lines and trailing blanks. Lines that are no entry (free paragraphs, "- *Not downloaded…*") are
// records keyed `#<section>/note-N` whose text is the lines themselves.
//   bun scripts/ref-catalog.ts import | render | show [path|grep] | set <path> --section S --text T | rm <path>
// REF_README overrides the file (default ~/Ref/README.md); LOG_HOME picks the store.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { entries, get, getDoc, set, setDoc, setMany, stateDb } from "../server/state.ts";
import { placePath } from "../server/places.ts";

type CatalogRecord = { section: string; text: string; order: number };
type CatalogRow = [string, CatalogRecord];

const STORE = "ref-catalog";
const readme = (): string => process.env.LIBRARY_README ?? process.env.REF_README ?? join(placePath("library"), "README.md");
const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const HEADER = `# Library

Canonical local library: docs, reading and research topics. \`.txt\` beside each PDF is extracted text for grep.
Generated from log.sqlite (store ref-catalog) by scripts/ref-catalog.ts; edit with it, not by hand.

`;
// Entries grouped by section (sections in order of their first entry), then by order, then key: a section's entries
// stay together even if two inserts landed on the same order (they did, 11-30 to 12-01, splitting Reading in pieces).
const records = (): CatalogRow[] => {
	const rows = (entries(STORE) as CatalogRow[]).filter(([k]) => k !== "");
	const first = new Map<string, number>();
	for (const [, v] of rows) first.set(v.section, Math.min(first.get(v.section) ?? Infinity, v.order));
	const by = (a: CatalogRow, b: CatalogRow) =>
		(first.get(a[1].section) ?? 0) - (first.get(b[1].section) ?? 0) || a[1].order - b[1].order || (a[0] < b[0] ? -1 : 1);
	return rows.sort(by);
};
// Orders back to 0..n-1 in the current sequence, so the next insert's +0.5 can't tie with a neighbour.
const renumber = (): void => setMany(records().map(([k, v], i): [string, string, CatalogRecord] => [STORE, k, { ...v, order: i }]));

// README text -> [key, { section, text, order }] rows.
export const parse = (md: string): CatalogRow[] => {
	const rows: CatalogRow[] = [];
	let section = "";
	let cur: CatalogRecord | null = null;
	let notes = 0;
	const start = md.indexOf("\n## ") + 1;
	for (const line of md.slice(start).split(/(?<=\n)/)) {
		if (/^##+ /.test(line)) {
			section = line;
			notes = 0;
			cur = null;
			rows.push(["", { section, text: "", order: rows.length }]); // the heading itself, so empty sections survive
			continue;
		}
		const m = line.match(/^- `([^`]+)`(.*\n)$/s);
		if (m) rows.push([m[1], (cur = { section, text: m[2], order: rows.length })]);
		else if (/^- /.test(line) || !cur) rows.push([`#${section.trim()}/note-${++notes}`, (cur = { section, text: line, order: rows.length })]);
		else cur.text += line;
	}
	return rows.filter(([k]) => k !== "");
};

export const render = (rows: CatalogRow[]): string => {
	let out = HEADER;
	let last: string | null = null;
	for (const [key, v] of rows) {
		if (v.section !== last) out += (last = v.section);
		out += key.startsWith("#") ? v.text : `- \`${key}\`${v.text}`;
	}
	return out;
};

// Write README.md from the records, unless someone edited it since the last render.
const write = (): void => {
	const file = readme();
	const doc = getDoc(STORE, {}) as { hash?: string };
	const want = render(records());
	const have = existsSync(file) ? readFileSync(file, "utf8") : null;
	if (have !== null && hash(have) !== doc.hash) {
		const dir = mkdtempSync(join(tmpdir(), "refcat-"));
		writeFileSync(join(dir, "new"), want);
		const d = spawnSync("diff", ["-u", file, join(dir, "new")], { encoding: "utf8" });
		console.error(`${file} differs from the last render; not overwriting. diff (README vs records):\n${d.stdout}`);
		process.exit(1);
	}
	writeFileSync(file, want);
	setDoc(STORE, { hash: hash(want) });
};

// Disk against catalog: entries whose file is gone, files no entry names, and entries still marked (no file).
export const check = () => {
	const root = dirname(readme());
	const files: string[] = [];
	const walk = (d: string): void => {
		for (const f of readdirSync(join(root, d), { withFileTypes: true })) {
			if (!f.name.startsWith(".")) {
				if (f.isDirectory()) walk(join(d, f.name));
				else files.push(join(d, f.name));
			}
		}
	};
	for (const d of ["reading", "software", "hardware", "images"]) if (existsSync(join(root, d))) walk(d);
	const esc = (s: string): string => s.replace(/[.+^$()|[\]\\]/g, "\\$&");
	// a key names its file with or without extension; *, {a,b} and … (a numbered run) are globs
	const re = (k: string): RegExp =>
		new RegExp(`^${esc(k).replace(/\*/g, "[^/]*").replace(/\{([^}]*)\}/g, (_, x: string) => `(${x.split(",").join("|")})`).replace(/\d+…\d+/g, "\\d+")}(\\.[^/]*)?$`);
	const keys: Array<[string, RegExp]> = records()
		.filter(([k, v]) => !/^[#*]/.test(k) && !/^\s*—?\s*\*\((no file|not downloaded|no local)/i.test(v.text))
		.map(([k]) => [k.replace(/\/$/, ""), re(k.replace(/\/$/, ""))]);
	// an entry may name more files in its text ("`a.md` and `b.md`")
	const also: RegExp[] = records().flatMap(([, v]) => [...v.text.matchAll(/`((?:reading|software|hardware|images)\/[^`\s]+)`/g)].map((m) => re(m[1].replace(/\/$/, ""))));
	// a key may name a folder: it covers everything inside
	const up = (f: string): string[] => f.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"));
	const hit = (r: RegExp, f: string): boolean => up(f).some((p) => r.test(p));
	const gone = keys.filter(([, r]) => !files.some((f) => hit(r, f))).map(([k]) => k);
	// a file's siblings (x.txt beside a catalogued x.pdf or x.md) count as catalogued with it
	const stem = (f: string): string => f.replace(/\.[^/.]*$/, "");
	const named = files.filter((f) => keys.some(([, r]) => hit(r, f)) || also.some((r) => hit(r, f))).map(stem);
	// in reading/, a folder is one work: one catalogued file in it covers the rest (its assets, its original)
	const work = (f: string): string | null => (/^reading\/[^/]+\//.test(f) ? f.split("/").slice(0, 2).join("/") : null);
	const works = new Set(named.map(work).filter((x): x is string => x !== null));
	const loose = files.filter((f) => {
		const w = work(f);
		return !named.includes(stem(f)) && (w === null || !works.has(w));
	});
	const noFile = records().filter(([k, v]) => !k.startsWith("#") && (/^[*]/.test(k) || /^\s*—?\s*\*\((no file|not downloaded|no local)/i.test(v.text))).length;
	return { entries: keys.length, files: files.length, gone, loose, noFile };
};

const [cmd, arg, ...rest] = process.argv.slice(2);
const flag = (n: string): string | undefined => (rest.includes(`--${n}`) ? rest[rest.indexOf(`--${n}`) + 1] : undefined);
if (import.meta.url === `file://${process.argv[1]}`) {
	if (cmd === "import") {
		const md = readFileSync(readme(), "utf8");
		const rows = parse(md);
		const same = JSON.stringify(rows.map(([k, v]) => [k, v.section, v.text])) === JSON.stringify(records().map(([k, v]) => [k, v.section, v.text]));
		if (!same) setMany(rows.map(([k, v]): [string, string, CatalogRecord] => [STORE, k, v]));
		if (!same || !(getDoc(STORE, {}) as { hash?: string }).hash) setDoc(STORE, { hash: hash(md) });
		console.log(`${same ? "unchanged" : "imported"}: ${rows.length} records`);
	} else if (cmd === "render") write();
	else if (cmd === "show") {
		for (const [k, v] of records())
			if (!arg || k === arg || k.includes(arg) || v.text.includes(arg)) console.log(`${k}\t${v.section.trim()}\n${v.text.trimEnd()}\n`);
	} else if (cmd === "set") {
		const text = flag("text");
		if (!arg || text === undefined) throw new Error("set <path> --section S --text T");
		const old = get(STORE, arg) as CatalogRecord | undefined;
		const rows = records();
		// --section may name a heading without its #s; an unknown one is refused rather than made
		const bare = (h: string): string => h.trim().replace(/^#+\s*/, "");
		const given = flag("section");
		const heads = [...new Set(rows.map(([, v]) => v.section))];
		const section =
			given === undefined
				? old?.section
				: (heads.find((h) => h.trim() === given.trim()) ?? heads.find((h) => bare(h) === bare(given)) ?? (given.startsWith("#") ? given : null));
		if (!section) throw new Error(given ? `no section "${given}"; give the heading with its #s to make one` : "a new entry needs --section");
		// a new entry goes after the last entry of its section, else at the end
		const at = old ? old.order : (rows.filter(([, v]) => v.section.trim() === section.trim()).at(-1)?.[1].order ?? rows.length) + 0.5;
		set(STORE, arg, { section: section.endsWith("\n") ? section : `${section}\n`, text: (/^\s/.test(text) ? text : ` — ${text}`).replace(/([^\n])$/, "$1\n"), order: at });
		renumber();
		write();
	} else if (cmd === "rm") {
		if (!arg || !get(STORE, arg)) throw new Error(`no entry ${arg}`);
		stateDb().prepare("DELETE FROM log_state WHERE store = ? AND key = ?").run(STORE, arg);
		write();
	} else if (cmd === "check") {
		const { entries: n, files, gone, loose, noFile } = check();
		for (const k of gone) console.log(`no file:   ${k}`);
		for (const f of loose) console.log(`no entry:  ${f}`);
		console.log(`${n} entries, ${files} files: ${gone.length} without a file, ${loose.length} without an entry; ${noFile} entries still (no file)`);
		process.exit(gone.length || loose.length ? 1 : 0);
	} else console.error("usage: ref-catalog.ts import | render | show [path|grep] | set <path> --section S --text T | rm <path> | check");
}
