// Checks the fixture (scripts/fixtures/md-html.md) through md2html (the PDF's renderer) and share/build.mjs (via a stub
// server): flex styles survive, nothing script-like does, the image renders. Run: node web/scripts/md-html-test.mjs
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const source = readFileSync(join(here, "fixtures/md-html.md"), "utf8");
let bad = 0;
// Every in-page href="#x" has exactly one element with id="x", and x carries one user-content- prefix (not two).
const footnotesOk = (html) => {
	const links = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
	return links.length >= 2 && links.every((x) => x.startsWith("user-content-") && !x.startsWith("user-content-user-content-") && html.split(`id="${x}"`).length === 2);
};
const check = (name, html) => {
	const tests = {
		"flex container style": /display:\s*flex;\s*flex-wrap:\s*wrap;\s*gap:\s*20px/.test(html),
		"flex column style": /flex:\s*1 1 260px/.test(html),
		"markdown inside block": /<strong>inside<\/strong>/.test(html),
		"image renders": /<img[^>]*src="(\/media\/|)aplang-truss-github\.png"/.test(html),
		"footnote links reach their targets": footnotesOk(html),
		"no fixture script": !html.includes("alert(1)"),
		"no onerror": !/onerror/i.test(html),
		"no javascript:": !/javascript:/i.test(html),
	};
	for (const [k, ok] of Object.entries(tests)) if (!ok) (bad++, console.log(`FAIL ${name}: ${k}`));
	console.log(`${name}: ${Object.values(tests).every(Boolean) ? "ok" : "FAILED"}`);
};

const md2html = execFileSync(process.execPath, [join(here, "md2html.mjs")], { input: source, cwd: join(root, "web"), encoding: "utf8" });
check("md2html", md2html);

// The viewer's chain (Prose.tsx viewerMarkdown: remarkGfm, rehypeRaw + rehypeSanitize(htmlSchema) + rehypeFragmentLinks, htmlRemarkRehype), rendered the same way.
const viewer = execFileSync(process.execPath, ["--input-type=module", "-e", `
import React from "react"; import { renderToStaticMarkup } from "react-dom/server"; import Markdown from "react-markdown";
import rehypeRaw from "rehype-raw"; import rehypeSanitize from "rehype-sanitize"; import remarkGfm from "remark-gfm";
import { htmlRemarkRehype, htmlSchema, rehypeFragmentLinks } from "./src/lib/htmlSchema.ts";
process.stdout.write(renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeRaw, [rehypeSanitize, htmlSchema], rehypeFragmentLinks], remarkRehypeOptions: htmlRemarkRehype }, ${JSON.stringify(source)})));`], { cwd: join(root, "web"), encoding: "utf8" });
check("viewer chain", viewer);

const server = createServer((req, res) => {
	if (req.url.startsWith("/api/artifacts/")) res.setHeader("content-type", "application/json"), res.end(JSON.stringify({ type: "markdown", version: 1, title: "fixture", source }));
	else res.statusCode = 404, res.end();
}).listen(0);
await new Promise((r) => server.once("listening", r));
try {
	await new Promise((ok, fail) => execFile(process.execPath, [join(root, "share/build.mjs"), "999999"], { env: { ...process.env, LOG_URL: `http://localhost:${server.address().port}` } }, (e, out, err) => (e ? fail(new Error(err || e.message)) : ok(out))));
	const shared = readFileSync(join(root, "share/out/999999/index.html"), "utf8");
	// The page's own <script>s (live poll, feedback) are expected; the fixture's alert(1) is not.
	check("share", shared);
} finally {
	server.close();
	execFileSync("rm", ["-rf", join(root, "share/out/999999")]);
}
process.exit(bad ? 1 : 0);
