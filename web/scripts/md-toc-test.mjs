// Checks the contents list (briefs/BRIEF-md-toc.md, rehypeToc in lib/htmlSchema.ts) through all three chains: md2html (the
// PDF's renderer), the viewer's (Prose.tsx viewerMarkdown) and share/build.mjs (via a stub server). The fixture
// (scripts/fixtures/md-toc.md) has a toc div; without the div there is no nav. Run: node web/scripts/md-toc-test.mjs
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const source = readFileSync(join(here, "fixtures/md-toc.md"), "utf8");
const plain = source.replace('<div class="toc"></div>\n\n', "");
let bad = 0;
const t = (name, ok, extra = "") => (console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`), ok || bad++);

const viewerChain = (md) =>
	execFileSync(process.execPath, ["--input-type=module", "-e", `
import React from "react"; import { renderToStaticMarkup } from "react-dom/server"; import Markdown from "react-markdown";
import rehypeRaw from "rehype-raw"; import rehypeSanitize from "rehype-sanitize"; import remarkGfm from "remark-gfm";
import { htmlRemarkRehype, htmlSchema, rehypeFragmentLinks, rehypeToc } from "./src/lib/htmlSchema.ts";
process.stdout.write(renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeRaw, [rehypeSanitize, htmlSchema], rehypeFragmentLinks, rehypeToc], remarkRehypeOptions: htmlRemarkRehype }, ${JSON.stringify(md)})));`], { cwd: join(root, "web"), encoding: "utf8" });
const md2html = (md) => execFileSync(process.execPath, [join(here, "md2html.mjs")], { input: md, cwd: join(root, "web"), encoding: "utf8" });

const withToc = (name, html) => {
	const navs = html.match(/<nav class="toc-side">[\s\S]*?<\/nav>/g) ?? [];
	t(`${name}: one nav`, navs.length === 1);
	const nav = navs[0] ?? "";
	const hrefs = [...nav.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
	const ids = [...html.matchAll(/<h[2-4] id="([^"]+)"/g)].map((m) => m[1]);
	t(`${name}: the list links the 3 ## and 2 ### headings`, hrefs.length === 5, JSON.stringify(hrefs));
	t(`${name}: every href is a heading id, each prefixed once`, hrefs.every((h) => ids.includes(h) && h.startsWith("user-content-") && !h.startsWith("user-content-user-content-")), JSON.stringify({ hrefs, ids }));
	t(`${name}: ids are unique`, new Set(ids).size === ids.length, JSON.stringify(ids));
	t(`${name}: the repeats get -1`, ids.includes("user-content-overview") && ids.includes("user-content-overview-1") && ids.includes("user-content-details-in-brief-1"), JSON.stringify(ids));
	t(`${name}: punctuation is dropped`, ids.includes("user-content-results--analysis-whats-next"), JSON.stringify(ids));
	t(`${name}: ### nested under its ##`, /<li><a href="#user-content-overview">Overview<\/a><ul><li><a href="#user-content-details-in-brief">/.test(nav));
	t(`${name}: the Contents fold is there`, /<details class="toc-fold"><summary>Contents<\/summary><ul>/.test(html));
	t(`${name}: the h1 has no id`, !/<h1 id/.test(html));
};
const noToc = (name, html) => {
	t(`${name} (no div): no nav, no details`, !/<nav|<details|class="toc/.test(html));
};
const stripIds = (h) => h.replace(/ id="[^"]*"/g, "");
withToc("md2html", md2html(source));
withToc("viewer chain", viewerChain(source));
noToc("md2html", md2html(plain));
noToc("viewer chain", viewerChain(plain));
t("no div: nothing else changes (the same page less the div, ids aside)", stripIds(md2html(source)).replace(/<div class="toc">[\s\S]*?<\/details><\/div>\n*/, "") === stripIds(md2html(plain)));

const build = async (md, id) => {
	const server = createServer((req, res) => (req.url.startsWith("/api/artifacts/") ? (res.setHeader("content-type", "application/json"), res.end(JSON.stringify({ type: "markdown", version: 1, title: "fixture", source: md }))) : ((res.statusCode = 404), res.end()))).listen(0);
	await new Promise((r) => server.once("listening", r));
	try {
		await new Promise((ok, fail) => execFile(process.execPath, [join(root, "share/build.mjs"), id], { env: { ...process.env, LOG_URL: `http://localhost:${server.address().port}` } }, (e, out, err) => (e ? fail(new Error(err || e.message)) : ok(out))));
		return readFileSync(join(root, "share/out", id, "index.html"), "utf8");
	} finally {
		server.close();
		execFileSync("rm", ["-rf", join(root, "share/out", id)]);
	}
};
const shared = await build(source, "999998");
withToc("share", shared);
t("share: toc script and css are inlined", shared.includes("mountToc(h") && shared.includes('.toc[data-toc="side"]'));
const sharedPlain = await build(plain, "999997");
noToc("share", sharedPlain.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script>[\s\S]*?<\/script>/g, ""));
t("share (no div): no toc script or css", !sharedPlain.includes("mountToc") && !sharedPlain.includes("--toc-"));
console.log(bad ? `${bad} FAILED` : "all passed");
process.exit(bad ? 1 : 0);
