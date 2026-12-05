// CDP check for HTML inside markdown artifacts against a running vite dev server (default
// http://localhost:5199, proxying a live log), open the test artifact (argv or LOG_TEST_ARTIFACT) at 1280 and 390 px; assert every tweet card is no wider than
// its column and the page doesn't scroll sideways. Shots go to ~/Workers/shots/md-html/. Usage: node scripts/md-html-view.mjs [url] [id]
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const url = process.argv[2] ?? "http://localhost:5199"
const id = Number(process.argv[3] ?? process.env.LOG_TEST_ARTIFACT)
if (!id) throw new Error("usage: node scripts/md-html-view.mjs [url] <artifact id> (or LOG_TEST_ARTIFACT)")
const out = join(homedir(), "Workers/shots/md-html")
mkdirSync(out, { recursive: true })
const port = 9400 + Math.floor(Math.random() * 400)
const profile = mkdtempSync(join(tmpdir(), "md-html-"))
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--headless=new", "--no-first-run", "about:blank"], { stdio: "ignore" })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let fail = 0
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) fail++ }
try {
  let tabs
  for (let i = 0; i < 50 && !tabs; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json() } catch { await sleep(200) } }
  const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let n = 0; const pending = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); pending.get(d.id)?.(d); pending.delete(d.id) }
  const send = (method, params = {}) => new Promise((r) => { const i = ++n; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
  const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value }
  const key = (k, mod = 0) => send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k === "f" ? "KeyF" : k, modifiers: mod, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) }).then(() => send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mod }))
  // The server only takes writes (even "open this artifact") from its own origin; the dev proxy passes this through.
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }] })
  const origin = new URL(process.env.LOG_ORIGIN ?? "http://localhost:4747").origin
  const prev = ws.onmessage
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    if (d.method !== "Fetch.requestPaused") return prev(m)
    const { requestId, request } = d.params
    const headers = Object.entries({ ...request.headers, Origin: origin }).map(([name, value]) => ({ name, value }))
    send("Fetch.continueRequest", { requestId, headers })
  }

  for (const [name, w, h] of [["1280", 1280, 800], ["390", 390, 844]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 })
    await send("Page.navigate", { url })
    await sleep(2500)
    await ev(`import("/src/components/ArtifactCard.tsx").then((m) => m.openArtifact(${id}))`)
    await sleep(1000)
    if (w < 500) await ev(`[...document.querySelectorAll("button,[role=tab]")].find((b) => /^artifact$/i.test(b.textContent.trim()))?.click()`)
    for (let i = 0; i < 90; i++) {
      if (await ev(`document.querySelectorAll("[style*=\x27flex-wrap\x27] figure.not-prose").length > 1`)) break
      await sleep(500)
    }
    await sleep(1500)
    const r = JSON.parse(await ev(`(() => {
      const cards = [...document.querySelectorAll("[style*=\x27flex-wrap\x27] figure.not-prose")]
      const inCols = cards.map((f) => ({ f: f.getBoundingClientRect().width, p: f.parentElement.getBoundingClientRect().width, flex: getComputedStyle(f.parentElement.parentElement).display === "flex" || getComputedStyle(f.parentElement).display === "flex" }))
      const scrollers = [...document.querySelectorAll("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(e).overflowX) === false && e.clientWidth > 0 && e.closest("figure.not-prose, .typeset")).length
      return JSON.stringify({ cards: inCols, docW: document.documentElement.scrollWidth, winW: innerWidth, scrollers, flexBoxes: document.querySelectorAll("[style*='flex-wrap']").length })
    })()`))
    check(r.cards.length > 0, `${name}: ${r.cards.length} tweet cards`)
    check(r.flexBoxes > 0, `${name}: ${r.flexBoxes} flex containers from raw HTML`)
    check(r.cards.every((c) => c.f <= c.p + 0.5), `${name}: every card fits its container ${JSON.stringify(r.cards.map((c) => [Math.round(c.f), Math.round(c.p)]))}`)
    check(r.docW <= r.winW, `${name}: no horizontal page scroll (${r.docW} <= ${r.winW})`)
    const shot = await send("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(out, `md-html-${name}.png`), Buffer.from(shot.result.data, "base64"))
  }
} finally {
  chrome.kill()
}
console.log(fail ? `${fail} FAILED` : "all passed")
process.exit(fail ? 1 : 0)
