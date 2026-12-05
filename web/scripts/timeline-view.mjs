// CDP checks for the history timeline (lib/timeline.js), in headless Chrome at 1280 and
// 390 px. The share: scripts/fixtures/timeline.md and two variants (a "~1677" row with no picture plus an extra column; only
// two rows) are built with share/build.mjs against a stub server and served locally. The viewer (when a vite dev server is
// given, e.g. http://localhost:5199 proxying a live log): the test artifact (LOG_TEST_ARTIFACT) is opened with its History table wrapped in
// <div class="timeline"> on the way in (the artifact itself is not changed). Shots go to ~/Workers/shots/timeline-what/.
// Usage: node scripts/timeline-view.mjs [viewer url]
import { execFile, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "../..")
const viewer = process.argv[2]
const TEST_ARTIFACT = Number(process.env.LOG_TEST_ARTIFACT) // the viewer checks need one; the share checks don't
const shots = join(homedir(), "Workers/shots/timeline-what")
mkdirSync(shots, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let fail = 0
const check = (ok, msg) => (console.log(`${ok ? "ok  " : "FAIL"} ${msg}`), ok || fail++)

// The fixture and its variants.
const base = readFileSync(join(here, "fixtures/timeline.md"), "utf8")
const lines = base.split("\n")
const t0 = lines.findIndex((l) => l.startsWith("| Date |"))
const t1 = lines.findIndex((l, i) => i > t0 && !l.startsWith("|"))
const head = lines.slice(t0, t0 + 2), body = lines.slice(t0 + 2, t1)
const withTable = (rows) => [...lines.slice(0, t0), ...rows, ...lines.slice(t1)].join("\n")
const extra = withTable([
  head[0] + " Note |",
  head[1] + "---|",
  "| ~1677 | | Leibniz | [Characteristica universalis](https://plato.stanford.edu/entries/leibniz-logic-influence/) | |",
  ...body.map((r, i) => r + (i === 3 ? " An added column |" : " |")),
])
const two = withTable([...head, body[0], body[body.length - 1]])
const variants = { full: [base, 991001, body.length], extra: [extra, 991002, body.length + 1], two: [two, 991003, 2] }
// The row of labels above the axis (lib/timeline.js "What"): a What column with links and another column after it; no What
// header (the last column is used); pictures in some rows only. [source, id, rows, the column whose text is wanted above]
const cellsOf = body.map((r) => r.split("|").slice(1, -1).map((s) => s.trim())) // date, picture, who, what
const table = (cols, row) => [`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`, ...cellsOf.map(row)]
const whatVariants = {
  "what-links": [withTable(table(["Date", "Who", "What", "Note"], (c, i) => `| ${c[0]} | ${c[2]} | ${c[3]} | note ${i} |`)), 991004, body.length, 2],
  "what-last": [withTable(table(["Date", "Who", "Detail"], (c) => `| ${c[0]} | ${c[2]} | ${c[3]} |`)), 991005, body.length, 2],
  "what-pics": [withTable(table(["Date", "", "Who", "What"], (c, i) => `| ${c[0]} | ${i % 3 ? "" : c[1]} | ${c[2]} | ${c[3]} |`)), 991006, body.length, 3],
  "what-full": [base, 991001, body.length, 3],
}
for (const [k, v] of Object.entries(whatVariants)) if (k !== "what-full") variants[k] = v

// Build each variant's share.
const stub = createServer((req, res) => {
  const v = Object.values(variants).find(([, id]) => req.url === `/api/artifacts/${id}`)
  if (v) res.setHeader("content-type", "application/json"), res.end(JSON.stringify({ type: "markdown", version: 1, title: "Timeline", source: v[0] }))
  else (res.statusCode = 404), res.end()
}).listen(0)
await new Promise((r) => stub.once("listening", r))
try {
  for (const [, id] of Object.values(variants))
    await new Promise((ok, no) => execFile(process.execPath, [join(root, "share/build.mjs"), String(id)], { env: { ...process.env, LOG_URL: `http://localhost:${stub.address().port}` } }, (e, o, err) => (e ? no(new Error(err || e.message)) : ok(o))))
} finally {
  stub.close()
}
const types = { ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" }
const files = createServer((req, res) => {
  const p = join(root, "share/out", decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/\/$/, "/index.html"))
  if (!p.startsWith(join(root, "share/out")) || !existsSync(p)) return (res.statusCode = 404), res.end()
  res.setHeader("content-type", types[extname(p)] ?? "application/octet-stream")
  res.end(readFileSync(p))
}).listen(0)
await new Promise((r) => files.once("listening", r))
const shareUrl = (id) => `http://localhost:${files.address().port}/${id}/`

const port = 9400 + Math.floor(Math.random() * 400)
const profile = mkdtempSync(join(tmpdir(), "timeline-"))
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
    // __T: the timeline on screen (the viewer may keep a hidden second rendering of the same artifact).
    const pick = `window.__T = window.__T?.isConnected && window.__T.getBoundingClientRect().height > 0 ? window.__T : [...document.querySelectorAll(".tl")].find((t) => t.getBoundingClientRect().height > 0)`
    const r = await send("Runtime.evaluate", { expression: `(${pick}, ${expression})`, awaitPromise: true, returnByValue: true })
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
    return r.result.result.value
  }
  const key = async (k) => {
    const code = { " ": "Space" }[k] ?? k
    const vk = { ArrowLeft: 37, ArrowRight: 39, " ": 32 }[k]
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk })
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk })
  }
  const stageNow = () => ev(`(() => { const l = [...__T.querySelectorAll(".tl-layer")].pop(); return l ? l.querySelector(".tl-date").textContent + " " + (l.querySelector(".tl-col")?.textContent ?? "") : "" })()`)
  const geo = async () => JSON.parse(await ev(`JSON.stringify((() => { const t = __T.querySelector(".tl-track").getBoundingClientRect(); const ax = __T.querySelector(".tl-svg line"); return { left: t.left, top: t.top, width: t.width, ya: t.top + Number(ax.getAttribute("y1")) } })())`))
  await send("Target.setDiscoverTargets", { discover: true })

  // Run the checks on the page now loaded. rowsWanted: the number of table rows.
  async function checks(name, w, rowsWanted, { pairs = true, links = true } = {}) {
    await ev(`__T.scrollIntoView({ block: "start" })`)
    await sleep(600)
    const marks = await ev(`__T.querySelectorAll(".tl-mark, .tl-dot").length`)
    check(marks === rowsWanted, `${name}: ${marks} markers for ${rowsWanted} rows`)
    check(await ev(`getComputedStyle([...__T.parentElement.children].find((c) => c !== __T)).display === "none"`), `${name}: the source table is hidden on screen`)
    const docW = await ev(`document.documentElement.scrollWidth`), winW = await ev(`innerWidth`)
    check(docW <= winW, `${name}: no horizontal page scroll (${docW} <= ${winW})`)
    const h = await ev(`__T.getBoundingClientRect().height`)
    if (w < 500) check(h <= 0.7 * (await ev("innerHeight")), `${name}: timeline ${Math.round(h)} px tall, under 70% of the view`)

    // Arrow keys: from the first row, every row in turn.
    await ev(`__T.focus()`)
    for (let i = 0; i < rowsWanted + 2; i++) await key("ArrowLeft")
    const byKey = new Set([await stageNow()])
    for (let i = 0; i < rowsWanted + 2; i++) (await key("ArrowRight"), byKey.add(await stageNow()))
    check(byKey.size === rowsWanted, `${name}: arrow keys reach ${byKey.size}/${rowsWanted} rows`)

    // Hover (mouse) or tap (touch) along the axis, 2 px at a time.
    const g = await geo()
    const reached = new Set()
    if (w >= 500) {
      for (let x = 0; x <= g.width; x += 2) {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: g.left + x, y: g.ya - 2 })
        reached.add(await stageNow())
      }
      check(reached.size === rowsWanted, `${name}: hover reaches ${reached.size}/${rowsWanted} rows`)
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 })
    } else {
      // Tap each row's marker where it is drawn now; a far one (small, crowded) may take a second or third tap as the
      // focus glides toward it and spreads its neighbours.
      await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
      if (process.env.TL_DEBUG) await ev(`window.__ev = []; for (const t of ["pointerdown","pointerup","pointermove","pointercancel","pointerenter","click"]) __T.querySelector(".tl-track").addEventListener(t, (e) => __ev.push(t + ":" + e.pointerType + ":" + Math.round(e.clientX)), true)`)
      const srcs = JSON.parse(await ev(`JSON.stringify([...__T.querySelectorAll(".tl-mark, .tl-dot")].map((m, i) => i))`))
      let taps = 0
      for (const i of srcs) {
        for (let k = 0; k < 4; k++) {
          const c = JSON.parse(await ev(`JSON.stringify((() => { const r = __T.querySelectorAll(".tl-mark, .tl-dot")[${i}].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })())`))
          await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: c.x, y: c.y }] })
          await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
          taps++
          await sleep(900)
          if (await ev(`[...__T.querySelectorAll(".tl-mark, .tl-dot")].indexOf(__T.querySelector(".tl-sel")) === ${i}`)) { reached.add(i); break }
          if (process.env.TL_DEBUG) console.log("tap", i, k, Math.round(c.x), await ev(`[...__T.querySelectorAll(".tl-mark, .tl-dot")].indexOf(__T.querySelector(".tl-sel"))`), await ev(`[...__T.querySelectorAll(".tl-mark, .tl-dot")].map((m, j) => { const r = m.getBoundingClientRect(); return j + ":" + Math.round(r.left) + "-" + Math.round(r.right) }).join(" ")`))
        }
      }
      check(reached.size === rowsWanted, `${name}: tap reaches ${reached.size}/${rowsWanted} rows (${taps} taps)`)
      // A horizontal drag scrubs: the selection changes along the way.
      const seen = new Set()
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: g.left + 10, y: g.ya - 2 }] })
      for (let x = 10; x < g.width; x += 12) (await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g.left + x, y: g.ya - 2 }] }), seen.add(await stageNow()))
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      check(seen.size >= Math.min(rowsWanted, 5), `${name}: a drag scrubs through ${seen.size} rows`)
    }

    // Same-date pairs: with either one selected (focus glided to it), their pictures don't overlap.
    if (pairs) {
      const dup = JSON.parse(await ev(`JSON.stringify((() => { const d = [...__T.parentElement.querySelectorAll("tbody tr")].map((tr) => tr.cells[0].textContent.trim()); return d.filter((x, i) => d.indexOf(x) !== i) })())`))
      for (const year of dup) {
        for (const pick of [0, 1]) {
          await ev(`__T.focus()`)
          for (let i = 0; i < rowsWanted + 2; i++) await key("ArrowLeft")
          let hits = 0
          for (let i = 0; i < rowsWanted && !(String(await stageNow()).startsWith(year + " ") && hits++ === pick); i++) await key("ArrowRight")
          await sleep(1500)
          const r = JSON.parse(await ev(`JSON.stringify((() => {
            const srcs = [...__T.parentElement.querySelectorAll("tbody tr")].filter((tr) => tr.cells[0].textContent.trim() === "${year}").map((tr) => tr.querySelector("img")?.src)
            return srcs.map((s) => { const m = [...__T.querySelectorAll(".tl-mark")].find((i) => i.src === s).getBoundingClientRect(); return [m.left, m.right, m.top, m.bottom] })
          })())`))
          const [a, b] = r
          const overlap = Math.min(a[1], b[1]) - Math.max(a[0], b[0])
          check(overlap <= 0.5, `${name}: ${year} pair, ${pick ? "second" : "first"} selected: pictures apart (${Math.round(a[0])}–${Math.round(a[1])}, ${Math.round(b[0])}–${Math.round(b[1])})`)
          if (year === dup[0] && pick === 0) {
            const shot = await send("Page.captureScreenshot", { format: "png" })
            writeFileSync(join(shots, `${name.replace(/ /g, "-")}-pair.png`), Buffer.from(shot.result.data, "base64"))
          }
        }
      }
    }

    // Links in the stage open in a new tab.
    if (links) {
      const a = JSON.parse(await ev(`JSON.stringify((() => { const as = [...[...__T.querySelectorAll(".tl-layer")].pop().querySelectorAll("a")]; const r = as[0]?.getBoundingClientRect(); return { n: as.length, blank: as.every((x) => x.target === "_blank"), href: as[0]?.href, x: r && r.left + r.width / 2, y: r && r.top + r.height / 2 } })())`))
      check(a.n > 0 && a.blank, `${name}: ${a.n} stage link(s), target _blank`)
      if (a.n) {
        const opened = new Promise((r) => { const l = (d) => d.method === "Target.targetCreated" && d.params.targetInfo.type === "page" && r(d.params.targetInfo); listeners.push(l); setTimeout(() => r(null), 4000) })
        if (w >= 500) {
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y })
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", clickCount: 1 })
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: a.x, y: a.y, button: "left", clickCount: 1 })
        } else {
          await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: a.x, y: a.y }] })
          await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
        }
        const t = await opened
        check(!!t, `${name}: tapping the stage link opens a new tab (${t?.url || a.href})`)
        if (t) await send("Target.closeTarget", { targetId: t.targetId })
      }
    }
    await send("Emulation.setTouchEmulationEnabled", { enabled: false })
  }

  // The labels above the axis: present, plain text, in step with the names below as the focus
  // moves, never overlapping each other or a picture. col: the cell index whose text they show.
  async function whatChecks(name, rowsWanted, col) {
    await ev(`__T.scrollIntoView({ block: "start" })`)
    await sleep(600)
    const snap = () => ev(`JSON.stringify((() => {
      const box = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom } }
      const track = box(__T.querySelector(".tl-track"))
      const wanted = new Set([...__T.parentElement.querySelectorAll("tbody tr")].map((tr) => tr.cells[${col}].textContent.replace(/\\s+/g, " ").trim()))
      const vis = (e) => Number(getComputedStyle(e).opacity) > 0.5
      const whats = [...__T.querySelectorAll(".tl-what")]
      const rows = [...__T.querySelectorAll(".tl-name")].filter((e) => !e.classList.contains("tl-what"))
      const pics = [...__T.querySelectorAll(".tl-mark")].filter((e) => Number(getComputedStyle(e).opacity) > 0.05).map(box)
      return {
        n: whats.length, kids: whats.filter((e) => e.children.length).length,
        shown: whats.filter(vis).length, sel: whats.filter((e) => e.classList.contains("tl-on")).map((e) => vis(e) ? e.textContent : null),
        selAt: whats.map((e) => e.classList.contains("tl-on") ? e.textContent : "").join(""),
        unknown: whats.filter(vis).map((e) => e.textContent.replace(/…$/, "")).filter((s) => ![...wanted].some((w) => w.startsWith(s))),
        colors: [...new Set(whats.filter(vis).map((e) => getComputedStyle(e).color + (e.classList.contains("tl-on") ? "!" : "")))],
        font: [...new Set(whats.concat(rows).map((e) => getComputedStyle(e).fontSize))],
        boxes: whats.concat(rows).map((e) => ({ w: e.classList.contains("tl-what"), v: vis(e), ...box(e) })),
        track, pics, idx: whats.map((e, i) => [i, e.getBoundingClientRect().left + e.getBoundingClientRect().width / 2, vis(e)]),
        names: rows.map((e, i) => [i, e.getBoundingClientRect().left + e.getBoundingClientRect().width / 2, vis(e)]),
        bg: whats.map((e) => getComputedStyle(e).backgroundColor + getComputedStyle(e).borderTopWidth).filter((s) => s !== "rgba(0, 0, 0, 0)0px").length,
      }
    })())`)
    let s = JSON.parse(await snap())
    check(s.n === rowsWanted, `${name}: ${s.n} labels above for ${rowsWanted} rows`)
    check(s.kids === 0, `${name}: the labels above are plain text (no links or elements inside)`)
    check(s.shown > 0 && s.unknown.length === 0, `${name}: ${s.shown} shown, all from the expected column${s.unknown.length ? " (not: " + s.unknown.join("; ") + ")" : ""}`)
    check(s.bg === 0 && s.font.length === 1 && s.font[0] === "13px", `${name}: no boxes or fills, same type as the names (${s.font})`)
    let overlaps = 0, picHits = 0, selHidden = 0, offTrack = 0, notInStep = 0, moved = 0, steps = 0
    let prev = null
    await ev(`__T.focus()`)
    for (let i = 0; i < rowsWanted + 2; i++) await key("ArrowLeft")
    await sleep(900)
    for (let k = 0; k < rowsWanted; k += k < 2 ? 1 : 2) {
      s = JSON.parse(await snap())
      const vis = s.boxes.filter((b) => b.w && b.v)
      for (let a = 0; a < vis.length; a++) {
        const p = vis[a]
        if (p.l < s.track.l - 0.5 || p.r > s.track.r + 0.5) offTrack++
        for (let b = a + 1; b < vis.length; b++) if (p.l < vis[b].r && vis[b].l < p.r) overlaps++
        for (const q of s.pics) if (p.l < q.r && q.l < p.r && p.t < q.b && q.t < p.b) picHits++
      }
      if (!s.sel.length || s.sel.some((x) => !x)) selHidden++
      // In step: a row's label above and its name below share a centre unless one is held against the track's edge.
      for (let i = 0; i < s.idx.length; i++) {
        const [, wc, wv] = s.idx[i], [, nc, nv] = s.names[i]
        const wb = s.boxes[i], nb = s.boxes[s.idx.length + i]
        const edge = (b) => b.l <= s.track.l + 0.5 || b.r >= s.track.r - 0.5
        if (wv && nv && !edge(wb) && !edge(nb) && Math.abs(wc - nc) > 1.5) notInStep++
      }
      if (prev) {
        steps++
        // Something moved: a label that was and is shown shifted, or the focused one is another (at 390 only it shows).
        if (s.selAt !== prev.selAt || s.idx.some(([i, c, v], j) => v !== prev.idx[j][2] || (v && Math.abs(c - prev.idx[j][1]) > 1))) moved++
      }
      prev = s
      await key("ArrowRight"); if (k >= 2) await key("ArrowRight")
      await sleep(900)
    }
    check(overlaps === 0, `${name}: labels above never overlap each other (${overlaps})`)
    check(picHits === 0, `${name}: labels above never overlap a picture (${picHits})`)
    check(offTrack === 0, `${name}: labels above stay inside the track (${offTrack})`)
    check(selHidden === 0, `${name}: the focused label above always shows (${selHidden} misses)`)
    check(notInStep === 0, `${name}: labels above and names below share their centres (${notInStep} off)`)
    check(steps === 0 || moved >= steps - 1, `${name}: labels above move as the focus steps (${moved}/${steps} steps)`)
    check(s.colors.every((c) => /^rgb\(153, 153, 153\)$|^rgb\(34, 34, 34\)!$/.test(c)), `${name}: colours ${s.colors.join(" ")}`)
  }

  const shoot = async (file) => {
    await ev(`__T.scrollIntoView({ block: "start" })`)
    await sleep(900)
    const shot = await send("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(shots, file), Buffer.from(shot.result.data, "base64"))
  }
  const sizes = [["1280", 1280, 800], ["390", 390, 844]].filter(([name]) => !process.env.TL_SIZE || process.env.TL_SIZE === name)
  for (const [name, w, h] of sizes) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 })
    for (const [v, [, id, rowsWanted]] of Object.entries(variants).filter(([v]) => !process.env.TL_VARIANT || process.env.TL_VARIANT === v)) {
      await send("Page.navigate", { url: shareUrl(id) })
      await sleep(1500)
      await shoot(`share-${v}-${name}.png`)
      if (v.startsWith("what-")) {
        await whatChecks(`share ${v} ${name}`, rowsWanted, variants[v][3])
        continue
      }
      await checks(`share ${v} ${name}`, w, rowsWanted, { pairs: v === "full", links: v !== "two" || true })
      if (v === "full") await whatChecks(`share ${v} ${name}`, rowsWanted, 3)
      if (v === "extra") {
        // The ~1677 row: a dot (no picture), first on the axis; the added column shows in its row's stage.
        await ev(`__T.focus()`)
        for (let i = 0; i < rowsWanted + 2; i++) await key("ArrowLeft")
        check(String(await stageNow()).startsWith("~1677 Leibniz"), `share extra ${name}: ~1677 row is first (${await stageNow()})`)
        await ev(`__T.blur()`)
        await shoot(`share-extra-1677-${name}.png`)
        await ev(`__T.focus()`)
        for (let i = 0; i < 4; i++) await key("ArrowRight")
        check(await ev(`[...__T.querySelectorAll(".tl-layer")].pop().textContent.includes("An added column")`), `share extra ${name}: the added column shows in the stage`)
      }
    }
    // Play: from the selected row, one step about every 2.5 s.
    await send("Page.navigate", { url: shareUrl(991001) })
    await sleep(1500)
    await ev(`__T.focus()`)
    const s0 = await stageNow()
    await key(" ")
    await sleep(2700)
    const s1 = await stageNow()
    await sleep(2600)
    const s2 = await stageNow()
    check(s0 !== s1 && s1 !== s2, `share ${name}: space plays (${s0} → ${s1} → ${s2})`)
    await key("ArrowLeft")
    await sleep(2700)
    check((await stageNow()) !== s2 && (await ev(`__T.querySelector('[data-a="play"]').textContent`)) === "▷", `share ${name}: a key stops play`)
  }

  if (viewer) {
    if (!TEST_ARTIFACT) throw new Error("the viewer checks need LOG_TEST_ARTIFACT=<artifact id>")
    // The viewer: the test artifact with its History table wrapped on the way in (read-only; nothing is written).
    await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }, { urlPattern: `*/api/artifacts/${TEST_ARTIFACT}*`, requestStage: "Response" }] })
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
        const wrap = (s) => s.replace(/(^\| Date \|[^\n]*\n(?:\|[^\n]*\n?)+)/m, '<div class="timeline">\n\n$1\n</div>\n')
        if (typeof j.source === "string") j.source = wrap(j.source)
        text = JSON.stringify(j)
      } catch {}
      send("Fetch.fulfillRequest", { requestId, responseCode: responseStatusCode, responseHeaders, body: Buffer.from(text).toString("base64") })
    })
    for (const [name, w, h] of sizes) {
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 })
      await send("Page.navigate", { url: viewer })
      await sleep(2500)
      await ev(`import("/src/components/ArtifactCard.tsx").then((m) => m.openArtifact(${TEST_ARTIFACT}))`)
      await sleep(1000)
      if (w < 500) await ev(`[...document.querySelectorAll("button,[role=tab]")].find((b) => /^artifact$/i.test(b.textContent.trim()))?.click()`)
      for (let i = 0; i < 60 && !(await ev(`!!window.__T`)); i++) await sleep(500)
      await sleep(1000)
      await shoot(`viewer-${name}.png`)
      // The live table has its own row count and columns (the What column found by header, else the last).
      const live = await ev(`__T.parentElement.querySelectorAll("tbody tr").length`)
      const whatCol = await ev(`(() => { const h = [...__T.parentElement.querySelectorAll("thead th")].map((c) => c.textContent.trim().toLowerCase()); const i = h.indexOf("what"); return i >= 0 ? i : h.length - 1 })()`)
      await checks(`viewer ${name}`, w, live, { pairs: false })
      await whatChecks(`viewer ${name}`, live, whatCol)
    }
  }
} finally {
  chrome.kill()
  files.close()
  for (const [, id] of Object.values(variants)) rmSync(join(root, "share/out", String(id)), { recursive: true, force: true })
  rmSync(profile, { recursive: true, force: true })
}
console.log(fail ? `${fail} FAILED` : "all passed")
process.exit(fail ? 1 : 0)
