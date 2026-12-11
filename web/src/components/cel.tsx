// One cel, live: the parts of the Workers window (components/Sheet) that show and drive a terminal, and the data they
// share. Read (re-wrapped at the viewer's width) or Screen (as the Mac draws it). Read-only until "Control": then a
// composer (and a key row, on touch) go to that cel only. Lazy: xterm.js loads with this chunk. The server (sheet.mjs)
// does all the talking to Rex; frames are repainted whole at the cel's own size and scaled to fit.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Terminal as XTerm } from "@xterm/xterm"
import { CelCanvas, isCanvasFrame } from "./celcanvas"
import "@xterm/xterm/css/xterm.css"
import { Check, ChevronLeft, CircleAlert, CircleHelp, Clock, Hourglass, Keyboard, Link2, LoaderCircle, Lock, Maximize2, SendHorizontal } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Toggle } from "@/components/ui/toggle"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export type Status = { state?: string; kind?: string; app?: string; msg?: string; at?: string }
type Choices = { question?: string; options: { n: number; label: string; selected?: boolean }[] }
// A job, as sheet.mjs gives it: title (its brief's first line), todo, check (it reads a builder), the address it
// waits on, outcome, start and end (ms), cost (USD) and its last result line.
export type Run = { name: string; outcome?: string; start?: number; end?: number; cost?: number; result?: string }
export type Job = Run & { title?: string; todo?: string; check?: boolean; waitingOn?: string; model?: string; modelWanted?: string }
// From sheet.mjs: state is the cel's one state (stateOf); since (ms) is when its program status last changed; program
// and cwd are the foreground process; worker is its job's name; formula its line in the macros file and reads the
// addresses that line reads (-b); runs the cel's earlier jobs, newest first; choices a blocked cel's menu; done its
// DONE: line; stuck the events watchdog's word.
export type State = "needs" | "working" | "waiting" | "idle"
export type CelInfo = {
  label: string
  placement?: string
  cols?: number
  rows?: number
  status?: Status
  state?: State
  since?: number
  program?: string
  cwd?: string
  worker?: string
  job?: Job
  formula?: string
  reads?: string[]
  runs?: Run[]
  line?: string
  choices?: Choices
  done?: string
  stuck?: { why: string; at: number }
}
export type Sheet = {
  revision: number
  windows: { id: string; label: string; active: boolean; cels: { block: string; rect: [number, number, number, number]; layer: string }[] }[]
  blocks: Record<string, CelInfo>
}
type Frame = { cols: number; rows: number; vt: string }

// Layout follows the width, not the device: two columns from 768px. Input follows the pointer (CSS pointer-fine/coarse).
const wideQuery = window.matchMedia("(min-width: 768px)")
export function useWide() {
  return useSyncExternalStore(
    (on) => (wideQuery.addEventListener("change", on), () => wideQuery.removeEventListener("change", on)),
    () => wideQuery.matches,
  )
}
const finePointer = () => window.matchMedia("(pointer: fine)").matches

// ---- The sheet, polled while the viewer is open ----
export function useSheet() {
  const [sheet, setSheet] = useState<Sheet>()
  const [error, setError] = useState(false)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const r = await fetch("/api/sheet")
        if (!r.ok) throw new Error(String(r.status))
        const s: Sheet = await r.json()
        if (alive) (setSheet((old) => (old && JSON.stringify(old) === JSON.stringify(s) ? old : s)), setError(false))
      } catch {
        if (alive) setError(true)
      }
      if (alive) timer = setTimeout(load, document.hidden ? 5000 : 1500)
    }
    load()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [])
  return { sheet, error }
}

// ---- Frames: one EventSource for all the cels in view, fanned out to their terminals ----
export type Feed = { frame?: Frame; status?: Status; gone?: boolean; subs: Set<() => void> }
export function useFeeds(blocks: string[]) {
  const feeds = useRef(new Map<string, Feed>()).current
  const key = [...blocks].sort().join(",")
  useEffect(() => {
    if (!key) return
    const es = new EventSource(`/api/cel/stream?block=${key}`)
    es.onmessage = (e) => {
      const m = JSON.parse(e.data)
      let f = feeds.get(m.block)
      if (!f) feeds.set(m.block, (f = { subs: new Set() }))
      if (m.type === "frame") f.frame = { cols: m.cols, rows: m.rows, vt: m.vt }
      else if (m.type === "status") f.status = m.status
      else if (m.type === "gone") f.gone = true
      f.subs.forEach((fn) => fn())
    }
    return () => es.close()
  }, [key, feeds])
  return useCallback(
    (block: string) => {
      let f = feeds.get(block)
      if (!f) feeds.set(block, (f = { subs: new Set() }))
      return f
    },
    [feeds],
  )
}

// Mouse and focus reporting would turn clicks and focus into input for the cel; the viewer never asks for them.
// eslint-disable-next-line no-control-regex
const NO_REPORTS = /\x1b\[\?(?:9|1000|1001|1002|1003|1004|1005|1006|1015|1016)h/g
// eslint-disable-next-line no-control-regex
const REPORT = /\x1b\[<[\d;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\[[IO]/g
const THEME = { background: "#141414", foreground: "#e6e6e6", cursor: "#e6e6e6", selectionBackground: "#3a3d41" }

// Swipes on a scaled terminal scroll its scrollback 1:1 under the finger, then fling. Returns a stop function.
function touchScroll(el: HTMLElement, t: XTerm) {
  let y = 0
  let v = 0 // px of viewport per ms
  let at = 0
  let fling = 0
  let mine = false
  const viewport = () => t.element?.querySelector<HTMLElement>(".xterm-viewport") ?? undefined
  const stop = () => cancelAnimationFrame(fling)
  const start = (e: TouchEvent) => {
    stop()
    const vp = viewport()
    mine = e.touches.length === 1 && !!vp && vp.scrollHeight > vp.clientHeight + 1
    if (!mine) return
    y = e.touches[0].clientY
    v = 0
    at = e.timeStamp
  }
  const move = (e: TouchEvent) => {
    const vp = viewport()
    if (!mine || !vp) return
    e.stopPropagation() // xterm's own touchmove sits below
    e.preventDefault()
    const scale = vp.getBoundingClientRect().height / vp.offsetHeight || 1
    const ny = e.touches[0].clientY
    const d = (y - ny) / scale
    const dt = Math.max(1, e.timeStamp - at)
    v = 0.8 * (d / dt) + 0.2 * v
    y = ny
    at = e.timeStamp
    vp.scrollTop += d
  }
  const end = (e: TouchEvent) => {
    const vp = viewport()
    if (!mine || !vp) return
    mine = false
    if (e.timeStamp - at > 80 || Math.abs(v) < 0.05) return
    let last = performance.now()
    const step = (now: number) => {
      const dt = now - last
      last = now
      vp.scrollTop += v * dt
      v *= Math.pow(0.996, dt) // about iOS's own deceleration
      const edge = vp.scrollTop <= 0 || vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 1
      if (Math.abs(v) > 0.02 && !edge) fling = requestAnimationFrame(step)
    }
    fling = requestAnimationFrame(step)
  }
  const on: [string, EventListener, boolean?][] = [["touchstart", start as EventListener, true], ["touchmove", move as EventListener, false], ["touchend", end as EventListener], ["touchcancel", end as EventListener]]
  for (const [n, f, passive] of on) el.addEventListener(n, f, { capture: true, ...(passive !== undefined && { passive }) })
  return () => {
    stop()
    for (const [n, f] of on) el.removeEventListener(n, f, { capture: true })
  }
}

// One cel's terminal at its own size, scaled to fit its box. A full terminal keeps scrollback and holds repaints
// while scrolled up (so reading back isn't yanked to the bottom); a thumbnail is just the screen.
function CelTerm({ feed, full, control, onData, onPaused, fit = "contain" }: { feed: Feed; full?: boolean; control?: boolean; onData?: (data: string) => void; onPaused?: (paused: boolean) => void; fit?: "contain" | "width" }) {
  const box = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const term = useRef<XTerm>(undefined)
  const held = useRef<Frame>(undefined)
  const shown = useRef<string>(undefined)
  const [scale, setScale] = useState(0)
  const [size, setSize] = useState<[number, number]>([0, 0])
  const data = useRef(onData)
  data.current = onData
  const controlRef = useRef(control)
  controlRef.current = control

  const measure = useCallback(() => {
    const t = term.current
    const b = box.current
    const screen = host.current?.querySelector(".xterm-screen") as HTMLElement | null
    if (!t || !b || !screen) return
    const w = screen.offsetWidth
    const h = screen.offsetHeight
    if (!w || !h) return
    setSize([w, h])
    const sx = b.clientWidth / w
    const sy = b.clientHeight / h
    setScale(Math.min(fit === "width" ? sx : Math.min(sx, sy), full ? 1.5 : 1))
  }, [fit, full])

  const paint = useCallback(
    (f: Frame) => {
      const t = term.current
      if (!t) return
      if (t.cols !== f.cols || t.rows !== f.rows) t.resize(Math.max(2, f.cols || 80), Math.max(1, f.rows || 24))
      shown.current = f.vt
      t.write(`\x1bc${f.vt.replace(NO_REPORTS, "")}`, () => {
        if (term.current !== t) return // disposed meanwhile
        t.scrollToBottom()
        measure()
      })
    },
    [measure],
  )
  const atBottom = () => {
    const b = term.current?.buffer.active
    return !b || b.viewportY >= b.baseY
  }

  useEffect(() => {
    shown.current = undefined
    held.current = undefined
    const t = new XTerm({
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: full ? 13 : 12,
      lineHeight: 1,
      scrollback: full ? 10000 : 0,
      disableStdin: true,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      theme: THEME,
      allowProposedApi: false,
    })
    term.current = t
    t.open(host.current!)
    if (!full) (t.element as HTMLElement).style.pointerEvents = "none"
    const subs = [
      t.onData((d) => {
        if (!controlRef.current) return
        const clean = d.replace(REPORT, "")
        if (clean) data.current?.(clean)
      }),
      t.onScroll(() => {
        if (!atBottom()) return onPaused?.(true)
        onPaused?.(false)
        if (held.current) {
          const f = held.current
          held.current = undefined
          paint(f)
        }
      }),
    ]
    const update = () => {
      const f = feed.frame
      if (!f || f.vt === shown.current) return
      if (full && !atBottom()) {
        held.current = f
        return
      }
      paint(f)
    }
    feed.subs.add(update)
    update()
    const ro = new ResizeObserver(measure)
    ro.observe(box.current!)
    // Touch: xterm's own swipe handling has no momentum and ignores the CSS scale, so the box takes swipes first and
    // moves xterm's viewport itself (finger distance over the scale), with a fling. Only while there is scrollback to
    // move through; otherwise the swipe is left to the box (a tall screen fit to width scrolls natively).
    const stopFling = full ? touchScroll(box.current!, t) : noop
    return () => {
      stopFling()
      feed.subs.delete(update)
      ro.disconnect()
      subs.forEach((s) => s.dispose())
      term.current = undefined
      // xterm syncs its viewport on a timer just after open; disposing before it runs throws, so let it run first.
      setTimeout(() => t.dispose(), 100)
      shown.current = undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feed, full])

  useEffect(() => {
    const t = term.current
    if (!t) return
    t.options.disableStdin = !control
    t.options.cursorInactiveStyle = control ? "outline" : "none"
    if (control && finePointer()) t.focus()
    else t.blur()
  }, [control])

  return (
    <div ref={box} className={cn("relative h-full w-full overflow-hidden", fit === "width" && "overflow-y-auto overscroll-contain")}>
      <div
        style={{ width: size[0] * scale || undefined, height: size[1] * scale || undefined, opacity: scale ? 1 : 0 }}
        className={cn(fit === "contain" && "absolute top-1/2 left-1/2 -translate-1/2", fit === "width" && "mx-auto")}
      >
        <div ref={host} className="text-left" style={{ transform: `scale(${scale || 1})`, transformOrigin: "0 0", width: size[0] || undefined }} />
      </div>
    </div>
  )
}

// ---- Bits ----
export const celName = (info?: CelInfo) => (info?.label ? (["macro", "log"].includes(info.label) ? info.label : `cel(${info.label})`) : "cel")
const tilde = (p?: string) => p?.replace(/^\/Users\/[^/]+/, "~")
// What a cel is called: its job in a few words (a checker's says so), a shell formula's command, else its program and
// where it runs.
export const titleOf = (i: CelInfo) =>
  (i.job?.title && `${i.job.check ? "check: " : ""}${i.job.title}`) ||
  (i.job && i.formula && !i.formula.startsWith(">") ? i.formula.replace(/^cd \S+ && /, "") : undefined) ||
  (["macro", "log"].includes(i.label) ? i.label : undefined) ||
  ([i.status?.app ?? i.program, tilde(i.cwd)].filter(Boolean).join(" · ") || celName(i))

// One plain mark per state; red only where the user is needed.
export function Glyph({ i, className }: { i?: CelInfo; className?: string }) {
  const s = i?.state
  const c = cn("size-3.5 shrink-0", className)
  const title = [s ?? "no status", i?.status?.kind, i?.stuck && "stuck"].filter(Boolean).join(" · ")
  if (s === "needs") {
    const Icon = i?.status?.state !== "blocked" ? CircleAlert : i.status.kind === "permission" || i.status.kind === "auth" ? Lock : CircleHelp
    return <Icon aria-label={title} className={cn(c, "text-destructive")} />
  }
  if (s === "working") return i?.stuck ? <Hourglass aria-label={title} className={cn(c, "text-muted-foreground")} /> : <LoaderCircle aria-label={title} className={cn(c, "text-muted-foreground motion-safe:animate-spin")} />
  if (s === "waiting") return <Clock aria-label={title} className={cn(c, "text-muted-foreground")} />
  return <span aria-label={title} className={cn("grid shrink-0 place-items-center", c)}><span className="size-1.5 rounded-full bg-muted-foreground/50" /></span>
}

export const postCel = async (block: string, action: string, body: Record<string, unknown> = {}) => {
  try {
    const r = await fetch(`/api/cel/${block}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    const j = r.status === 204 ? {} : await r.json()
    return j.error ? String(j.error) : undefined
  } catch {
    return "not sent"
  }
}

// Answer in place: the question and its numbered choices, read off the cel's screen; a tap types that digit, which
// Claude Code's menus take as the choice. No choices: a one-line answer.
export function Answer({ info, sent, onSend }: { info: CelInfo; sent?: string; onSend: (what: string) => void }) {
  const [text, setText] = useState("")
  const ch = info.choices
  const question = ch?.question ?? info.status?.msg
  return (
    <div className="flex flex-col gap-1.5 pl-5.5">
      {question && <div className="text-note text-foreground">{question}</div>}
      {ch?.options.length ? (
        <div className="flex flex-wrap gap-1.5">
          {ch.options.map((o) => (
            <Button key={o.n} size="sm" variant="outline" disabled={!!sent} onClick={() => onSend(String(o.n))} className="h-auto min-h-8 max-w-full justify-start rounded-full py-1 text-left whitespace-normal">
              <kbd className="font-mono text-meta text-muted-foreground">{o.n}</kbd><span className="min-w-0">{o.label}</span>
            </Button>
          ))}
        </div>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); onSend(text ? `text:${text}` : "enter"); setText("") }} className="flex items-center gap-2">
          <Input value={text} onChange={(e) => setText(e.target.value)} disabled={!!sent} autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="send" placeholder={`Answer ${celName(info)}, Enter sends`} className="h-9 rounded-full font-mono text-base md:h-8 md:text-sm" />
          <Button type="submit" size="icon" aria-label="Send" disabled={!!sent} className="size-8 shrink-0 rounded-full bg-brand text-white hover:bg-brand/90"><SendHorizontal className="size-4" /></Button>
        </form>
      )}
      {sent && <div className="text-meta text-muted-foreground">{sent}</div>}
    </div>
  )
}

// Swipe right from anywhere near the left edge goes back (a phone's habit).
function useSwipeBack(el: React.RefObject<HTMLElement | null>, back: () => void) {
  useEffect(() => {
    const e = el.current
    if (!e) return
    let x0: number | undefined, y0 = 0
    const start = (t: TouchEvent) => {
      const p = t.touches[0]
      x0 = p.clientX < 40 ? p.clientX : undefined
      y0 = p.clientY
    }
    const end = (t: TouchEvent) => {
      const p = t.changedTouches[0]
      if (x0 !== undefined && p.clientX - x0 > 70 && Math.abs(p.clientY - y0) < 60) back()
      x0 = undefined
    }
    e.addEventListener("touchstart", start, { passive: true })
    e.addEventListener("touchend", end)
    return () => (e.removeEventListener("touchstart", start), e.removeEventListener("touchend", end))
  }, [el, back])
}

export const stateOf = (i: CelInfo, s = i.status?.state): State => i.state ?? (s === "blocked" || s === "error" ? "needs" : s === "working" ? "working" : "idle")
// Only a blocked cel needs the user. A stopped or errored job is Workers' to restart, so it is shown as idle, not as an alarm.
export const stopped = (i: CelInfo) => stateOf(i) === "needs" && i.status?.state !== "blocked"
export const shownState = (i: CelInfo): State => (stopped(i) ? "idle" : stateOf(i))
// The active window's cels as Workers shows them: what How Log works counts must match the Workers sentence.
export const shownStates = (sheet: Sheet) => windowOf(sheet).cels.flatMap((c) => (sheet.blocks[c.block] ? [shownState(sheet.blocks[c.block])] : []))

// The active window's cels, and its shape from any cel's size (cells are about 1:2), so splits keep their proportions.
export function windowOf(sheet: Sheet) {
  const cels = (sheet.windows.find((w) => w.active) ?? sheet.windows[0])?.cels ?? []
  let aspect = 16 / 9
  for (const c of cels) {
    const i = sheet.blocks[c.block]
    if (i?.cols && i.rows && c.rect[2] && c.rect[3]) {
      aspect = i.cols / c.rect[2] / ((i.rows * 2) / c.rect[3])
      break
    }
  }
  return { cels, aspect }
}

// ---- Read: the cel re-wrapped at the viewer's width ----
// The server sends Rex's own HTML of the screen and scrollback with wrapped lines joined (format html + unwrap). It is
// rebuilt here, not inserted: text nodes and a few colour and weight styles only. Long rules (────) are cut so they
// don't wrap into several lines. The Mac's cel is never resized.
const KEEP = ["color", "background-color", "font-weight", "font-style", "text-decoration", "opacity"]
const RULE = /[\u2500-\u257f]{40,}/g
function rebuild(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html")
  const out = document.createDocumentFragment()
  const walk = (from: Node, to: Node) => {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) to.appendChild(document.createTextNode((n.textContent ?? "").replace(RULE, (m) => m.slice(0, 40))))
      else if (n instanceof HTMLElement) {
        const span = document.createElement("span")
        for (const k of KEEP) {
          const v = n.style.getPropertyValue(k)
          if (v) span.style.setProperty(k, v)
        }
        walk(n, span)
        to.appendChild(span)
      }
    }
  }
  for (const top of doc.body.children) {
    if (out.lastChild && !out.textContent?.endsWith("\n")) out.appendChild(document.createTextNode("\n"))
    walk(top, out)
  }
  return out
}
// onMissing: the server has no /read (log not restarted since it was added), so show the Screen instead.
function CelReader({ block, tick, onMissing }: { block: string; tick: number; onMissing: () => void }) {
  const missing = useRef(onMissing)
  missing.current = onMissing
  const box = useRef<HTMLDivElement>(null)
  const last = useRef<string>(undefined)
  const [state, setState] = useState<"loading" | "ok" | "gone">("loading")
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    // A finger on the text, or a fling still moving: hold the repaint (replacing the text mid-fling stops it on iOS).
    let touching = false
    let moved = 0
    const el = box.current!
    const down = () => void (touching = true)
    const up = () => void (touching = false)
    const scrolled = () => void (moved = performance.now())
    const on: [string, () => void, boolean?][] = [["touchstart", down, true], ["touchend", up], ["touchcancel", up], ["scroll", scrolled, true]]
    for (const [n, f, passive] of on) el.addEventListener(n, f, passive ? { passive } : undefined)
    const load = async () => {
      try {
        const r = await fetch(`/api/cel/${block}/read`)
        if (r.status === 404 && !last.current) return missing.current()
        if (!r.ok) throw new Error(String(r.status))
        const { html } = await r.json()
        const b = box.current
        if (alive && b && html !== last.current && !touching && performance.now() - moved > 250) {
          last.current = html
          const stick = b.scrollHeight - b.scrollTop - b.clientHeight < 48
          b.replaceChildren(rebuild(html))
          if (stick) b.scrollTop = b.scrollHeight
        }
        if (alive) setState("ok")
      } catch {
        if (alive) setState((s) => (s === "loading" ? "gone" : s))
      }
      if (alive) timer = setTimeout(load, document.hidden ? 5000 : 1000)
    }
    load()
    return () => {
      alive = false
      clearTimeout(timer)
      for (const [n, f] of on) el.removeEventListener(n, f)
    }
  }, [block, tick])
  return (
    <>
      <div ref={box} className="h-full overflow-y-auto overscroll-contain px-2 py-1 font-mono text-xs leading-snug break-words whitespace-pre-wrap text-[#e6e6e6]" />
      {state !== "ok" && <div className="absolute inset-0 grid place-items-center text-note text-white/50">{state === "gone" ? "Can't read this cel." : "Connecting…"}</div>}
    </>
  )
}

// ---- One cel, full size ----
// The key row (touch only), most used first: one row that scrolls sideways and never takes the keyboard's focus.
const KEYS: [string, string][] = [["esc", "Esc"], ["enter", "⏎"], ["ctrl_c", "^C"], ["tab", "Tab"], ["shift_tab", "⇧Tab"], ["up", "↑"], ["down", "↓"], ["left", "←"], ["right", "→"], ["backspace", "⌫"], ["y", "y"], ["n", "n"]]
// With the composer empty, these keys go to the cel as keys (so a laptop needs no key row).
const KEYMAP: Record<string, string> = { Escape: "esc", Tab: "tab", ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Backspace: "backspace", Enter: "enter" }

// onBack: the cel alone, ‹ (or a swipe right) back to its panel. onExpand: ⤢ opens it alone. Embedded (a cel's panel, a
// todo's modal): a fixed, shorter height.
export function Cel({ block, info, feed, onBack, onExpand, embedded, height }: { block: string; info?: CelInfo; feed: Feed; onBack?: () => void; onExpand?: () => void; embedded?: boolean; height?: number }) {
  const wide = useWide()
  const [control, setControl] = useState(false)
  const [paused, setPaused] = useState(false)
  const [view, setView] = useState<"read" | "screen">("read")
  const reading = view === "read"
  const [copied, setCopied] = useState(false)
  const copyLink = () => {
    if (!info?.label) return
    navigator.clipboard?.writeText(`${location.origin}/#sheet/${encodeURIComponent(info.label)}`).then(() => (setCopied(true), void setTimeout(() => setCopied(false), 1200)), noop)
  }
  const [sentAt, setSentAt] = useState(0)
  const [text, setText] = useState("")
  const [error, setError] = useState<string>()
  const [, tick] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const fn = () => tick((n) => n + 1)
    feed.subs.add(fn)
    return () => void feed.subs.delete(fn)
  }, [feed])
  useSwipeBack(root, onBack ?? noop)
  // Only the log's own server pane can't be driven; the macro bar can, since opening it and taking control is choosing it.
  const drivable = info?.placement !== "detached" && info?.label !== "log" && !feed.gone
  const post = useCallback(
    async (action: "write" | "key", body: Record<string, unknown>) => {
      setError(undefined)
      const err = await postCel(block, action, { ...body, ...(info?.label === "macro" && { allowMacro: true }) })
      if (err) setError(err)
      else setTimeout(() => setSentAt(Date.now()), 150)
    },
    [block, info?.label],
  )
  // A cel detached for a panel: its terminal takes the panel's size (workers/sheet.ts claims the block, then resizes).
  const sizeTo = useCallback(
    (cols: number, rows: number) =>
      void fetch(`/api/cel/${encodeURIComponent(block)}/size`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cols, rows }) }).catch(() => {}),
    [block],
  )
  // Keystrokes from the terminal itself (Screen, a keyboard), sent in order and coalesced while one is in flight.
  const queue = useRef<{ busy: boolean; buf: string }>({ busy: false, buf: "" })
  const type = useCallback(
    async (d: string) => {
      const q = queue.current
      q.buf += d
      if (q.busy) return
      q.busy = true
      while (q.buf) {
        const s = q.buf
        q.buf = ""
        await post("write", { text: s })
      }
      q.busy = false
    },
    [post],
  )
  const send = () => {
    if (!text) return void post("key", { key: "enter" })
    post("write", { text, enter: true })
    setText("")
  }
  const status = feed.status ?? info?.status
  const frame = feed.frame
  // A full-screen app (alternate screen) is drawn as pixels, whichever view is picked: Read has nothing to re-wrap.
  const canvas = isCanvasFrame(frame)
  return (
    <div ref={root} data-control={control || undefined} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-12 items-center gap-2 border-b px-3 py-2 md:min-h-0">
        {onBack && <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back to sheet" title="Back to sheet (Esc)" className="rounded-full text-muted-foreground"><ChevronLeft className="size-5" /></Button>}
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <Glyph i={info && { ...info, status }} />
          <span className="min-w-0 truncate text-note font-semibold">{info ? titleOf(info) : "cel"}</span>
          <span className="shrink-0 font-mono text-meta text-muted-foreground">{info?.label}</span>
        </div>
        {info?.label && (
          <Tooltip>
            <TooltipTrigger asChild><Button variant="ghost" size="icon" onClick={copyLink} aria-label="Copy link" className="rounded-full text-muted-foreground">{copied ? <Check className="size-4" /> : <Link2 className="size-4" />}</Button></TooltipTrigger>
            <TooltipContent>{copied ? "Copied" : "Copy link to this cel"}</TooltipContent>
          </Tooltip>
        )}
        {!canvas && <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={view} onValueChange={(v) => v && setView(v as "read" | "screen")}>
          <ToggleGroupItem value="read" className="px-3" title="Re-wrapped at this width">Read</ToggleGroupItem>
          <ToggleGroupItem value="screen" className="px-3" title="As the Mac draws it">Screen</ToggleGroupItem>
        </ToggleGroup>}
        {drivable && (
          <Toggle
            variant="outline"
            pressed={control}
            onPressedChange={setControl}
            className="h-auto min-h-9 gap-1.5 rounded-full border-border px-3 py-1 text-(length:--text-note) md:min-h-0 data-[state=on]:border-brand data-[state=on]:bg-brand data-[state=on]:text-white"
          >
            <Keyboard className="size-4" />
            {control ? "In control" : "Control"}
          </Toggle>
        )}
        {onExpand && (
          <Tooltip>
            <TooltipTrigger asChild><Button variant="ghost" size="icon" onClick={onExpand} aria-label="Open alone" className="rounded-full text-muted-foreground"><Maximize2 className="size-4" /></Button></TooltipTrigger>
            <TooltipContent>Open alone (Enter)</TooltipContent>
          </Tooltip>
        )}
      </div>
      {(status?.state || frame) && (
        <div className="flex items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{[status?.state, status?.msg].filter(Boolean).join(" · ")}</span>
          {frame && <span className="hidden shrink-0 tabular-nums opacity-60 sm:inline">{frame.cols}×{frame.rows}</span>}
        </div>
      )}
      <div className={cn("relative min-h-0 border-2 bg-terminal p-1", embedded ? "flex-none" : "flex-1", control ? "border-brand" : "border-transparent")} style={{ height: embedded && !canvas ? "min(40dvh, 420px)" : undefined }}>
        {canvas ? <CelCanvas feed={feed} control={control} onData={type} fill={!embedded || info?.placement === "panel"} maxHeight={height} sizeTo={info?.placement === "panel" ? sizeTo : undefined} /> : reading ? <CelReader block={block} tick={sentAt} onMissing={() => setView("screen")} /> : <CelTerm feed={feed} full control={control} onData={type} onPaused={setPaused} fit={wide ? "contain" : "width"} />}
        {!frame && !reading && <div className="absolute inset-0 grid place-items-center text-note text-white/50">{feed.gone ? "This cel has closed." : "Connecting…"}</div>}
        {feed.gone && frame && <div className="absolute top-2 right-2 rounded bg-black/70 px-2 py-0.5 text-meta text-white/80">closed</div>}
        {paused && !reading && <div className="absolute right-3 bottom-3 rounded-full bg-black/80 px-3 py-1 text-xs text-white/80">paused · scroll to bottom for live</div>}
      </div>
      {control && (
        <div className="flex flex-col gap-2 border-t px-3 pt-2 pb-3">
          <div className="-mx-3 flex gap-1.5 overflow-x-auto px-3 [scrollbar-width:none] pointer-fine:hidden">
            {KEYS.map(([k, l]) => (
              <Button key={k} variant="outline" onPointerDown={(e) => e.preventDefault()} onClick={() => post("key", { key: k })} className="h-auto min-h-10 min-w-11 rounded-md border-border bg-muted/50 px-2 py-1 font-mono text-(length:--text-note) font-normal active:bg-brand active:text-white dark:border-border dark:bg-muted/50 dark:hover:bg-muted">{l}</Button>
            ))}
          </div>
          <form onSubmit={(e) => { e.preventDefault(); send() }} className="flex items-center gap-2">
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                const key = text || e.metaKey || e.altKey ? undefined : e.ctrlKey ? (e.key === "c" ? "ctrl_c" : undefined) : e.key !== "Enter" && KEYMAP[e.key]
                if (!key) return
                e.preventDefault()
                e.stopPropagation()
                post("key", { key: e.shiftKey && key === "tab" ? "shift_tab" : key })
              }}
              autoFocus={finePointer()} autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="send" placeholder={`Type to ${celName(info)}, Enter sends`}
              className="h-auto min-w-0 flex-1 rounded-full border-brand/60 bg-background px-4 py-2 font-mono text-base focus-visible:border-brand md:text-sm dark:bg-background"
            />
            <Button type="submit" size="icon-lg" aria-label="Send to cel" className="rounded-full bg-brand text-white hover:bg-brand/90"><SendHorizontal className="size-4" /></Button>
          </form>
          {error && <div className="text-xs text-red-500">{error}</div>}
          <div className="hidden text-meta text-muted-foreground pointer-fine:block">
            With the box empty, Esc ⏎ Tab ↑↓←→ ⌫ ^C go to the cel as keys.{!reading && " Typing in the terminal goes to the cel too."}
          </div>
        </div>
      )}
    </div>
  )
}

const noop = () => {}

// One worker's cel, live, for a todo's modal: found by worker name (or block) in the sheet.
export function WorkerCel({ worker, block: want, height }: { worker: string; block?: string; height?: number }) {
  const { sheet, error } = useSheet()
  // want: a block id, or a cel's address (a thread's cel panel, components/Panels).
  // Named by block id: a cel detached for this panel (rexcel detach; the sheet may list it as detached or not at all).
  // Its terminal follows the panel, and it can be driven like any cel.
  const loose = !!want?.startsWith("block:") && !!sheet
  const block = loose ? want : sheet && ((want && sheet.blocks[want] ? want : undefined) ?? (want && Object.entries(sheet.blocks).find(([, i]) => i.label === want)?.[0]) ?? (worker ? Object.entries(sheet.blocks).find(([, i]) => i.worker === worker)?.[0] : undefined))
  const feed = useFeeds(block ? [block] : [])
  if (!block)
    return <div className="rounded-lg border px-3 py-2 text-note text-muted-foreground">{!sheet ? (error ? "Can't reach Rex." : "Finding its cel…") : `${worker || (want ? `cel(${want})` : "It")} has no cel now.`}</div>
  return (
    <div className="flex flex-col overflow-hidden rounded-xl border">
      <Cel key={block} block={block} info={loose ? { ...sheet?.blocks[block], label: sheet?.blocks[block]?.label ?? "", placement: "panel" } : sheet?.blocks[block]} feed={feed(block)} embedded height={height} />
    </div>
  )
}
