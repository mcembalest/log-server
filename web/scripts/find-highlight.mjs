// CDP check for the Find highlight layer (components/ArtifactView FindLayer): against a running vite dev server
// (default http://localhost:5199, proxying a live log), open the test artifact (argv or LOG_TEST_ARTIFACT) in edit mode, ⌘F, type "Rust", and assert a
// <mark> exists, sits inside the textarea's visible rect after Next, and the Find input keeps focus. Shots go to
// ~/Workers/shots/find-highlight/. Never saves. Usage: node scripts/find-highlight.mjs [url] [artifact id]
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const url = process.argv[2] ?? "http://localhost:5199"
const id = Number(process.argv[3] ?? process.env.LOG_TEST_ARTIFACT)
if (!id) throw new Error("usage: node scripts/find-highlight.mjs [url] <artifact id> (or LOG_TEST_ARTIFACT)")
const out = join(homedir(), "Workers/shots/find-highlight")
mkdirSync(out, { recursive: true })
const port = 9400 + Math.floor(Math.random() * 400)
const profile = mkdtempSync(join(tmpdir(), "find-hl-"))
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
  for (const [name, w, h] of [["desktop", 1280, 800], ["390", 390, 844]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 })
    await send("Page.navigate", { url })
    await sleep(2500)
    await ev(`import("/src/components/ArtifactCard.tsx").then((m) => m.openArtifact(${id}))`)
    await sleep(1000)
    if (w < 500) await ev(`[...document.querySelectorAll("button,[role=tab]")].find((b) => /^artifact$/i.test(b.textContent.trim()))?.click()`)
    for (let i = 0; i < 60; i++) {
      if (await ev(`[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Edit" && !b.disabled)`)) break
      await sleep(500)
    }
    await ev(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Edit")?.click()`)
    await sleep(1500)
    check(await ev(`!!document.querySelector("[data-artifact-editor]")`), `${name}: editor open`)
    await ev(`document.querySelector("[data-artifact-editor]").focus()`)
    await key("f", 4)
    await sleep(400)
    await send("Input.insertText", { text: "Rust" })
    await sleep(600)
    await ev(`document.querySelector("[data-find-next]").click()`)
    await sleep(600)
    const r = JSON.parse(await ev(`(() => {
      const ta = document.querySelector("[data-artifact-editor]").getBoundingClientRect()
      const cur = document.querySelector("mark[data-find-mark=current]")?.getBoundingClientRect()
      return JSON.stringify({ marks: document.querySelectorAll("[data-find-layer] mark").length, ta, cur: cur && { top: cur.top, bottom: cur.bottom, left: cur.left, right: cur.right },
        active: document.activeElement?.hasAttribute("data-find-input"), count: document.querySelector("[data-find-count]")?.textContent })
    })()`))
    check(r.marks > 0, `${name}: ${r.marks} mark elements (${r.count})`)
    check(!!r.cur && r.cur.top >= r.ta.top && r.cur.bottom <= r.ta.bottom && r.cur.left >= r.ta.left && r.cur.right <= r.ta.right, `${name}: current mark inside the textarea rect ${JSON.stringify(r.cur)}`)
    check(r.active, `${name}: Find input keeps focus`)
    const shot = await send("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(out, `find-highlight-${name}.png`), Buffer.from(shot.result.data, "base64"))
  }
} finally {
  chrome.kill()
}
console.log(fail ? `${fail} FAILED` : "all passed")
process.exit(fail ? 1 : 0)
