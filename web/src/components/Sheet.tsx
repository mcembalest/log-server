// The Workers window: the cels of the rexcel sheet, and the jobs agents do in them for log. One sentence on whether
// anything needs the user, then Needs you (each blocked cel's answer one tap away), then three views of the same cels (the
// last one used is kept on this device): Map (the sheet's real shape), By state, By todo. A tap on a cel opens its
// panel (job, todo, state, time, cost; formula, earlier runs and live screen folded under it): beside the view when
// wide, replacing it (with Back) when narrow. Data: /api/sheet (sheet.mjs), polled while open; nothing here parses a
// formula. The cel's terminal parts (Read, Screen, Control) are components/cel.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, X } from "lucide-react"
import { Answer, Cel, Glyph, celName, postCel, titleOf, useFeeds, useSheet, useWide, windowOf, type CelInfo, type Sheet, type State } from "@/components/cel"
import { CostPill } from "@/components/CostPill"
import { CostAlert } from "@/components/CostAlert"
import { HoldupLine, useTodosLive } from "@/components/HoldupLine"
import { formatHoldup, type Live } from "@/lib/holdup"
import { Modal } from "@/components/Modal"
import { SystemIcon } from "@/components/systems"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { SheetTarget } from "@/lib/cels"
import { usd } from "@/lib/cost"
import { openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"
import { adopt, useView } from "@/lib/view"
import { fit, mapHeight, type Rect } from "@/components/mapFit"

export { WorkerCel } from "@/components/cel"

type Row = [string, CelInfo]
// A job or run sheet.mjs found stale (a "running" record on an idle cel), drawn grey. The rule is sheet.mjs's.
type Stale = { stale?: boolean }
// A cel sheet.mjs calls working though Rex says idle: its agent sits at its prompt with background shells or monitors.
const bgOf = (i: CelInfo) => (i as CelInfo & { background?: string }).background
const inBg = (i: CelInfo) => (bgOf(i) ? `${bgOf(i)} in background` : undefined)
// The server's state; from the program status alone while log still runs a sheet.mjs older than this window.
const stateOf = (i: CelInfo, s = i.status?.state): State => i.state ?? (s === "blocked" || s === "error" ? "needs" : s === "working" ? "working" : "idle")
// Only a blocked cel needs the user. A stopped or errored job is Workers' to restart, so it is shown as idle, not as an alarm.
const stopped = (i: CelInfo) => stateOf(i) === "needs" && i.status?.state !== "blocked"
const shownState = (i: CelInfo): State => (stopped(i) ? "idle" : stateOf(i))
const hasWork = (i: CelInfo) => !!(i.formula || i.job)
// ---- Costs (UI.md §Rules 7 v16): pills only in the cel's panel; rows, tiles and todo headings show only the ! alert
// ($100+, acknowledged from its popover in components/CostAlert until the next $100 step).
const Alert = ({ cost, kind, id, className }: { cost?: number; kind: "job" | "todo"; id?: string; className?: string }) => (id ? <CostAlert cost={cost} item={{ kind, id }} className={className} /> : null)
const jobId = (j?: unknown) => (j as { id?: string } | undefined)?.id
// GET /api/cost/items ({ jobs, todos } by id, in dollars) is the one source once log serves it. While it answers 404
// (or anything not JSON), the sheet's own figures stand in: each job record's usage.cost, and sheet.mjs's todoCosts.
type Items = { jobs?: Record<string, number>; todos?: Record<string, number> }
type Costs = { job: (j?: { cost?: number }) => number | undefined; todo: (t: string) => number | undefined }
function useCosts(sheet?: Sheet): Costs {
  const [items, setItems] = useState<Items>()
  useEffect(() => {
    let alive = true
    const load = () => fetch("/api/cost/items").then((r) => (r.ok && r.headers.get("content-type")?.includes("json") ? r.json() : undefined)).then((d) => alive && setItems(d && typeof d === "object" ? d : undefined)).catch(() => {})
    load()
    const t = setInterval(load, 15000)
    return () => { alive = false; clearInterval(t) }
  }, [])
  const local = (sheet as (Sheet & { todos?: Record<string, number> }) | undefined)?.todos
  return useMemo(
    () => (items ? { job: (j) => { const id = jobId(j); return id ? items.jobs?.[id] : undefined }, todo: (t) => items.todos?.[t] } : { job: (j) => j?.cost, todo: (t) => local?.[t] }),
    [items, local],
  )
}

// ---- Words ----
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
const num = (n: number) => WORDS[n] ?? String(n)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const dur = (ms: number, m = Math.floor(ms / 60000)) => (m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d`)
const ago = (at?: number) => (at ? `${dur(Date.now() - at)} ago` : "")
// A working cel in a word or two: its todo, else its job's title up to the first comma, else its address.
const short = (i: CelInfo) => i.job?.todo ?? i.job?.title?.split(/[,:(]/)[0].trim() ?? celName(i)

// The status sentence, from the cels' states alone: "Nothing needs you. Two working (mark-final, e1-noise); one check
// waits on cel(00.00); four idle." Idle counts only cels with work of their own.
function sentence(rows: Row[]) {
  const [needs, working, waiting, idle] = STATES.map(([s]) => rows.filter(([, i]) => shownState(i) === s && (s !== "idle" || hasWork(i))).map(([, i]) => i))
  const first = needs.length ? `${needs.map(celName).join(", ")} need${needs.length === 1 ? "s" : ""} you.` : "Nothing needs you."
  const parts: string[] = []
  if (working.length) parts.push(`${num(working.length)} working (${working.map(short).join(", ")})`)
  for (const addr of new Set(waiting.map((i) => i.job?.waitingOn ?? ""))) {
    const cs = waiting.filter((i) => (i.job?.waitingOn ?? "") === addr)
    const what = cs.every((i) => i.job?.check) ? "check" : "job"
    const n = `${num(cs.length)} ${what}${cs.length === 1 ? "" : "s"}`
    parts.push(addr ? `${n} wait${cs.length === 1 ? "s" : ""} on cel(${addr})` : `${n} queued`)
  }
  if (idle.length) parts.push(`${num(idle.length)} idle`)
  return parts.length ? `${first} ${cap(parts.join("; "))}.` : first
}

// What a cel's row says under its title: the question, its agent's words, what it waits on, or how its job ended.
const noteOf = (i: CelInfo) => {
  if (stopped(i)) return "stopped, log is restarting it"
  const s = stateOf(i)
  if (s === "needs") return i.choices?.question ?? i.status?.msg ?? i.job?.result ?? i.job?.outcome
  if (s === "waiting") return i.job?.waitingOn ? `waiting on cel(${i.job.waitingOn})` : "queued"
  if (s === "working") return i.stuck ? `stuck: ${i.stuck.why}` : bgOf(i) ? [inBg(i), i.line].filter(Boolean).join(" · ") : (i.status?.msg ?? i.line)
  return i.job ? [i.job.outcome, i.job.end && ago(i.job.end)].filter(Boolean).join(" · ") : undefined
}

// ---- Answers sent from the window, shown until the cel's status moves on ----
function useAnswers(sheet?: Sheet) {
  const [answers, setAnswers] = useState<Record<string, { at?: string; text: string }>>({})
  const sent = useMemo(() => {
    const out: Record<string, string> = {}
    for (const [b, a] of Object.entries(answers)) if (sheet?.blocks[b]?.status?.at === a.at) out[b] = a.text
    return out
  }, [answers, sheet])
  const answer = useCallback(
    async (b: string, what: string) => {
      const i = sheet?.blocks[b]
      if (!i || sent[b]) return
      const macro = i.label === "macro" && { allowMacro: true }
      const say = (text: string) => setAnswers((a) => ({ ...a, [b]: { at: i.status?.at, text } }))
      say(what === "enter" ? "Sent Enter" : what.startsWith("text:") ? "Sent" : `Sent ${what}`)
      const err = what === "enter" ? await postCel(b, "key", { key: "enter", ...macro }) : await postCel(b, "write", what.startsWith("text:") ? { text: what.slice(5), enter: true, ...macro } : { text: what, ...macro })
      if (err) say(`error: ${err}`)
    },
    [sheet, sent],
  )
  return { sent, answer }
}

// ---- A cel as a row (By state, By todo, Needs you): mark, address, job, note; a blocked one's answer under it ----
type Pick = { sel?: string; pick: (b: string) => void; sent: Record<string, string>; answer: (b: string, what: string) => void; costs: Costs }
function CelRow({ row: [b, i], sel, pick, sent, answer, costs }: { row: Row } & Pick) {
  const blocked = i.status?.state === "blocked"
  const note = !blocked && noteOf(i)
  return (
    <div className={cn("flex flex-col gap-1.5 rounded-lg", b === sel && "bg-muted")}>
      <Button variant="ghost" data-cel={i.label} data-use="Open cel" onClick={() => pick(b)} className="h-auto min-h-11 flex-col items-stretch gap-0.5 px-2 py-1.5 text-left font-normal whitespace-normal md:min-h-0">
        <span className="flex items-center gap-2">
          <Glyph i={i} /><span className="w-14 shrink-0 font-mono text-meta text-muted-foreground">{i.label}</span><span className="min-w-0 flex-1 truncate text-sm">{titleOf(i)}</span><Alert cost={costs.job(i.job)} kind="job" id={jobId(i.job)} className="shrink-0" />
        </span>
        {note && <span className={cn("line-clamp-2 pl-[5.5rem] font-mono text-xs break-words", shownState(i) === "needs" ? "text-foreground" : "text-muted-foreground")}>{note}</span>}
      </Button>
      {blocked && <div className="max-w-2xl pb-2 pl-[4.6rem]"><Answer info={i} sent={sent[b]} onSend={(w) => answer(b, w)} /></div>}
    </div>
  )
}

// A group of cel rows under a heading; a todo's heading shows ! when its cost is $100+.
function Group({ title, rows, cost, todo, holdup, ...p }: { title: string; rows: Row[]; cost?: number; todo?: string; holdup?: Live } & Pick) {
  if (!rows.length) return null
  const now = Date.now()
  return (
    <section className="flex flex-col" data-todo={todo}>
      <h3 className="flex items-center gap-2 px-2 pb-1 text-meta font-medium tracking-wide text-muted-foreground uppercase">
        <span className="min-w-0 flex-1 truncate">{title}</span><Alert cost={cost} kind="todo" id={todo} className="shrink-0 normal-case" />
      </h3>
      {holdup && formatHoldup(holdup, undefined, now, "sheet") && <HoldupLine live={holdup} now={now} variant="sheet" className="px-2 pb-1" />}
      {rows.map((r) => <CelRow key={r[0]} row={r} {...p} />)}
    </section>
  )
}

const STATES: [State, string][] = [["needs", "Needs you"], ["working", "Working"], ["waiting", "Waiting"], ["idle", "Idle"]]
// By todo: the cels under the todo they serve, in sheet order; the ones serving none last.
function byTodo(rows: Row[]) {
  const todos = [...new Set(rows.map(([, i]) => i.job?.todo ?? ""))].sort((a, b) => +!a - +!b)
  return todos.map((t) => [t, rows.filter(([, i]) => (i.job?.todo ?? "") === t)] as const)
}

// ---- The Map: the sheet's real shape, each cel with its address, job and one mark ----
// A -b read is a mark on the edge the two cels share, pointing the way the work flows; cels that share no edge say
// "reads cel(x)" inside the reader instead. No line crosses the sheet (UI.md, Diagrams 3).
const EPS = 0.002
function edge(from: Rect, to: Rect) {
  const [fx, fy, fw, fh] = from
  const [tx, ty, tw, th] = to
  const ys = [Math.max(fy, ty), Math.min(fy + fh, ty + th)]
  const xs = [Math.max(fx, tx), Math.min(fx + fw, tx + tw)]
  const midY = (ys[0] + ys[1]) / 2
  const midX = (xs[0] + xs[1]) / 2
  if (ys[1] - ys[0] > EPS && Math.abs(fx + fw - tx) < EPS) return { x: tx, y: midY, Icon: ArrowRight }
  if (ys[1] - ys[0] > EPS && Math.abs(tx + tw - fx) < EPS) return { x: fx, y: midY, Icon: ArrowLeft }
  if (xs[1] - xs[0] > EPS && Math.abs(fy + fh - ty) < EPS) return { x: midX, y: ty, Icon: ArrowDown }
  if (xs[1] - xs[0] > EPS && Math.abs(ty + th - fy) < EPS) return { x: midX, y: fy, Icon: ArrowUp }
}

function SheetMap({ sheet, sel, pick, costs }: { sheet: Sheet; sel?: string; pick: (b: string) => void; costs: Costs }) {
  const { cels: all, aspect } = windowOf(sheet)
  // The macro bar (the formula bar) is a strip over the Map, not a box in it.
  const bar = all.find((c) => sheet.blocks[c.block]?.label === "macro")
  const frames = useMemo(() => all.filter((c) => c !== bar), [all, bar])
  const barInfo = bar && sheet.blocks[bar.block]
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [room, setRoom] = useState<number>()
  // The sheet's own shape, capped at the room the pane has below the Map's top (less what sits under it), so the whole
  // Map is in view without scrolling; rows refit (components/mapFit).
  const height = mapHeight(frames.map((c) => c.rect as Rect), width, aspect, room ?? innerHeight - 160)
  const cels = useMemo(() => {
    const fitted = fit(frames.map((c) => c.rect as Rect), height)
    return frames.map((c, n) => ({ ...c, rect: fitted[n] }))
  }, [frames, height])
  useLayoutEffect(() => {
    const el = box.current!
    let pane: HTMLElement | null = el.parentElement
    while (pane && !/auto|scroll/.test(getComputedStyle(pane).overflowY)) pane = pane.parentElement
    const content = pane && ([...pane.children].find((c) => c.contains(el)) as HTMLElement | undefined)
    const measure = () => {
      const r = el.getBoundingClientRect()
      setWidth(r.width)
      if (!pane || !content) return
      // Rects are read in the pane's own px (offsetHeight over rect height), so an open animation's scale doesn't skew them.
      const p = pane.getBoundingClientRect()
      const k = pane.offsetHeight / p.height || 1
      const top = (r.top - p.top) * k - pane.clientTop + pane.scrollTop
      const below = (content.getBoundingClientRect().bottom - r.bottom) * k + parseFloat(getComputedStyle(pane).paddingBottom)
      setRoom(Math.floor(pane.clientHeight - top - below))
    }
    // Also re-measured when the open animation ends (transforms no ResizeObserver sees).
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (pane) ro.observe(pane)
    if (content) ro.observe(content)
    const events = ["resize", "animationend", "transitionend"]
    for (const e of events) addEventListener(e, measure, true)
    return () => {
      ro.disconnect()
      for (const e of events) removeEventListener(e, measure, true)
    }
  }, [])
  const at = new Map(cels.map((c) => [sheet.blocks[c.block]?.label, c]))
  const links = cels.flatMap((c) => (sheet.blocks[c.block]?.reads ?? []).map((from) => ({ reader: c.block, from, mark: at.get(from) && edge(at.get(from)!.rect, c.rect) })))
  return (
    <>
      {bar && barInfo && (
        <div className="p-0.5">
          <button data-bar={barInfo.label} onClick={() => pick(bar.block)} aria-label={celName(barInfo)}
            className={cn("flex h-6 w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 px-1.5 text-left hover:bg-muted", bar.block === sel && "ring-2 ring-brand")}
          >
            <Glyph i={barInfo} className="size-3" />
            <span className="font-mono text-meta text-muted-foreground">{barInfo.label}</span>
          </button>
        </div>
      )}
      <div ref={box} className="relative w-full" style={{ height }}>
        {cels.map((c) => {
          const [x, y, w, h] = c.rect
          const i = sheet.blocks[c.block]
          if (!i) return null
          const far = links.filter((l) => l.reader === c.block && !l.mark).map((l) => l.from)
          // Lines of job text the box has room for (16px each, under the address row and padding), three at most.
          const lines = Math.min(3, Math.max(0, Math.floor((h * height - 31 - (far.length ? 16 : 0)) / 16)))
          return (
            <button key={c.block} data-cel={i.label} data-use="Open cel" onClick={() => pick(c.block)} aria-label={`${celName(i)}: ${titleOf(i)}`} style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }} className="absolute p-0.5">
              <span
                className={cn(
                  "flex h-full w-full flex-col gap-0.5 overflow-hidden rounded-md border px-1.5 py-1 text-left hover:bg-muted",
                  shownState(i) === "needs" ? "border-destructive/60" : hasWork(i) ? "bg-background" : "bg-muted/40",
                  c.block === sel && "ring-2 ring-brand",
                )}
              >
                <span className="flex min-w-0 items-center gap-1">
                  <Glyph i={i} className="size-3" /><span className="min-w-0 flex-1 truncate font-mono text-meta text-muted-foreground">{i.label}</span><Alert cost={costs.job(i.job)} kind="job" id={jobId(i.job)} className="shrink-0" />
                </span>
                {lines > 0 && titleOf(i) !== i.label && <span className="text-xs leading-4 break-words" style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: lines, overflow: "hidden" }}>{titleOf(i)}</span>}
                {far.length > 0 && <span className="truncate font-mono text-meta text-muted-foreground">reads {far.map((a) => `cel(${a})`).join(", ")}</span>}
              </span>
            </button>
          )
        })}
        {links.map(({ reader, from, mark }) =>
          mark ? (
            <span key={`${from}>${reader}`} data-reads={`${from}>${sheet.blocks[reader]?.label}`} title={`${celName(sheet.blocks[reader])} reads cel(${from})`} style={{ left: `${mark.x * 100}%`, top: `${mark.y * 100}%` }}
              className="pointer-events-none absolute z-10 grid size-5 -translate-1/2 place-items-center rounded-full border bg-background text-muted-foreground"
            >
              <mark.Icon className="size-3" />
            </span>
          ) : null,
        )}
      </div>
    </>
  )
}

// A job's model as the panel says it: the engine's word as is, a transcript's id without its provider/ or claude- prefix.
const modelName = (m: string) => m.replace(/^[^/]+\//, "").replace(/^claude-/, "")

// ---- A cel's panel: its job first, the formula, earlier runs and live screen folded under it ----
// Stock Collapsible, folded each time the panel opens.
function More({ label, open, onOpenChange, children }: { label: string; open?: boolean; onOpenChange?: (o: boolean) => void; children: React.ReactNode }) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger data-use="Fold" className="group cursor-pointer text-note text-muted-foreground hover:text-foreground">
        <span className="inline-block transition-transform group-data-[state=open]:rotate-90">›</span> {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">{children}</CollapsibleContent>
    </Collapsible>
  )
}

function Panel({ block, sheet, pick, onClose, onExpand, sent, answer, costs }: { block: string; sheet: Sheet; pick: (b: string) => void; onClose?: () => void; onExpand: () => void } & Pick) {
  const i = sheet.blocks[block]
  const [screen, setScreen] = useState(false)
  const feed = useFeeds(screen ? [block] : [])
  if (!i) return <div className="p-4 text-note text-muted-foreground">This cel has closed.</div>
  const j = i.job
  const running = stateOf(i) === "working" && j?.start && !j.end
  const time = j?.start ? dur((j.end ?? Date.now()) - j.start) : i.since ? dur(Date.now() - i.since) : ""
  const jc = costs.job(j)
  const cost = jc !== undefined ? `${usd(jc)}${running ? " so far" : ""}` : ""
  const blockOf = (label: string) => Object.entries(sheet.blocks).find(([, x]) => x.label === label)?.[0]
  const readBy = Object.entries(sheet.blocks).filter(([, x]) => x.reads?.includes(i.label)).map(([, x]) => x.label)
  const celLink = (a: string) => <Button key={a} variant="link" size="sm" disabled={!blockOf(a)} onClick={() => pick(blockOf(a)!)} className="h-auto p-0 font-mono text-note">cel({a})</Button>
  const note = i.status?.state !== "blocked" && noteOf(i)
  return (
    <div data-panel className="flex flex-col gap-3 p-4">
      <div className="flex items-start gap-2">
        <Glyph i={i} className="mt-1" />
        <div className="min-w-0 flex-1"><div className="font-mono text-meta text-muted-foreground">{celName(i)}</div><div className="text-sm font-medium break-words">{titleOf(i)}</div></div>
        {onClose && <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close panel" className="shrink-0 rounded-full text-muted-foreground"><X className="size-4" /></Button>}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 text-note">
        <span>{[STATES.find(([s]) => s === stateOf(i))?.[1], stateOf(i) === "working" && inBg(i), time, cost].filter(Boolean).join(" · ")}</span>
        <CostPill cost={jc} />
      </div>
      {note && <div className="font-mono text-xs break-words text-muted-foreground">{note}</div>}
      {i.status?.state === "blocked" && <Answer info={i} sent={sent[block]} onSend={(w) => answer(block, w)} />}
      {(j?.todo || j?.model || i.reads?.length || readBy.length > 0) && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-note text-muted-foreground">
          {j?.model && <span data-model>Model <span className="text-foreground">{modelName(j.model)}</span>{j.modelWanted && j.modelWanted !== j.model && ` (asked ${j.modelWanted})`}</span>}
          {j?.todo && <span className="flex gap-1">Todo <Button variant="link" size="sm" onClick={() => openModal({ kind: "todo", id: j.todo! })} className="h-auto p-0 text-note">{j.todo}</Button></span>}
          {!!i.reads?.length && <span className="flex gap-1">Reads {i.reads.map((a) => celLink(a))}</span>}
          {readBy.length > 0 && <span className="flex gap-1">Read by {readBy.map((a) => celLink(a))}</span>}
        </div>
      )}
      <div className="flex flex-col gap-2">
        {i.formula && (
          <More label="Formula"><code className="block rounded-md bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap">{`${i.label} = ${i.formula}`}</code></More>
        )}
        {!!i.runs?.length && (
          <More label={`Earlier runs (${i.runs.length})`}>
            <ul className="flex flex-col gap-2">
              {i.runs.map((r, n) => (
                <li key={n} className="text-note">
                  <div className="flex flex-wrap gap-x-2">
                    <span className={cn("font-medium", (r as Stale).stale && "text-muted-foreground")}>{r.outcome}</span>
                    <span className="text-muted-foreground">{[r.name, ago(r.end ?? r.start), costs.job(r) !== undefined && usd(costs.job(r))].filter(Boolean).join(" · ")}</span>
                  </div>
                  {r.result && <div className="line-clamp-2 font-mono text-xs break-words text-muted-foreground">{r.result}</div>}
                </li>
              ))}
            </ul>
          </More>
        )}
        <More label="Screen" open={screen} onOpenChange={setScreen}>
          <div className="flex flex-col overflow-hidden rounded-xl border"><Cel block={block} info={i} feed={feed(block)} onExpand={onExpand} embedded /></div>
        </More>
      </div>
    </div>
  )
}

// ---- The window ----
const VIEWS = { map: "Map", state: "By state", todo: "By todo" }
type View = keyof typeof VIEWS
const VIEW = "sheet.view" // view state (lib/view.ts)
adopt(VIEW, "log.workers.view", (s) => s)

export default function SheetViewer({ target, onClose }: { target: SheetTarget; onClose: () => void }) {
  const wide = useWide()
  const { sheet, error } = useSheet()
  const [kept, setView] = useView<string>(VIEW, "map")
  const view: View = kept === "state" || kept === "todo" ? kept : "map"
  const [picked, setPicked] = useState<string>()
  const [alone, setAlone] = useState<string>() // a cel opened alone, full size (⤢ in its screen)
  const { sent, answer } = useAnswers(sheet)
  const costs = useCosts(sheet)
  const live = useTodosLive("sheet")
  const feedAlone = useFeeds(alone ? [alone] : [])
  // A cel asked for by link (#sheet/<address or worker>) is picked once the sheet is in.
  const want = target.cel
  const wanted = useMemo(() => {
    if (!want || !sheet) return undefined
    if (want.block && sheet.blocks[want.block]) return want.block
    return Object.entries(sheet.blocks).find(([, i]) => (want.worker && i.worker === want.worker) || (want.label && i.label === want.label))?.[0]
  }, [want, sheet])
  useEffect(() => setPicked(wanted), [wanted])
  const rows: Row[] = useMemo(() => (sheet ? windowOf(sheet).cels.filter((c) => sheet.blocks[c.block]).map((c) => [c.block, sheet.blocks[c.block]]) : []), [sheet])
  const sel = picked && sheet?.blocks[picked] ? picked : undefined
  const pick = (b: string) => setPicked((p) => (p === b && wide ? undefined : b))
  const p: Pick = { sel, pick, sent, answer, costs }
  const choose = (v: string) => setView(v)
  const needs = rows.filter(([, i]) => shownState(i) === "needs")
  const missing = !!want && !!sheet && !wanted

  const overview = sheet ? (
    <div className="flex flex-col gap-4 px-3 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]">
      <p data-sentence className="max-w-2xl text-sm text-pretty">{missing ? `No ${want?.worker ?? `cel(${want?.label})`} in the sheet now. ` : ""}{sentence(rows)}</p>
      {view !== "state" && <Group title="Needs you" rows={needs} {...p} />}
      <Tabs value={view} onValueChange={choose}>
        <TabsList>{Object.entries(VIEWS).map(([v, name]) => <TabsTrigger key={v} value={v}>{name}</TabsTrigger>)}</TabsList>
        <TabsContent value="map" className="pt-2"><SheetMap sheet={sheet} sel={sel} pick={pick} costs={costs} /></TabsContent>
        <TabsContent value="state" className="flex flex-col gap-3 pt-2">
          {STATES.map(([s, title]) => <Group key={s} title={title} rows={rows.filter(([, i]) => shownState(i) === s)} {...p} />)}
        </TabsContent>
        <TabsContent value="todo" className="flex flex-col gap-3 pt-2">
          {byTodo(rows).map(([t, rs]) => <Group key={t} title={t ? `Todo ${t}` : "No todo"} rows={rs} todo={t || undefined} cost={t ? costs.todo(t) : undefined} holdup={t ? live[t] : undefined} {...p} />)}
        </TabsContent>
      </Tabs>
    </div>
  ) : (
    <div className="grid h-40 place-items-center text-note text-muted-foreground">{error ? "Can't reach Rex." : "Loading the sheet…"}</div>
  )
  const panel = sel && sheet && <Panel key={sel} block={sel} sheet={sheet} onClose={wide ? () => setPicked(undefined) : undefined} onExpand={() => setAlone(sel)} {...p} />
  const back = alone ? () => setAlone(undefined) : !wide && sel ? () => setPicked(undefined) : undefined

  return (
    <Modal wide title="Workers" icon={<SystemIcon name="Workers" />} back={back} lesson="workers" onClose={onClose} data-modal="sheet" data-sheet>
      {alone && sheet ? (
        <Cel key={alone} block={alone} info={sheet.blocks[alone]} feed={feedAlone(alone)} onBack={() => setAlone(undefined)} />
      ) : wide ? (
        <div className="flex min-h-0 flex-1">
          <div className="min-w-0 flex-1 overflow-y-auto overscroll-contain">{overview}</div>
          {panel && <div className="w-[clamp(340px,34%,480px)] shrink-0 overflow-y-auto overscroll-contain border-l">{panel}</div>}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{panel || overview}</div>
      )}
    </Modal>
  )
}
