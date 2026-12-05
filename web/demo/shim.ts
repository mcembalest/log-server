// The demo's log: answers the view's /api requests and event streams from the fixture, in the page, with no server.
// Installed before the view's modules load (demo/main.ts). Read-only: what is typed gets a short canned reply, streamed
// the way log streams one; nothing else changes. Anything under /api it doesn't know answers 404, so nothing in the
// demo ever reaches the site it is served from.
import * as F from "./fixture"

type Json = Record<string, unknown> | unknown[]
const realFetch = window.fetch.bind(window)

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const text = (body: string, type = "text/plain") => new Response(body, { headers: { "content-type": `${type}; charset=utf-8` } })
const none = (status = 404) => new Response(JSON.stringify({ error: "not in the demo" }), { status, headers: { "content-type": "application/json" } })

// ---- The event streams ----
type Listener = (data: unknown) => void
const views = new Set<Listener>() // the main /api/events streams
let open: number | null = null // the thread the view has open (the server keeps one per view)
const emit = (ev: unknown) => views.forEach((l) => l(ev))
let fontsIn: Promise<void> | undefined

class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSED = 2
  readyState = 0
  readonly url: string
  readonly withCredentials = false
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: ((e: Event) => void) | null = null
  private off?: () => void
  constructor(url: string | URL) {
    super()
    this.url = String(url)
    // The first load scrolls to the bottom once; with the font still loading, the text would reflow after it.
    fontsIn ??= document.fonts.load("15px 'Geist Variable'").then(() => undefined, () => undefined)
    fontsIn.then(() => this.start())
  }
  private send = (data: unknown) => {
    if (this.readyState !== 1) return
    const e = new MessageEvent("message", { data: JSON.stringify(data) })
    this.onmessage?.(e)
    this.dispatchEvent(e)
  }
  private start() {
    if (this.readyState === 2) return
    this.readyState = 1
    const e = new Event("open")
    this.onopen?.(e)
    this.dispatchEvent(e)
    const u = new URL(this.url, location.href)
    if (u.pathname.endsWith("/api/events")) {
      // The list first, so the chat's artifact cards are there when the first load scrolls to the bottom.
      this.send({ type: "artifact:list", artifacts: F.artifacts, rooms: F.rooms, open })
      this.send({ type: "reset", messages: state.messages, more: false, model: F.MODEL, models: F.MODELS, busy: state.busy, text: state.live, todos: F.todos, queue: [] })
      views.add(this.send)
      this.off = () => views.delete(this.send)
    } else if (u.pathname.endsWith("/api/cel/stream")) {
      const blocks = (u.searchParams.get("block") ?? "").split(",").filter(Boolean)
      const tick = () =>
        blocks.forEach((block) => {
          const info = F.sheet.blocks[block]
          if (!info) return this.send({ type: "gone", block })
          this.send({ type: "frame", block, cols: info.cols ?? 100, rows: info.rows ?? 30, vt: `\x1b[2J\x1b[H${F.screens[block] ?? ""}` })
          if (info.status) this.send({ type: "status", block, status: info.status })
        })
      tick()
    } else {
      this.readyState = 2
      const err = new Event("error")
      this.onerror?.(err)
      this.dispatchEvent(err)
    }
  }
  close() {
    this.readyState = 2
    this.off?.()
  }
}

// ---- What changes while the demo runs: the transcripts, as typed into ----
const state = { messages: [...F.mainMessages], busy: false, live: "" }
const threads: Record<number, typeof F.mainMessages> = Object.fromEntries(Object.entries(F.threads).map(([k, v]) => [k, [...v]]))
let nextId = 20_000

// A reply in pieces, a few words at a time, then the whole message: as log streams one.
function stream(reply: string, on: { live: (busy: boolean, text: string) => void; done: (text: string) => void }) {
  const words = reply.split(/(?<=\s)/)
  let i = 0
  on.live(true, "")
  setTimeout(function step() {
    i = Math.min(words.length, i + 2 + Math.floor(Math.random() * 3))
    on.live(true, words.slice(0, i).join(""))
    if (i < words.length) return void setTimeout(step, 70 + Math.random() * 60)
    setTimeout(() => {
      on.done(reply)
      on.live(false, "")
    }, 120)
  }, 600)
}

function sendMain(body: { text?: string; replyTo?: number }) {
  const text = (body.text ?? "").trim()
  if (!text) return
  const replyOf = body.replyTo !== undefined ? state.messages.find((m) => m.id === body.replyTo) : undefined
  const mine = {
    id: nextId++,
    role: "user" as const,
    text,
    at: Date.now(),
    from: "MacBook",
    ...(replyOf && { replyTo: { id: replyOf.id, author: replyOf.role === "user" ? ("me" as const) : ("log" as const), excerpt: replyOf.text.split("\n")[0].slice(0, 120) } }),
  }
  state.messages.push(mine)
  emit({ type: "message", message: mine })
  stream(F.replies[0], {
    live: (busy, t) => {
      state.busy = busy
      state.live = t
      emit({ type: "live", busy, text: t })
    },
    done: (t) => {
      const m = { id: nextId++, role: "assistant" as const, text: t, at: Date.now(), cost: 0.004 }
      state.messages.push(m)
      emit({ type: "message", message: m })
    },
  })
}

function sendThread(id: number, body: { text?: string }) {
  const text = (body.text ?? "").trim()
  if (!text) return
  const list = (threads[id] ??= [])
  const mine = { id: nextId++, role: "user" as const, text, at: Date.now(), from: "MacBook" }
  list.push(mine)
  emit({ type: "artifact:message", id, message: mine })
  stream(F.threadReply, {
    live: (busy, t) => emit({ type: "artifact:live", id, busy, text: t }),
    done: (t) => {
      const m = { id: nextId++, role: "assistant" as const, text: t, at: Date.now(), cost: 0.003 }
      list.push(m)
      emit({ type: "artifact:message", id, message: m })
    },
  })
}

function openThread(id: number | null) {
  open = id
  if (id === null) return
  setTimeout(() => {
    const meta = F.metaOf(id)
    if (meta) emit({ type: "artifact:meta", id, artifact: meta })
    emit({ type: "artifact:reset", id, messages: threads[id] ?? [], busy: false, text: "", queue: [] })
  }, 30)
}

// ---- The routes ----
const fileMeta = (path: string) => {
  const name = path.split("/").pop() ?? path
  if (F.dirs[path]) return { path, name, root: "~/Ref", size: 0, mtime: F.NOW - 864e5, kind: "dir" }
  if (F.files[path] === undefined) return undefined
  return { path, name, root: path.startsWith("~/Ref") ? "~/Ref" : "memory", size: new Blob([F.files[path]]).size, mtime: F.NOW - 864e5, kind: "markdown", type: "text/markdown" }
}
const costItems = () => ({
  at: F.NOW,
  jobs: F.jobCosts,
  todos: F.todoCosts,
  artifacts: Object.fromEntries(Object.entries(F.threadCosts)),
  rooms: Object.fromEntries(Object.entries(F.roomCosts)),
  removed: {},
})

async function route(method: string, u: URL, body: Json | undefined): Promise<Response> {
  const p = u.pathname.replace(/^.*?(\/api\/)/, "/api/")
  const q = u.searchParams
  const ok = () => json({ ok: true })
  let m: RegExpExecArray | null

  if (p === "/api/messages") return json({ messages: [], more: false })
  if (p === "/api/send" && method === "POST") return sendMain(body as { text?: string; replyTo?: number }), ok()
  if (["/api/stop", "/api/retry", "/api/steer", "/api/model", "/api/restart", "/api/use", "/api/upload", "/api/dispatch", "/api/compact"].includes(p)) return method === "GET" ? none() : ok()
  if ((m = /^\/api\/tool\/(.+)$/.exec(p))) {
    const call = F.toolCalls[decodeURIComponent(m[1])]
    return call ? json(call) : none()
  }
  if (p === "/api/trace") return none()
  if (p === "/api/context" || /^\/api\/artifacts\/\d+\/context$/.test(p)) return json(F.context)

  // Artifacts and rooms
  if (p === "/api/artifacts/open" && method === "POST") return openThread((body as { id?: number | null })?.id ?? null), ok()
  if (p === "/api/artifacts" && method === "POST") return none(403)
  if ((m = /^\/api\/artifacts\/(\d+)\/(send|retry|stop|steer)$/.exec(p))) {
    if (m[2] === "send") sendThread(Number(m[1]), body as { text?: string })
    return ok()
  }
  if ((m = /^\/api\/artifacts\/(\d+)\/recent$/.exec(p))) {
    const list = threads[Number(m[1])] ?? []
    return json(list.slice(-Number(q.get("n") ?? 2)).map((x) => ({ who: x.role === "user" ? "User" : x.role === "third" ? (x.by ?? "log") : "log", text: x.text, at: x.at })))
  }
  if ((m = /^\/api\/artifacts\/(\d+)\/frame$/.exec(p))) {
    const id = Number(m[1])
    const v = Number(q.get("version") ?? F.artifacts.find((a) => a.id === id)?.version ?? 1)
    const f = F.frameOf(id, v)
    return f === null ? new Response(null, { status: 204 }) : text(f, "text/html")
  }
  if ((m = /^\/api\/artifacts\/(\d+)$/.exec(p))) {
    const id = Number(m[1])
    if (method !== "GET") return none(403)
    const vs = F.sources[id]
    if (!vs) return none()
    const n = Number(q.get("version") ?? Math.max(...Object.keys(vs).map(Number)))
    return vs[n] ? json({ n, ...vs[n] }) : none()
  }
  if (p === "/api/rooms") return none(403)

  // Todos
  if (p === "/api/todos") return json({ live: F.todoLive })
  if ((m = /^\/api\/todos\/(.+)$/.exec(p))) return method === "GET" ? json(F.todoDetail(decodeURIComponent(m[1]))) : ok()
  if (p === "/api/needs") {
    const gates = F.todos.filter((t) => t.gate && t.status !== "done")
    return json({ needs: gates.length, gates: gates.map(({ id, text, gate, choices }) => ({ id, text, gate, choices })), count: gates.length, overdue: 0, cap: 5, closedPerDay: 3 })
  }

  // Costs
  if (p === "/api/cost/items") {
    if (q.get("explain")) {
      const id = q.get("id") ?? ""
      const parts = F.jobs.filter((j) => j.todo === id || (id === "monday-pi" && j.todo !== "monday-pi")).map((j) => ({ kind: "job", id: j.id, cel: j.addr, name: j.name, usd: F.jobCosts[j.id] ?? 0 }))
      return json({ parts })
    }
    return json(costItems())
  }
  if (p === "/api/cost/daily") return json(F.costDaily(q.get("by") === "hour"))
  if (p === "/api/cost/acks") return json({})
  if (p === "/api/cost/ack") return ok()

  // Workers
  if (p === "/api/sheet") return json(F.sheet)
  if (p === "/api/jobs") return json({ jobs: F.jobs })
  if ((m = /^\/api\/cel\/([^/]+)\/read$/.exec(p))) {
    const s = F.screens[m[1]]
    if (s === undefined) return none()
    // eslint-disable-next-line no-control-regex
    const plain = s.replace(/\x1b\[[0-9;]*m/g, "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
    return json({ html: plain.split("\r\n").map((l) => `<div>${l || "&nbsp;"}</div>`).join("") })
  }
  if (p.startsWith("/api/cel/")) return ok()

  // Memory, the Library, files
  if (p === "/api/memory") return json(F.memory)
  if (p === "/api/memory/summary") return json({ at: F.NOW - 5 * 36e5, markdown: F.files["memory/summary.md"] })
  if (p.startsWith("/api/memory/")) return ok()
  if (p === "/api/dir") {
    const path = q.get("path") ?? ""
    const names = F.dirs[path]
    if (!names) return none()
    return json({
      ...fileMeta(path),
      entries: names.map((n) => ({ name: n.replace(/\/$/, ""), dir: n.endsWith("/"), mtime: F.NOW - 864e5, size: n.endsWith("/") ? 0 : new Blob([F.files[`${path}/${n}`] ?? ""]).size })),
    })
  }
  if (p === "/api/file") {
    const path = q.get("path") ?? ""
    if (q.has("meta")) return fileMeta(path) ? json(fileMeta(path)!) : none()
    return F.files[path] !== undefined ? text(F.files[path], "text/markdown") : none()
  }
  if (p === "/api/reading") return method === "GET" ? json({}) : ok()
  if (p === "/api/mentions") return json([])
  if (p.startsWith("/api/push/")) return none()

  return none()
}

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : undefined
  const u = new URL(req ? req.url : String(input), location.href)
  if (!/(^|\/)(api|media)\//.test(u.pathname) || u.origin !== location.origin) return realFetch(input, init)
  if (!u.pathname.includes("/api/")) return none() // /media: no media in the demo
  const method = (init?.method ?? req?.method ?? "GET").toUpperCase()
  let body: Json | undefined
  const raw = init?.body
  if (typeof raw === "string") {
    try {
      body = JSON.parse(raw)
    } catch {
      body = undefined
    }
  }
  await new Promise((r) => setTimeout(r, 20 + Math.random() * 40)) // as if over the network, briefly
  return route(method, u, body)
}

window.EventSource = DemoEventSource as unknown as typeof EventSource

// Usage beacons go nowhere; uploads fail (the composer says so); no service worker.
if (navigator.sendBeacon) navigator.sendBeacon = () => true
const XHROpen = XMLHttpRequest.prototype.open
XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
  const u = new URL(String(url), location.href)
  if (u.origin === location.origin && u.pathname.includes("/api/")) {
    ;(this as XMLHttpRequest & { demoBlocked?: boolean }).demoBlocked = true
    return XHROpen.call(this, method, "data:text/plain,demo", true)
  }
  return (XHROpen as (...a: unknown[]) => void).call(this, method, url, ...rest)
} as typeof XMLHttpRequest.prototype.open
const XHRSend = XMLHttpRequest.prototype.send
XMLHttpRequest.prototype.send = function (this: XMLHttpRequest & { demoBlocked?: boolean }, b?: Document | XMLHttpRequestBodyInit | null) {
  if (this.demoBlocked) return void setTimeout(() => this.dispatchEvent(new ProgressEvent("error")), 50)
  return XHRSend.call(this, b)
}
if ("serviceWorker" in navigator) {
  try {
    Object.defineProperty(navigator.serviceWorker, "register", { value: () => Promise.reject(new Error("no service worker in the demo")) })
  } catch {
    // read-only in this browser: push.ts catches the failed registration
  }
}

// Embedded in a page (the meeting notes), the composer's autofocus would take the keyboard from the page as soon as
// the frame loads. Until the reader clicks or types in the demo, focus stays where it was.
if (window.top !== window) {
  let touched = false
  const on = () => void (touched = true)
  addEventListener("pointerdown", on, { capture: true })
  addEventListener("keydown", on, { capture: true })
  const focus = HTMLElement.prototype.focus
  HTMLElement.prototype.focus = function (this: HTMLElement, o?: FocusOptions) {
    if (touched) focus.call(this, o)
  }
}
