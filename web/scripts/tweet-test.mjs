// pieces() decodes X's HTML entities after splitting by facet indices. Run: node web/scripts/tweet-test.mjs
import { pieces } from "../src/lib/tweet.ts";
let bad = 0;
const eq = (name, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) (bad++, console.log(`FAIL ${name}: ${JSON.stringify(got)}`));
};
const a = pieces({ text: "+[.[&gt;", display_text_range: [0, 8] });
eq("gt", a, [{ text: "+[.[>" }]);
// indices count the escaped text: "&amp;" is 5 units, so the mention starts at 12
const t = "a &amp; b &lt;3 @bob and https://t.co/x";
const b = pieces({ text: t, display_text_range: [0, t.length], facets: [
	{ type: "mention", indices: [t.indexOf("@bob"), t.indexOf("@bob") + 4], original: "bob" },
	{ type: "url", indices: [t.indexOf("https"), t.length], original: "https://t.co/x", display: "x.com/y", replacement: "https://x.com/y" } ] });
eq("facets", b.map((p) => [p.text, p.href]), [["a & b <3 ", undefined], ["@bob", "https://x.com/bob"], [" and ", undefined], ["x.com/y", "https://x.com/y"]]);
eq("numeric", pieces({ text: "it&#39;s &#x1F600; &#128512; &bogus;" }).map((p) => p.text), ["it's 😀 😄 &bogus;"].map((s) => s.replace("😄", "😀")));
console.log(bad ? "FAILED" : "ok");
process.exit(bad ? 1 : 0);
