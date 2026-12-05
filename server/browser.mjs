// A real browser for threads, on Cloudflare Browser Run, handed to the user only when a step needs them (sign-in, identity,
// payment). Runs on Bun (its WebSocket takes headers). One command per call; the session lives between calls.
//   bun server/browser.mjs start [url]            a new session (20 min idle); prints its id
//   bun server/browser.mjs go ID url              open url in the session's tab
//   bun server/browser.mjs look ID                the page as text: title, url, visible text, and every field and button
//                                                 with a selector to use; also a screenshot at ~/Workers/browser/ID.png
//   bun server/browser.mjs click ID selector      click it
//   bun server/browser.mjs type ID selector text  focus it and type, as keystrokes
//   bun server/browser.mjs eval ID js             run js in the page; prints the result
//   bun server/browser.mjs live ID                a Live View link for the tab (1 h) the user can open on their phone
//   bun server/browser.mjs handoff ID "what to do"  Live View link + Cloudflare's handoff; waits until the user marks it Done
//                                                 or Failed in the Live View (max 30 min), then prints the outcome
//   bun server/browser.mjs close ID
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN = execFileSync("security", ["find-generic-password", "-s", "cloudflare-api", "-w"], { encoding: "utf8" }).trim();
const H = { Authorization: `Bearer ${TOKEN}` };
const ACCOUNT = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: H })).json()).result[0].id;
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/browser-run/devtools`;
const WSS = `wss://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/browser-run/devtools/browser`;
const SHOTS = join(homedir(), "Workers", "browser");

// One CDP connection to a session's browser, attached to its first page.
const connect = async (url) => {
	const ws = new WebSocket(url, { headers: H });
	await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = () => no(new Error(`browser: can't reach ${url.replace(/\?.*/, "")}`)))));
	let n = 0;
	const waits = new Map(), events = [];
	ws.onmessage = (m) => {
		const d = JSON.parse(String(m.data));
		if (d.id && waits.has(d.id)) waits.get(d.id)(d), waits.delete(d.id);
		else if (d.method) events.forEach((f) => f(d));
	};
	const send = (method, params = {}, sessionId) =>
		new Promise((ok, no) => {
			const id = ++n;
			waits.set(id, (d) => (d.error ? no(new Error(`${method}: ${d.error.message}`)) : ok(d.result)));
			ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
		});
	const { targetInfos } = await send("Target.getTargets");
	let page = targetInfos.find((t) => t.type === "page");
	if (!page) page = { targetId: (await send("Target.createTarget", { url: "about:blank" })).targetId };
	const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
	const p = (method, params) => send(method, params, sessionId);
	await p("Page.enable");
	await p("Runtime.enable");
	return { p, ws, on: (f) => events.push(f), sessionOf: () => sessionId, close: () => ws.close() };
};
const open = (id) => connect(`${WSS}/${id}`);

const evaluate = async (c, js) => {
	const r = await c.p("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
	if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
	return r.result.value;
};
const settle = (ms = 1500) => new Promise((r) => setTimeout(r, ms));
const go = async (c, url) => (await c.p("Page.navigate", { url }), await settle(3000));

// What the model reads: visible text, cut, and the page's controls with selectors.
const LOOK = `(() => {
	const sel = (el) => el.id ? "#" + CSS.escape(el.id) : el.name ? el.tagName.toLowerCase() + "[name=" + JSON.stringify(el.name) + "]" : null;
	const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
	const controls = [...document.querySelectorAll("input, select, textarea, button, a[href], [role=button]")].filter(seen).slice(0, 120).map((el, i) => {
		const label = (el.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.placeholder || el.innerText || el.value || "").trim().slice(0, 80);
		let s = sel(el);
		if (!s) { el.setAttribute("data-log", String(i)); s = "[data-log=\\"" + i + "\\"]"; }
		return el.tagName.toLowerCase() + (el.type ? ":" + el.type : "") + "  " + s + "  " + JSON.stringify(label) + (el.tagName === "SELECT" ? "  options: " + [...el.options].slice(0, 15).map((o) => o.text.trim()).join(" | ") : "");
	});
	return "title: " + document.title + "\\nurl: " + location.href + "\\n\\n" + document.body.innerText.replace(/\\n{3,}/g, "\\n\\n").slice(0, 4000) + "\\n\\ncontrols:\\n" + controls.join("\\n");
})()`;

const center = async (c, selector) => {
	const r = await evaluate(c, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
	if (!r) throw new Error(`browser: nothing matches ${selector}`);
	return r;
};

const liveView = async (c, expiresInMs = 3_600_000) => (await c.p("Cloudflare.getLiveView", { mode: "tab", expiresInMs })).devtoolsFrontendUrl;

const [cmd, id, ...rest] = process.argv.slice(2);
const out = (s) => console.log(s);
try {
	if (cmd === "start") {
		const c = await connect(`${WSS}?keep_alive=1200000`);
		const sessions = await (await fetch(`${API}/session`, { headers: H })).json();
		const mine = sessions.sort((a, b) => b.startTime - a.startTime)[0];
		if (id) await go(c, id);
		c.close();
		out(mine.sessionId);
	} else if (!id) throw new Error("browser: give a command and a session id (see the top of server/browser.mjs)");
	else if (cmd === "close") {
		const r = await fetch(`${API}/browser/${id}`, { method: "DELETE", headers: H });
		out(r.ok ? "closed" : `close: ${r.status}`);
	} else {
		const c = await open(id);
		if (cmd === "go") await go(c, rest[0]), out(await evaluate(c, "document.title + ' · ' + location.href"));
		else if (cmd === "look") {
			const text = await evaluate(c, LOOK);
			mkdirSync(SHOTS, { recursive: true });
			writeFileSync(join(SHOTS, `${id}.png`), Buffer.from((await c.p("Page.captureScreenshot", { format: "png" })).data, "base64"));
			out(`${text}\n\nscreenshot: ${join(SHOTS, `${id}.png`)}`);
		} else if (cmd === "click") {
			const { x, y } = await center(c, rest[0]);
			for (const type of ["mousePressed", "mouseReleased"]) await c.p("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
			await settle();
			out(await evaluate(c, "document.title + ' · ' + location.href"));
		} else if (cmd === "type") {
			const [selector, ...words] = rest;
			await evaluate(c, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("nothing matches ${selector.replace(/"/g, "'")}"); el.focus(); el.select?.(); })()`);
			await c.p("Input.insertText", { text: words.join(" ") });
			out(`typed into ${selector}`);
		} else if (cmd === "eval") out(JSON.stringify(await evaluate(c, rest.join(" "))));
		else if (cmd === "live") out(await liveView(c));
		else if (cmd === "handoff") {
			const url = await liveView(c);
			out(`live: ${url}`);
			const done = new Promise((ok) => c.on((d) => d.method === "Cloudflare.handoffComplete" && ok(d.params)));
			await c.p("Cloudflare.handoff", { instructions: rest.join(" ") || "Over to you", timeout: 1_800_000 });
			const r = await done;
			out(r?.success ? "handoff: done" : `handoff: not done (${r?.reason ?? "timed out"})`);
		} else throw new Error(`browser: no command ${cmd}`);
		c.close();
	}
	process.exit(0);
} catch (e) {
	console.error(e.message ?? e);
	process.exit(1);
}
