// An artifact's Download PDF (GET /api/artifacts/<id>/pdf): its newest markdown version, printed on demand by
// headless Chrome, so no copy has to be kept in sync. ?short=1 stops at the
// `## Agent notes` line: the user's own part only, the version for colleagues. Cached per version and variant in <home>/pdf/.
// The markdown renders as the artifact view renders it (web/scripts/md2html.mjs: react-markdown + remark-gfm); /media/
// images load from log, relative ones from the artifact file's folder. Letter, 0.55in/0.7in margins, images ≤ 5.1in.
// Headings, a paragraph before an image, and an image right under a heading (a legend) keep with what follows, so a
// section never starts at the foot of a page.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getDoc } from "../server/state.mjs";

const run = promisify(execFile);
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CSS = `@page{size:Letter;margin:0.55in 0.7in}body{font:10.5pt/1.45 -apple-system,"Helvetica Neue",sans-serif;color:#111;max-width:7in;margin:0 auto}
h1{font-size:19pt;margin:0 0 4pt}h2{font-size:13.5pt;margin:16pt 0 6pt}h3{font-size:11.5pt;margin:14pt 0 4pt}
img{display:block;max-width:5.1in;margin:6pt auto 12pt;break-inside:avoid}p,li{orphans:3;widows:3}
table{border-collapse:collapse;width:100%;font-size:9.5pt;margin:6pt 0 10pt;break-inside:avoid}td,th{border:1px solid #ddd;padding:4pt 6pt;vertical-align:top;text-align:left}th{background:#f6f6f6}
pre{white-space:pre-wrap;font-size:9pt;background:#f6f6f6;padding:6pt;border-radius:3pt}code{font-size:9.5pt}
blockquote{margin:6pt 0;padding-left:10pt;border-left:2px solid #ccc;color:#444}
hr{border:0;border-top:1px solid #ccc;margin:18pt 0}a{color:#2563eb;text-decoration:none}h1,h2,h3{break-after:avoid}p:has(+p>img){break-after:avoid}
:is(h1,h2,h3)+p:has(>img:only-child){break-after:avoid}
.toc{font-size:9.5pt;margin:6pt 0 10pt}.toc details{display:none}.toc ul{margin:0;padding:0;list-style:none}.toc ul ul{padding-left:12pt}.toc li{margin:1pt 0}.toc a{color:#111}`;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// Per-artifact cuts for the short version, in log_state "pdf" (state.mjs): {"<id>": {"shortDrop": [["from line", "to line"]]}}
// drops from the line equal to "from" up to, not including, the line equal to "to" (say, the author's
// description of problems and goal, left out of the short version). A cut whose lines aren't found does nothing.
const cutsOf = (home, id) => {
	try {
		return getDoc("pdf", {}, home)[id] ?? {};
	} catch {
		return {};
	}
};

// The markdown to print: front matter dropped (as the view does); short, up to the `## Agent notes` line, less its cuts.
export const printable = (source, short, cuts = {}) => {
	const md = String(source).replace(/^---\n[\s\S]*?\n---\n/, "");
	if (!short) return md;
	let lines = md.split("\n");
	const at = lines.findIndex((l) => l.trim() === "## Agent notes");
	if (at >= 0) lines = lines.slice(0, at);
	for (const [from, to] of cuts.shortDrop ?? []) {
		const a = lines.findIndex((l) => l.trim() === from.trim());
		const b = a < 0 ? -1 : lines.findIndex((l, i) => i > a && l.trim() === to.trim());
		if (b > a) lines.splice(a, b - a);
	}
	return lines.join("\n").trimEnd() + "\n";
};

export const fileName = (title, short) => `${String(title).replace(/[/\\:*?"<>|]+/g, "-").trim() || "artifact"}${short ? " (short)" : ""}.pdf`;

const busy = new Map();

// The PDF's path, made once per printed text (the cache key hashes it with the style, so a new cut re-prints).
export const artifactPdf = ({ home, dir, port, id, doc, short }) => {
	const text = printable(doc.source, short, cutsOf(home, id));
	const key = createHash("sha1").update(`${doc.path ?? ""}\n${CSS}\n${text}`).digest("hex").slice(0, 12);
	const out = join(home, "pdf", `${id}-v${doc.version}${short ? "-short" : ""}-${key}.pdf`);
	if (existsSync(out)) return Promise.resolve(out);
	if (busy.has(out)) return busy.get(out);
	const p = (async () => {
		const work = join(home, "pdf", `.work-${key}-${process.pid}`);
		mkdirSync(work, { recursive: true });
		try {
			const md = text.replace(/\]\(\/media\//g, `](http://localhost:${port}/media/`);
			const child = execFile(process.execPath, [join(dir, "web/scripts/md2html.mjs")], { cwd: join(dir, "web"), maxBuffer: 64 << 20, timeout: 30_000 });
			const html = await new Promise((ok, fail) => {
				let s = "";
				child.stdout.on("data", (c) => (s += c));
				child.on("error", fail);
				child.on("close", (code) => (code === 0 ? ok(s) : fail(new Error(`md2html exited ${code}`))));
				child.stdin.end(md);
			});
			const base = doc.path ? `<base href="${esc(pathToFileURL(dirname(doc.path)).href)}/">` : "";
			const page = join(work, "page.html");
			writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${base}<title>${esc(doc.title)}</title><style>${CSS}</style></head><body>${html}</body></html>`);
			const tmp = join(work, "out.pdf");
			await run(CHROME, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(work, "chrome")}`, "--allow-file-access-from-files", "--no-pdf-header-footer", "--virtual-time-budget=5000", `--print-to-pdf=${tmp}`, pathToFileURL(page).href], { timeout: 60_000 });
			if (!existsSync(tmp)) throw new Error("Chrome printed nothing");
			mkdirSync(dirname(out), { recursive: true });
			await run("mv", [tmp, out]);
			return out;
		} finally {
			rmSync(work, { recursive: true, force: true });
			busy.delete(out);
		}
	})();
	busy.set(out, p);
	return p;
};
