import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

// ---- Rendering: our own bundle, esbuild, Tailwind ----

const web = (dir) => join(dir, "web", "node_modules");
// Bare imports an artifact may use, mapped to files of the bundle.
const RUNTIME = {
	react: "react.js",
	"react/jsx-runtime": "react-jsx-runtime.js",
	"react/jsx-dev-runtime": "react-jsx-runtime.js",
	"react-dom": "react-dom.js",
	"react-dom/client": "react-dom-client.js",
	"lucide-react": "lucide-react.js",
	"@xyflow/react": "xyflow.js",
	reactflow: "xyflow.js",
	elkjs: "elkjs.js",
	"elkjs/lib/elk.bundled.js": "elkjs.js",
	"elkjs/lib/elk-api": "elkjs.js",
	// shadcn/ui: log's own components, imported the way web/src does (web/artifact-runtime/ui.ts)
	"@/lib/utils": "ui.js",
	cn: "ui.js",
};
const uiNames = (dir) => {
	try {
		return readdirSync(join(dir, "web", "src", "components", "ui")).filter((f) => f.endsWith(".tsx") && f !== "sonner.tsx").map((f) => f.slice(0, -4));
	} catch {
		return [];
	}
};
// A source that imports shadcn/ui gets log's theme (index.css: tokens, light and dark, base layer, animations) and the
// classes its components use; any other keeps the plain Tailwind it always had.
const USES_UI = /["'](?:@\/components\/ui\/[\w-]+|@\/lib\/utils)["']/;
// The frame is srcdoc in an opaque origin, so the bundle's URLs are absolute; the view fills in its origin.
const ORIGIN = "__ARTIFACT_ORIGIN__";
let runtime = RUNTIME;
const importMap = () =>
	`<script type="importmap">${JSON.stringify({ imports: Object.fromEntries(Object.entries(runtime).map(([k, f]) => [k, `${ORIGIN}/artifact-runtime/${f}`])) })}</script>`;
// The theme's dark tokens hang on .dark, as in the app; the frame follows the system scheme, as the app does.
const DARK = `<script>(()=>{const m=matchMedia("(prefers-color-scheme: dark)");const f=()=>document.documentElement.classList.toggle("dark",m.matches);f();m.addEventListener("change",f)})()</script>`;
const script = (s) => JSON.stringify(s).replace(/</g, "\\u003c");
// No network: scripts, styles, images and fonts come from the page itself or our bundle; fetch and the like go nowhere.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: ${ORIGIN}; style-src 'unsafe-inline' ${ORIGIN}; img-src data: blob: ${ORIGIN}; font-src data: ${ORIGIN}; media-src data: blob:; worker-src blob:; connect-src 'none'">`;
const BASE = `${CSP}<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark}html,body{min-height:100%}body{margin:0;font-family:system-ui,-apple-system,sans-serif}</style>`;
// Errors show in the frame and go to the view (artifact:error), so a broken version says why.
const ERRORS = `<script>(()=>{const show=(m)=>{parent.postMessage({type:"artifact:error",message:String(m)},"*");const p=document.createElement("pre");p.style.cssText="margin:0;padding:12px;color:#c00;white-space:pre-wrap;font:12px ui-monospace,monospace";p.textContent=String(m);document.body.prepend(p)};addEventListener("error",(e)=>show(e.error?.stack||e.message));addEventListener("unhandledrejection",(e)=>show(e.reason?.stack||e.reason))})()</script>`;

const errorPage = (message) => `<!doctype html><html><head>${BASE}</head><body><pre style="margin:0;padding:12px;color:#c00;white-space:pre-wrap;font:12px ui-monospace,monospace">${message.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</pre><script>parent.postMessage({type:"artifact:error",message:${script(message)}},"*")</script></body></html>`;

export const makeRenderer = (dir) => {
	const require = createRequire(join(web(dir), "x.js"));
	runtime = { ...RUNTIME, ...Object.fromEntries(uiNames(dir).map((n) => [`@/components/ui/${n}`, "ui.js"])) };
	let esbuild, tailwind, themed, uiSource, scanner;
	const tools = async () => {
		esbuild ??= await import(join(web(dir), "esbuild", "lib", "main.js"));
		if (!tailwind) {
			const { compile } = await import(join(web(dir), "tailwindcss", "dist", "lib.mjs"));
			const twDir = join(web(dir), "tailwindcss");
			tailwind = await compile('@import "tailwindcss";', {
				base: twDir,
				loadStylesheet: async () => ({ path: join(twDir, "index.css"), base: twDir, content: await readFile(join(twDir, "index.css"), "utf8") }),
			});
		}
		scanner ??= (() => {
			try {
				const { Scanner } = require("@tailwindcss/oxide");
				return (content, extension) => new Scanner({}).scanFiles([{ content, extension }]);
			} catch {
				return (content) => content.split(/[\s"'`{}<>=;]+/).filter(Boolean);
			}
		})();
		return { esbuild, tailwind, scanner };
	};
	// log's own index.css, compiled once: its imports resolved from web/, the Geist font left to the system's sans.
	const themedTools = async () => {
		await tools();
		if (!themed) {
			const { compile } = await import(join(web(dir), "tailwindcss", "dist", "lib.mjs"));
			const src = join(dir, "web", "src");
			const files = {
				tailwindcss: join(web(dir), "tailwindcss", "index.css"),
				"./typeset.css": join(src, "typeset.css"),
				"tw-animate-css": join(web(dir), "tw-animate-css", "dist", "tw-animate.css"),
				"shadcn/tailwind.css": join(web(dir), "shadcn", "dist", "tailwind.css"),
			};
			themed = await compile(await readFile(join(src, "index.css"), "utf8"), {
				base: src,
				loadStylesheet: async (id) => {
					const path = files[id];
					return path ? { path, base: join(path, ".."), content: await readFile(path, "utf8") } : { path: id, base: src, content: "" };
				},
			});
			uiSource = (await Promise.all(uiNames(dir).map((n) => readFile(join(src, "components", "ui", `${n}.tsx`), "utf8")))).join("\n");
		}
		return { themed, uiSource };
	};
	// The Tailwind CSS for exactly the classes a source uses: web/'s Tailwind v4, compiled per version and cached, so
	// any class works (arbitrary values too) and the frame carries a few KB rather than a whole prebuilt sheet.
	const css = async (source, extension) => {
		const { tailwind, scanner } = await tools();
		if (!USES_UI.test(source)) return tailwind.build(scanner(source, extension));
		const { themed, uiSource } = await themedTools();
		return themed.build([...scanner(source, extension), ...scanner(uiSource, "tsx")]);
	};
	const frame = async (type, source) => {
		if (type === "react") {
			const { esbuild } = await tools();
			let code;
			try {
				code = (await esbuild.transform(source, { loader: "tsx", jsx: "automatic", format: "esm", target: "es2022", sourcefile: "artifact.tsx" })).code;
			} catch (e) {
				return errorPage(e.message);
			}
			const flow = /["']@xyflow\/react["']|["']reactflow["']/.test(source) ? `<link rel="stylesheet" href="${ORIGIN}/artifact-runtime/xyflow.css">` : "";
			const dark = USES_UI.test(source) ? DARK : "";
			return `<!doctype html><html><head>${BASE}${dark}${importMap()}${flow}<style>${await css(source, "tsx")}</style>${ERRORS}</head><body><div id="root"></div><script type="module">
const url = URL.createObjectURL(new Blob([${script(code)}], { type: "text/javascript" }));
const [{ createElement }, { createRoot }, m] = await Promise.all([import("react"), import("react-dom/client"), import(url)]);
if (typeof m.default !== "function") throw new Error("The artifact has no default export (a React component).");
createRoot(document.getElementById("root")).render(createElement(m.default));
</script></body></html>`;
		}
		if (type === "html") {
			const head = `${BASE}${importMap()}<style>${await css(source, "html")}</style>${ERRORS}`;
			return /<head[^>]*>/i.test(source) ? source.replace(/<head[^>]*>/i, (h) => h + head) : `<!doctype html><html><head>${head}</head><body>${source}</body></html>`;
		}
		if (type === "svg")
			return `<!doctype html><html><head>${BASE}<style>body{display:grid;place-items:center;min-height:100vh}svg{max-width:100%;height:auto}</style></head><body>${source}</body></html>`;
		return undefined; // markdown and code render in the view itself
	};
	return { frame };
};
