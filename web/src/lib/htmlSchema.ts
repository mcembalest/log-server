// The one sanitize schema for HTML inside markdown artifacts (briefs/BRIEF-md-html.md): the viewer (Prose.tsx), the share
// build (share/build.mjs) and the PDF (scripts/md2html.mjs) all use it. rehype-sanitize's default (GitHub's), plus `style`
// and `class` on every element and the tags people use for layout. Still no script, iframe, object, embed, form or on*
// attributes, and URLs keep the default protocols (http, https, mailto, tel; relative paths such as /media/… pass).
// Plain JS in a .ts file, so node runs it with its types stripped (as web/src/lib/tweet.ts).
import { defaultSchema } from "rehype-sanitize"

const layout = ["figure", "figcaption", "mark"] // div, span, details, summary, sub, sup, img, br are in the default

// remark-rehype must add no id prefix (rehype-sanitize then adds `user-content-` once, to every id/name): pass this to every
// remark-rehype that feeds htmlSchema, or footnote links point at `user-content-user-content-…`.
export const htmlRemarkRehype = { clobberPrefix: "" }

// rehype-sanitize prefixes ids and names but leaves in-page hrefs alone, so with clobberPrefix "" a footnote link would point
// at `#fn-1` while its target became `user-content-fn-1`. Run this after sanitize: every `#x` link gets the same one prefix.
export const rehypeFragmentLinks = () => (tree: any) => {
	const walk = (n: any): void => {
		const h = n.properties?.href;
		if (n.tagName === "a" && typeof h === "string" && h.startsWith("#") && !h.startsWith("#user-content-")) n.properties.href = `#user-content-${h.slice(1)}`;
		for (const c of n.children ?? []) walk(c);
	};
	walk(tree);
};

// Table of contents (briefs/BRIEF-md-toc.md). Run after sanitize and rehypeFragmentLinks, in all three chains: every h2-h4 gets
// id `user-content-<slug>` (GitHub's slug: lowercase, punctuation dropped, spaces to -, repeats get -1, -2) unless it has one,
// and an empty `<div class="toc">` is filled with links to the ## headings, ### nested under them. No div: nothing changes.
// Two lists, one shown at a time (web/src/lib/toc.css): `nav.toc-side` (the sidebar; the PDF's plain list) and
// `details.toc-fold` (a "Contents" line that opens, on a phone). The nodes are built here, after the sanitizer.
const hastText = (n: any): string => (n.type === "text" ? n.value : (n.children ?? []).map(hastText).join(""));
export const slug = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
export const rehypeToc = () => (tree: any) => {
	const heads: any[] = [];
	const used = new Set<string>();
	let toc: any;
	const walk = (n: any): void => {
		if (n.type !== "element") return void (n.children ?? []).forEach(walk);
		if (typeof n.properties?.id === "string") used.add(n.properties.id);
		if (/^h[2-4]$/.test(n.tagName)) heads.push(n);
		if (n.tagName === "div" && ([] as any[]).concat(n.properties?.className ?? []).includes("toc")) toc ??= n;
		n.children.forEach(walk);
	};
	walk(tree);
	for (const h of heads) {
		if (typeof h.properties?.id === "string") continue;
		const base = `user-content-${slug(hastText(h))}`;
		let id = base;
		for (let i = 1; used.has(id); i++) id = `${base}-${i}`;
		used.add(id);
		h.properties = { ...h.properties, id };
	}
	if (!toc) return;
	const item = (h: any) => ({ type: "element", tagName: "a", properties: { href: `#${h.properties.id}` }, children: [{ type: "text", value: hastText(h).trim() }] });
	const li = (children: any[]) => ({ type: "element", tagName: "li", properties: {}, children });
	const ul = (children: any[]) => ({ type: "element", tagName: "ul", properties: {}, children });
	const top: any[] = [];
	for (const h of heads) {
		if (h.tagName === "h2") top.push({ li: [item(h)], sub: [] });
		else if (h.tagName === "h3") {
			if (!top.length) top.push({ li: [], sub: [] });
			top.at(-1).sub.push(li([item(h)]));
		}
	}
	// A ### before any ## stands in the top list; its entry carries no link of its own.
	const lis = () => top.flatMap((t) => (t.li.length ? [li([...t.li, ...(t.sub.length ? [ul(t.sub.map((s: any) => structuredClone(s)))] : [])])] : t.sub.map((s: any) => structuredClone(s))));
	if (!top.length) return void (toc.children = []);
	const el = (tagName: string, className: string, children: any[]) => ({ type: "element", tagName, properties: { className: [className] }, children });
	toc.children = [
		el("nav", "toc-side", [ul(lis())]),
		el("details", "toc-fold", [{ type: "element", tagName: "summary", properties: {}, children: [{ type: "text", value: "Contents" }] }, ul(lis())]),
	];
};

export const htmlSchema = {
	...defaultSchema,
	tagNames: [...new Set([...(defaultSchema.tagNames ?? []), ...layout, "div", "span", "details", "summary", "sub", "sup", "img", "br"])],
	attributes: {
		...defaultSchema.attributes,
		"*": [...(defaultSchema.attributes?.["*"] ?? []), "style", "className", "class"],
	},
}
