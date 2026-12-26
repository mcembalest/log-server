#!/usr/bin/env bun
// Save a web reading into ~/Ref/reading as markdown that keeps its source's structure
// (headings, lists, links, emphasis, tables).
//
//   bun scripts/ref-save.ts <url> <name> [--chrome] [--whole] [--select CSS] [--drop CSS,CSS] [--images] [--html FILE]
//   bun scripts/ref-save.ts --gutenberg <id> <name>
//   bun scripts/ref-save.ts --check <name>      compare reading/<name>.md with reading/<name>.txt (word coverage)
//
// <name> is author-year-title (no extension); writes ~/Ref/reading/<name>.md and refuses to overwrite.
// Readability finds the article body; --whole or --select skips it. --chrome fetches through headless
// Chrome (for pages that need JS or sit behind a light bot wall). Images become their alt text; with --images,
// links to the image (`![alt](url)`). --html FILE reads a saved or hand-patched copy of <url> instead of fetching it.
// On pages that load MathJax or KaTeX, TeX (\[..\], \(..\), $$..$$) is kept verbatim, not markdown-escaped.
import { Readability } from "@mozilla/readability";
// @ts-expect-error untyped package
import TurndownService from "turndown";
// @ts-expect-error untyped package
import domino from "@mixmark-io/domino";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { placePath } from "../server/places.ts";

const DIR = join(placePath("library"), "reading");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const args = process.argv.slice(2);
const opt = (n: string): string | undefined => (args.includes(`--${n}`) ? args[args.lastIndexOf(`--${n}`) + 1] : undefined);
const has = (n: string): boolean => args.includes(`--${n}`);
const pos = args.filter((a, i) => !a.startsWith("--") && !["--select", "--drop", "--gutenberg", "--check", "--html"].includes(args[i - 1] ?? ""));
function die(m: string): never {
	console.error(m);
	process.exit(1);
}

const words = (s: string): string[] => s.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) || [];
function check(name: string) {
	const md = readFileSync(join(DIR, `${name}.md`), "utf8");
	let txt = readFileSync(join(DIR, `${name}.txt`), "utf8");
	// Compare only the work itself, not Gutenberg's licence around it.
	const a = txt.search(/\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG/i);
	const b = txt.search(/\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG|End of (the )?Project Gutenberg/i);
	if (b > a && a >= 0) txt = txt.slice(txt.indexOf("\n", a), b);
	const have = new Map<string, number>();
	for (const w of words(md)) have.set(w, (have.get(w) || 0) + 1);
	let hit = 0;
	let allWords = 0;
	for (const w of words(txt)) {
		allWords++;
		const cur = have.get(w) ?? 0;
		if (cur > 0) {
			hit++;
			have.set(w, cur - 1);
		}
	}
	return { name, txtWords: allWords, mdWords: words(md).length, covered: allWords ? hit / allWords : 1 };
}
if (has("check")) {
	const target = opt("check") ?? die("usage: ref-save.ts --check <name>");
	const r = check(target);
	console.log(`${r.name}: ${(r.covered * 100).toFixed(1)}% of the .txt's ${r.txtWords} words are in the .md (${r.mdWords} words)`);
	process.exit(0);
}

let url: string | undefined;
let name: string | undefined;
if (has("gutenberg")) {
	const id = opt("gutenberg") ?? die("usage: ref-save.ts --gutenberg <id> <name>");
	// The HTML edition, from the PGLAF mirror (gutenberg.org itself often answers 503 to scripts).
	const dir = id.length === 1 ? `0/${id}` : `${id.slice(0, -1).split("").join("/")}/${id}`;
	const base = `https://gutenberg.pglaf.org/${dir}/${id}-h/${id}-h`;
	url = (await fetch(`${base}.htm`, { method: "HEAD" })).ok ? `${base}.htm` : `${base}.html`;
	name = pos[0];
} else {
	[url, name] = pos;
}
if (!url || !name || !/^[a-z0-9][a-z0-9.-]*$/.test(name)) die("usage: ref-save.ts <url> <author-year-title> | --gutenberg <id> <name> | --check <name>");
const out = join(DIR, `${name}.md`);
if (existsSync(out)) die(`refusing to overwrite ${out}`);

// Pages that are a bot check, not the work.
const WALL = /Attention Required! \| Cloudflare|Just a moment\.\.\.|Checking your browser|<title>[^<]*reCAPTCHA/;
let html: string | undefined;
const htmlFile = opt("html");
if (htmlFile) html = readFileSync(htmlFile, "utf8");
else if (has("chrome")) {
	const prof = mkdtempSync(join(tmpdir(), "ref-save-"));
	html = execFileSync(CHROME, ["--headless=new", "--disable-gpu", `--user-data-dir=${prof}`, "--virtual-time-budget=15000", "--dump-dom", url], { maxBuffer: 1 << 28, timeout: 120000, stdio: ["ignore", "pipe", "ignore"] }).toString();
} else {
	// Some sites wall a browser-like agent from a script but let an honest one through (Wikimedia, PMC, Springer):
	// try one, and on a refusal or a wall, the other.
	const HONEST = process.env.REF_SAVE_UA || "LogRef/1.0 (personal reading archive; ref-save.ts)";
	const first = /wiki[ms]|wikipedia/.test(url) ? HONEST : UA;
	let last = "";
	for (const ua of [first, first === UA ? HONEST : UA]) {
		const r = await fetch(url, { headers: { "user-agent": ua } });
		const t = r.ok ? await r.text() : "";
		last = r.ok ? "" : `HTTP ${r.status}`;
		if (r.ok && !WALL.test(t)) {
			html = t;
			break;
		}
	}
	if (html === undefined) die(`${url}: ${last || "bot wall"}; save the page from a browser instead`);
}
if (!html || WALL.test(html)) die(`${url}: bot wall; save the page from a browser instead`);

const doc = domino.createDocument(html) as any;
const tex =
	/mathjax|katex/i.test(Array.from(doc.querySelectorAll("script")).map((s: any) => s.getAttribute("src") || s.textContent).join(" ")) ||
	!!doc.querySelector(".katex, math[alttext]");
// Domino's node lists lack Symbol.iterator, which Readability uses; give them the array one.
for (const l of [doc.querySelectorAll("a"), doc.getElementsByTagName("a"), doc.childNodes, doc.getElementsByClassName("x")])
	for (let p = Object.getPrototypeOf(l); p && p !== Object.prototype; p = Object.getPrototypeOf(p))
		if (!p[Symbol.iterator] && "length" in p) p[Symbol.iterator] = Array.prototype[Symbol.iterator];
for (const k of ["baseURI", "documentURI"]) Object.defineProperty(doc, k, { value: url });
const all = (root: any, sel: string): any[] => Array.from(root.querySelectorAll(sel));
// Absolute links, so they still work from ~/Ref.
for (const a of all(doc, "a[href]")) {
	const h: string = a.getAttribute("href");
	if (h.startsWith("#")) continue;
	try {
		a.setAttribute("href", new URL(h, url).href);
	} catch {}
}
// The page title without its " | Site" suffix.
let title: string = (doc.title || "").trim().replace(/\s+[|–—]\s+[^|–—]+$/, "");
let body: string;
const meta = (n: string): string[] => all(doc, `meta[name="${n}"]`).map((m) => m.getAttribute("content")?.trim()).filter(Boolean);
let byline = [...new Set([...meta("citation_author"), ...meta("DC.creator")])].join("; ");
const gut = has("gutenberg");
// Sites whose article body is known: no guessing there.
const SITES: Array<[RegExp, string, string[]]> = [
	[/plato\.stanford\.edu\/entries\//, "#aueditable", ["#academic-tools", "#article-copyright"]],
	[/wikisource\.org\/wiki\//, ".mw-parser-output", [".ws-noexport", ".noprint", "#headertemplate", ".wst-header-structure", ".mw-editsection"]],
	[/learn\.microsoft\.com\//, "main .content", [".page-metadata", "#article-header", ".feedback-section", "nav"]],
];
const site = SITES.find(([re]) => re.test(url));
if (site && !opt("select")) {
	args.push("--select", site[1]);
	args.push("--drop", [...site[2], opt("drop")].filter(Boolean).join(","));
}
// Wayback's toolbar
const drop = [
	"#wm-ipp-base", "#wm-ipp", "#donato", "script", "style", "noscript", "iframe", "form", "button", "svg",
	...(gut ? ["#pg-header", "#pg-footer", "section.pg-boilerplate", ".pg-boilerplate", "#pg-machine-header", "#pg-start-separator", "#pg-end-separator"] : []),
	...(opt("drop")?.split(",") ?? []),
];
if (/wikisource\.org/.test(url)) {
	title = doc.querySelector("#ws-title")?.textContent.trim() || title.replace(/ - Wikisource.*$/, "");
	byline = doc.querySelector("#ws-author")?.textContent.trim() || byline;
	drop.push('[style*="display:none"]'); // its layout switcher; elsewhere hidden tabs can hold real content
}
for (const sel of drop) for (const n of all(doc, sel)) n.remove();
// Rendered KaTeX holds its TeX in a MathML annotation; keep that and drop the two renderings.
for (const k of all(doc, ".katex")) {
	const t = k.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim();
	if (!t) continue;
	const disp = k.parentNode?.classList?.contains("katex-display");
	const n = disp ? k.parentNode : k;
	n.parentNode.replaceChild(doc.createTextNode(disp ? `\\[${t}\\]` : `\\(${t}\\)`), n);
}
// MathML with its TeX in alttext (arXiv's LaTeXML pages): keep the TeX, not the symbols plus annotation run together.
for (const m of all(doc, "math[alttext]")) {
	const t = m.getAttribute("alttext").trim();
	const disp = m.getAttribute("display") === "block";
	m.parentNode.replaceChild(doc.createTextNode(disp ? `\\[${t}\\]` : `\\(${t}\\)`), m);
}
// Headings only screen readers see (a dialog's "Image" title) are not the work's structure.
for (const n of all(doc, "h1.sr-only, h2.sr-only, h3.sr-only, h4.sr-only, h5.sr-only, h6.sr-only")) n.remove();
const selectOpt = opt("select");
if (gut || has("whole") || selectOpt) {
	// Of several matches, the one holding the most text is the body.
	const root = selectOpt ? all(doc, selectOpt).sort((a, b) => b.textContent.length - a.textContent.length)[0] : doc.body;
	if (!root) die(`no element matches ${selectOpt}`);
	body = root.innerHTML;
} else {
	const pristine = doc.cloneNode(true); // Readability takes the document apart as it works
	const art = new Readability(doc, { charThreshold: 200, keepClasses: false }).parse();
	if (!art || !art.content) {
		die(`${url}: Readability found no article; try --whole or --select`);
	} else {
		let content: string = art.content;
		// Readability sometimes cuts real content (tabbed code, captions, side boxes). When the page marks its own
		// main region and that holds much more text, trust the page's markup instead.
		const len = (h: string): number => domino.createDocument(`<body>${h}</body>`).body.textContent.replace(/\s+/g, " ").length;
		const main = all(pristine, "article, main, [role=main], #content, #contents, #main-content, .theme-doc-markdown")
			.map((n) => {
				for (const x of all(n, "nav, aside, header, footer, [role=navigation]")) x.remove();
				return n;
			})
			.sort((a, b) => b.textContent.length - a.textContent.length)[0];
		if (main && len(content) < 0.85 * len(main.innerHTML)) content = main.innerHTML;
		title = art.title?.trim().replace(/\s+[|–—]\s+[^|–—]+$/, "") || title;
		byline ||= art.byline?.trim() || "";
		body = content;
	}
}

const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", emDelimiter: "*", bulletListMarker: "-", hr: "---" });
td.addRule("img", {
	filter: "img",
	replacement: (_: unknown, n: any) => {
		const alt = n.getAttribute("alt")?.trim() || "";
		if (has("images") && n.getAttribute("src")) {
			try {
				return `![${alt}](${new URL(n.getAttribute("src"), url).href})`;
			} catch {}
		}
		return alt ? `[${alt}]` : "";
	},
});
// TeX would come out backslash-escaped; swap each span for a token turndown leaves alone, and put it back after.
const math: string[] = [];
if (tex)
	body = body.replace(/\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$\$[\s\S]*?\$\$/g, (m) => {
		math.push(domino.createDocument(`<body>${m.replace(/<br\s*\/?>/gi, "\n")}</body>`).body.textContent);
		return `RefSaveMath${math.length - 1}X`;
	});
// Plain tables become GFM pipe tables; a table holding block content stays HTML (the reader renders sanitized HTML).
const cellText = (c: any): string => td.turndown(c.innerHTML).replace(/\n+/g, " ").replace(/\|/g, "\\|").trim();
td.addRule("table", {
	filter: (n: any) => n.nodeName === "TABLE",
	replacement: (_: unknown, n: any) => {
		const rows = all(n, "tr");
		if (!rows.length || n.querySelector("table, ul, ol, pre, blockquote, h1, h2, h3, h4")) return `\n\n${n.outerHTML}\n\n`;
		const cells: string[][] = rows.map((r) => Array.from(r.children as any[]).filter((c: any) => /^T[HD]$/.test(c.nodeName)).map(cellText));
		const w = Math.max(...cells.map((r) => r.length));
		if (w < 2) return `\n\n${cells.map((r) => r.join(" ")).join("\n\n")}\n\n`;
		const line = (r: string[]) => `| ${[...r, ...Array(w - r.length).fill("")].join(" | ")} |`;
		return `\n\n${line(cells[0])}\n| ${Array(w).fill("---").join(" | ")} |\n${cells.slice(1).map(line).join("\n")}\n\n`;
	},
});
let md: string = td
	.turndown(body)
	.replace(/^(\s*)-   /gm, "$1- ")
	.replace(/^(#{1,6} .*?\d)\\\./gm, "$1.")
	// A section numeral alone on its line (I., II., § 3) is a heading the page drew with layout, not markup.
	.replace(/(^|\n\n)((?:[IVXLC]+|§ ?\d+)\\?\.?)(?=\n\n)/g, "$1## $2")
	.replace(/^[ \t]+$/gm, "")
	.replace(/^#{1,6}\s*$/gm, "")
	.replace(/\n{3,}/g, "\n\n")
	.replace(/RefSaveMath(\d+)X/g, (_: string, i: string) => math[Number(i)].replace(/^[ \t]+/gm, "")) // indented TeX would read as a code block
	.trim();
if (gut) {
	// Older Gutenberg HTML keeps its licence in plain text: keep only what lies between the START and END markers.
	const author = md.match(/^Author: (.+)$/m)?.[1]?.trim();
	if (author && !byline) byline = author;
	const start = md.search(/^.*\\?\*\\?\*\\?\* ?START OF (THE|THIS) PROJECT GUTENBERG.*$/im);
	if (start >= 0) md = md.slice(start).replace(/^.*\n/, "");
	const end = md.search(/^.*(\\?\*\\?\*\\?\* ?END OF (THE|THIS) PROJECT GUTENBERG|End of (the )?Project Gutenberg).*$/im);
	if (end >= 0) md = md.slice(0, end);
	md = md.trim();
}
if (!/^# /m.test(md.slice(0, 2000)) && title) md = `# ${title}\n\n${md}`;
const day = new Date().toISOString().slice(0, 10);
writeFileSync(out, `Source: <${url}>  \n${byline ? `Author: ${byline}  \n` : ""}Retrieved: ${day}\n\n${md}\n`);
const heads = (md.match(/^#{1,6} /gm) || []).length;
console.log(`${out}: ${md.length} chars, ${heads} headings`);
if (existsSync(join(DIR, `${name}.txt`))) {
	const r = check(name);
	console.log(`check: ${(r.covered * 100).toFixed(1)}% of the .txt's ${r.txtWords} words are in the .md`);
}
