// CDP check for the contents list (briefs/BRIEF-md-toc.md) in headless Chrome at 1280 and 390 px, for the share (built from
// the live artifact with share/build.mjs, served locally) and, given a vite dev server proxying a live log, the viewer
// (artifact 107736 opened; its source gets an empty <div class="toc"> on the way in if it has none; nothing is written).
// Shots go to ~/Workers/shots/md-toc/. Usage: node scripts/md-toc-view.mjs [viewer url] [artifact id]
import { execFileSync, spawn } from "node:child_process"
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "../..")
const viewer = process.argv[2]
const id = Number(process.argv[3] ?? 107736)
const shots = join(homedir(), "Workers/shots/md-toc")
mkdirSync(shots, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let fail = 0
const check = (ok, msg) => (console.log(`${ok ? "ok  " : "FAIL"} ${msg}`), ok || fail++)

execFileSync(process.execPath, [join(root, "share/build.mjs"), String(id)], { stdio: "inherit" })
const files = createServer((req, res) => {
  const p = join(root, "share/out", decodeURIComponent(req.url.split("?")[0]))
  const f = p.endsWith("/") ? p + "index.html" : p
  if (!existsSync(f)) return (res.statusCode = 404, res.end())
  res.setHeader("content-type", { ".html": "text/html", ".json": "application/json" }[extname(f)] ?? "application/octet-stream")
  createReadStream(f).pipe(res)
}).listen(0)
await new Promise((r) => files.once("listening", r))

const port = 9400 + Math.floor(Math.random() * 400)
const profile = mkdtempSync(join(tmpdir(), "md-toc-"))
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--headless=new", "--no-first-run", "about:blank"], { stdio: "ignore" })
try {
  let tabs
  for (let i = 0; i < 50 && !tabs; i++) try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json() } catch { await sleep(200) }
  const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let n = 0
  const pending = new Map(), listeners = []
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    if (d.id) (pending.get(d.id)?.(d), pending.delete(d.id))
    else for (const l of listeners) l(d)
  }
  const send = (method, params = {}) => new Promise((r) => { const i = ++n; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
    return r.result.result.value
  }
  const shoot = async (file) => writeFileSync(join(shots, file), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"))
  // In the page: the visible toc, its scroller, and helpers (window.__toc).
  const setup = `(() => {
    const toc = [...document.querySelectorAll(".toc")].find((t) => t.getBoundingClientRect().height > 0)
    if (!toc) return false
    let s = toc.parentElement
    while (s && !(s.scrollHeight > s.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement
    window.__toc = toc
    window.__scroller = s || document.scrollingElement
    window.__scrollTo = (y) => { window.__scroller.scrollTop = y }
    window.__current = () => [...toc.querySelectorAll("a[aria-current]")].filter((a) => a.getBoundingClientRect().width > 0).map((a) => a.textContent).join("|")
    return true
  })()`
  const wait = async (what) => { for (let i = 0; i < 60; i++) { if (await ev(setup)) return true; await sleep(500) } check(false, `${what}: no toc div on screen`); return false }

  async function checks(name, w) {
    if (!(await wait(name))) return
    await ev(`__scrollTo(0)`); await sleep(500)
    if (w >= 1000) {
      const g = JSON.parse(await ev(`(() => { const side = __toc.querySelector(".toc-side"), fold = __toc.querySelector(".toc-fold"); const r = side.getBoundingClientRect(); const col = [...__toc.parentElement.querySelectorAll("p")].map((p) => p.getBoundingClientRect().right).reduce((a, b) => Math.max(a, b), 0); const cs = getComputedStyle(__toc); return JSON.stringify({ side: [r.left, r.top, r.width, r.height], sideShown: getComputedStyle(side).display !== "none" && r.height > 0, foldShown: getComputedStyle(fold).display !== "none", colRight: col, winW: innerWidth, docW: document.documentElement.scrollWidth, fs: getComputedStyle(side.querySelector("a")).fontSize, pos: cs.position, boxBorder: cs.borderTopWidth + " " + cs.backgroundColor, links: side.querySelectorAll("a").length, heads: [...__toc.querySelectorAll("a")].filter((a, i) => i < side.querySelectorAll("a").length).map((a) => a.getAttribute("href")) }) })()`))
      check(g.sideShown && !g.foldShown, `${name}: the sidebar list shows, the fold doesn't`)
      check(g.side[0] > g.colRight && g.side[0] + g.side[2] <= g.winW, `${name}: beside the column, not over it (toc ${Math.round(g.side[0])}–${Math.round(g.side[0] + g.side[2])}, text ends ${Math.round(g.colRight)}, window ${g.winW})`)
      check(g.side[1] < 400, `${name}: top right (top ${Math.round(g.side[1])} px)`)
      check(g.fs === "12px", `${name}: 12 px type (${g.fs})`)
      check(g.boxBorder === "0px rgba(0, 0, 0, 0)", `${name}: no border or fill (${g.boxBorder})`)
      check(g.docW <= g.winW, `${name}: no sideways page scroll (${g.docW} <= ${g.winW})`)
      check(g.heads.every((h) => h.startsWith("#user-content-")), `${name}: ${g.links} links, each to a prefixed id`)
      const cur0 = await ev(`__current()`)
      check(!!cur0, `${name}: a current mark at the top (${cur0})`)
      await shoot(`${name}-top.png`)
      await ev(`__scrollTo(3000)`); await sleep(1200)
      const after = JSON.parse(await ev(`(() => { const r = __toc.querySelector(".toc-side").getBoundingClientRect(); return JSON.stringify({ top: r.top, bottom: r.bottom, vh: innerHeight, cur: __current(), y: __scroller.scrollTop }) })()`))
      check(after.y > 2000, `${name}: scrolled (${Math.round(after.y)} px)`)
      check(after.top >= 0 && after.bottom <= after.vh + 1 && after.bottom > 0, `${name}: still visible after scrolling 3000 px (top ${Math.round(after.top)})`)
      check(!!after.cur && after.cur !== cur0, `${name}: the current mark moved (${cur0} → ${after.cur})`)
      const cols = await ev(`(() => { const a = [...__toc.querySelectorAll(".toc-side a")]; const on = a.find((x) => x.hasAttribute("aria-current")), off = a.find((x) => !x.hasAttribute("aria-current")); return JSON.stringify([getComputedStyle(on).color, off && getComputedStyle(off).color]) })()`)
      check(JSON.parse(cols)[0] !== JSON.parse(cols)[1], `${name}: current and the rest differ in colour ${cols}`)
      await shoot(`${name}-scrolled.png`)
      // Click the last link: its heading comes to the top of the view.
      await ev(`__scrollTo(0)`); await sleep(800)
      const target = await ev(`(() => { const a = [...__toc.querySelectorAll(".toc-side a")].pop(); const href = a.getAttribute("href"); window.__target = [...document.querySelectorAll("[id='" + href.slice(1) + "']")].find((h) => h.getBoundingClientRect().height > 0); const r = a.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, text: a.textContent, href }) })()`)
      const t = JSON.parse(target)
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: t.x, y: t.y })
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: t.x, y: t.y, button: "left", clickCount: 1 })
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: t.x, y: t.y, button: "left", clickCount: 1 })
      await sleep(1800)
      const hit = JSON.parse(await ev(`JSON.stringify({ top: __target.getBoundingClientRect().top, cur: __current(), text: __target.textContent, vh: innerHeight, end: __scroller.scrollTop + __scroller.clientHeight >= __scroller.scrollHeight - 2 })`))
      check(hit.top >= -2 && (hit.top < 150 || (hit.end && hit.top < hit.vh)), `${name}: click on "${t.text}" scrolled its heading to the top (${Math.round(hit.top)} px)`)
      check(hit.cur === t.text || hit.cur.includes(t.text.slice(0, 10)), `${name}: and it is the current one (${hit.cur})`)
      await shoot(`${name}-clicked.png`)
    } else {
      const g = JSON.parse(await ev(`(() => { const fold = __toc.querySelector(".toc-fold"), side = __toc.querySelector(".toc-side"); const sum = fold.querySelector("summary"); const ul = fold.querySelector("ul"); return JSON.stringify({ sideShown: getComputedStyle(side).display !== "none", sum: sum.textContent, sumShown: sum.getBoundingClientRect().height > 0, open: fold.open, ulShown: ul.checkVisibility(), h: fold.getBoundingClientRect().height, docW: document.documentElement.scrollWidth, winW: innerWidth }) })()`))
      check(!g.sideShown && g.sumShown && g.sum === "Contents", `${name}: one "Contents" line (${g.sum}, ${Math.round(g.h)} px tall)`)
      check(!g.open && !g.ulShown, `${name}: closed, the list hidden`)
      check(g.docW <= g.winW, `${name}: no sideways page scroll (${g.docW} <= ${g.winW})`)
      await shoot(`${name}-closed.png`)
      const p = JSON.parse(await ev(`(() => { const r = __toc.querySelector("summary").getBoundingClientRect(); return JSON.stringify({ x: r.left + 20, y: r.top + r.height / 2 }) })()`))
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 })
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 })
      await sleep(600)
      const o = JSON.parse(await ev(`(() => { const f = __toc.querySelector(".toc-fold"); return JSON.stringify({ open: f.open, ulShown: f.querySelector("ul").checkVisibility(), n: f.querySelectorAll("a").length }) })()`))
      check(o.open && o.ulShown, `${name}: tapping Contents opens the list (${o.n} links)`)
      await shoot(`${name}-open.png`)
    }
  }

  await send("Target.setDiscoverTargets", { discover: true })
  const sizes = [["1280", 1280, 800], ["390", 390, 844]]
  for (const [name, w, h] of sizes) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 })
    await send("Page.navigate", { url: `http://localhost:${files.address().port}/${id}/` })
    await sleep(1500)
    await checks(`share ${name}`, w)
  }

  if (viewer) {
    await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }, { urlPattern: `*/api/artifacts/${id}*`, requestStage: "Response" }] })
    const origin = new URL(process.env.LOG_ORIGIN ?? "http://localhost:4747").origin
    listeners.push(async (d) => {
      if (d.method !== "Fetch.requestPaused") return
      const { requestId, request, responseStatusCode, responseHeaders } = d.params
      if (responseStatusCode == null) {
        const headers = Object.entries({ ...request.headers, Origin: origin }).map(([name, value]) => ({ name, value }))
        return send("Fetch.continueRequest", { requestId, headers })
      }
      const b = await send("Fetch.getResponseBody", { requestId })
      let text = b.result.base64Encoded ? Buffer.from(b.result.body, "base64").toString("utf8") : b.result.body
      try {
        const j = JSON.parse(text)
        if (typeof j.source === "string" && !/class="toc"/.test(j.source)) j.source = j.source.replace(/^(# .*\n)/m, '$1\n<div class="toc"></div>\n')
        text = JSON.stringify(j)
      } catch {}
      send("Fetch.fulfillRequest", { requestId, responseCode: responseStatusCode, responseHeaders, body: Buffer.from(text).toString("base64") })
    })
    for (const [name, w, h] of sizes) {
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 })
      await send("Page.navigate", { url: viewer })
      await sleep(2500)
      await ev(`import("/src/components/ArtifactCard.tsx").then((m) => m.openArtifact(${id}))`)
      await sleep(1000)
      if (w < 500) await ev(`[...document.querySelectorAll("button,[role=tab]")].find((b) => /^artifact$/i.test(b.textContent.trim()))?.click()`)
      await sleep(1500)
      await checks(`viewer ${name}`, w)
    }
  }
} finally {
  chrome.kill()
  files.close()
  rmSync(join(root, "share/out", String(id)), { recursive: true, force: true })
  rmSync(profile, { recursive: true, force: true })
}
console.log(fail ? `${fail} FAILED` : "all passed")
process.exit(fail ? 1 : 0)
