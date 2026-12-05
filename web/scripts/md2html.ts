// Markdown on stdin to static HTML on stdout, rendered as the artifact view renders it (react-markdown + remark-gfm, and
// its sanitized raw HTML: src/lib/htmlSchema.ts). Lives in web/ so its imports resolve from web/node_modules. Used by pdf.mjs
// (an artifact's Download PDF).
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { htmlRemarkRehype, htmlSchema, rehypeFragmentLinks, rehypeToc } from "../src/lib/htmlSchema.ts";

let md = "";
for await (const c of process.stdin) md += c;
process.stdout.write(renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeRaw, [rehypeSanitize, htmlSchema], rehypeFragmentLinks, rehypeToc], remarkRehypeOptions: htmlRemarkRehype }, md)));
