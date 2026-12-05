// A codemode step, opened under the turn's steps: a wiring diagram of the calls it made, then the script (highlighted,
// first lines only until Show all). The calls come from the server (GET /api/tool/<id>: the result's details joined with
// each nested task's start and end), never from parsing the script. Calls that overlapped in time split the wire
// (parallel); groups that didn't follow each other down it (sequential).
// Hand-rolled SVG: no stock shadcn component draws a diagram; each box's detail is a stock Popover (tap) plus a title (hover).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { cn } from "cn"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useFold } from "@/lib/fold"
import { Skeleton } from "@/components/ui/skeleton"

export type CodemodeCall = {
  id: number
  name: string
  args: string
  status: "running" | "ok" | "error" | "cancelled"
  durationMs?: number
  error?: string
  start?: number
  end?: number
}

const LINES = 8

let hljsPromise: Promise<typeof import("highlight.js/lib/common").default> | undefined

// Show all or not is kept by the step's id (lib/fold).
export function Script({ id, code }: { id: string; code: string }) {
  const [all, setAll] = useFold(id)
  const [html, setHtml] = useState<string>()
  const lines = code.replace(/\n$/, "").split("\n")
  // Hiding just a line or two saves nothing.
  const long = lines.length > LINES + 2
  const shown = all || !long ? code : lines.slice(0, LINES).join("\n")
  useEffect(() => {
    let live = true
    setHtml(undefined)
    ;(hljsPromise ??= import("highlight.js/lib/common").then((m) => m.default)).then((hljs) => {
      if (live) setHtml(hljs.highlight(shown, { language: "javascript", ignoreIllegals: true }).value)
    })
    return () => {
      live = false
    }
  }, [shown])
  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-x-auto rounded-lg bg-black/5 dark:bg-white/5">
        {html !== undefined ? (
          <pre className="hljs p-3 font-mono text-xs leading-relaxed" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <pre className="p-3 font-mono text-xs leading-relaxed">{shown}</pre>
        )}
      </div>
      {long && (
        <button onClick={() => setAll(!all)} aria-expanded={all} data-fold={id} data-use="Expand all" className="w-fit text-meta text-muted-foreground hover:text-foreground max-sm:min-h-10 max-sm:text-xs">
          {all ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  )
}

// What a box says after the tool's name: the command, path or the like, cut to ~40 characters.
const summary = (args: string) => {
  let a: unknown
  try {
    a = JSON.parse(args)
  } catch {
    // Cut for display, so no longer JSON: take the command or path from its start.
    const m = /^\{"(?:command|path|pattern|url|query)":"((?:[^"\\]|\\.)*)/.exec(args)
    a = m ? { command: m[1].replace(/\\(.)/g, "$1") } : args
  }
  const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>
  const what = o.command ?? o.path ?? o.pattern ?? o.url ?? o.query ?? (Array.isArray(a) && typeof a[0] === "string" ? a[0] : undefined)
  const text = typeof what === "string" ? (what.split("\n").find((l) => l.trim()) ?? "") : typeof a === "string" ? a : args
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

const seconds = (ms?: number) => (ms === undefined ? "" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`)

// Calls in groups that overlapped in time, in time order. Calls without times (an older record) each stand alone.
function groups(calls: CodemodeCall[]): CodemodeCall[][] {
  const timed = calls.filter((c) => c.start !== undefined && c.end !== undefined).sort((a, b) => a.start! - b.start! || a.id - b.id)
  if (timed.length < calls.length) return [...calls].sort((a, b) => a.id - b.id).map((c) => [c])
  const out: CodemodeCall[][] = []
  let end = -Infinity
  for (const c of timed) {
    if (c.start! < end) out.at(-1)!.push(c)
    else out.push([c])
    end = Math.max(end, c.end!)
  }
  return out
}

// The diagram's measures, in px. A stage (a wire segment and a row of boxes) comes to about 40-60 px.
const BOX_H = 46 // a box: name, argument, duration
const GAP = 16 // the wire between two stages
const FAN = 16 // a split or merge
const BUS = 9 // from a row's bus to its boxes, when a parallel group wraps
const ROW_GAP = 6 // between the wrapped rows of one group
const SEP = 8 // between boxes side by side
const MIN_W = 96 // narrower than this, a group wraps into rows instead
const ONE_W = 240 // the widest a box gets
const MAX_W = 640 // the widest the whole diagram gets
const RAIL = 10 // room either side of a wrapped group for its rails
const TERM = 22 // the script and return terminals

type Placed = { call: CodemodeCall; x: number; y: number; w: number }
type Mark = { x: number; y: number; text: string; end?: boolean }

// Lays the groups out top to bottom on one trunk at the middle: a single call sits on it; a parallel group splits it
// into one wire per call and merges them again; a group too wide for one row wraps, its rows hung between two rails.
function layout(gs: CodemodeCall[][], width: number) {
  const wd = Math.min(width, MAX_W)
  const cx = Math.round(wd / 2)
  const boxes: Placed[] = []
  const wires: string[] = []
  const dots: [number, number][] = []
  const marks: Mark[] = []
  let y = TERM
  gs.forEach((g, i) => {
    wires.push(`M${cx} ${y}v${GAP}`)
    const mid = y + GAP / 2 + 3.5
    if (i > 0) marks.push({ x: cx - 7, y: mid, text: "∘", end: true })
    if (g.length > 1) marks.push({ x: cx + 7, y: mid, text: `⊗ parallel ×${g.length}` })
    y += GAP
    if (g.length === 1) {
      const w = Math.min(wd, ONE_W)
      boxes.push({ call: g[0], x: cx - w / 2, y, w })
      y += BOX_H
      return
    }
    const fit = (room: number) => Math.max(1, Math.floor((room + SEP) / (MIN_W + SEP)))
    const oneRow = fit(wd) >= g.length
    const room = oneRow ? wd : wd - 2 * RAIL
    const cols = Math.min(g.length, fit(room))
    const w = Math.min(ONE_W, (room - SEP * (cols - 1)) / cols)
    const x0 = cx - (cols * w + (cols - 1) * SEP) / 2
    const colX = (j: number) => x0 + j * (w + SEP)
    const mx = (j: number) => colX(j) + w / 2
    dots.push([cx, y])
    if (oneRow) {
      // Split, one box per wire, merge: the wires bend out from the trunk and back.
      const top = y + FAN
      const bottom = top + BOX_H
      g.forEach((c, j) => {
        boxes.push({ call: c, x: colX(j), y: top, w })
        wires.push(`M${cx} ${y}C${cx} ${y + FAN * 0.6} ${mx(j)} ${top - FAN * 0.6} ${mx(j)} ${top}`)
        wires.push(`M${mx(j)} ${bottom}C${mx(j)} ${bottom + FAN * 0.6} ${cx} ${bottom + FAN * 0.4} ${cx} ${bottom + FAN}`)
      })
      y = bottom + FAN
    } else {
      // Wrapped: each row hangs off its own bus; a rail at the left feeds the buses above, one at the right takes
      // the buses below down to the merge.
      const rows = Math.ceil(g.length / cols)
      const xl = x0 - RAIL / 2 - 2
      const xr = x0 + cols * w + (cols - 1) * SEP + RAIL / 2 + 2
      const rowH = BUS + BOX_H + BUS + ROW_GAP
      wires.push(`M${cx} ${y}v${FAN}`)
      const first = y + FAN
      for (let r = 0; r < rows; r++) {
        const ry = first + r * rowH
        const row = g.slice(r * cols, (r + 1) * cols)
        const yb = ry + BUS + BOX_H + BUS
        wires.push(`M${xl} ${ry}H${mx(row.length - 1)}`, `M${mx(0)} ${yb}H${xr}`)
        row.forEach((c, j) => {
          boxes.push({ call: c, x: colX(j), y: ry + BUS, w })
          wires.push(`M${mx(j)} ${ry}v${BUS}`, `M${mx(j)} ${yb - BUS}v${BUS}`)
        })
      }
      const last = first + (rows - 1) * rowH
      const lastBottom = last + BUS + BOX_H + BUS
      wires.push(`M${xl} ${first}V${last}`, `M${xr} ${first + BUS + BOX_H + BUS}V${lastBottom}`, `M${cx} ${lastBottom}v${FAN}`)
      y = lastBottom + FAN
    }
    dots.push([cx, y])
  })
  wires.push(`M${cx} ${y}v${GAP}`)
  y += GAP
  return { wd, cx, boxes, wires, dots, marks, height: y + TERM }
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s)

function Box({ call, x, y, w }: Placed) {
  const ms = call.durationMs ?? (call.start !== undefined && call.end !== undefined ? call.end - call.start : undefined)
  const bad = call.status === "error"
  const running = call.status === "running"
  const tip = [call.name, seconds(ms), call.status !== "ok" && call.status].filter(Boolean).join(" · ")
  return (
    <Popover>
      <PopoverTrigger asChild>
        <g role="button" tabIndex={0} aria-label={tip} className={cn("group cursor-pointer outline-none", bad && "text-red-600 dark:text-red-400", running && "animate-pulse")}>
          <title>{tip}</title>
          <rect
            x={x + 0.75}
            y={y + 0.75}
            width={w - 1.5}
            height={BOX_H - 1.5}
            rx={7}
            className="fill-background transition-colors group-hover:fill-muted group-focus-visible:fill-muted"
            stroke="currentColor"
            strokeOpacity={bad ? 0.9 : 0.5}
            strokeWidth={1.5}
            strokeDasharray={call.status === "cancelled" || running ? "4 3" : undefined}
          />
          <text x={x + 8} y={y + 15} fill="currentColor" fontSize={11.5} fontWeight={600}>
            {cut(call.name, Math.floor((w - 16) / 6.8))}
          </text>
          <text x={x + 8} y={y + 28} fill="currentColor" fillOpacity={0.75} fontSize={10} className="font-mono">
            {cut(summary(call.args), Math.floor((w - 16) / 6.1))}
          </text>
          <text x={x + 8} y={y + 40} fill="currentColor" fillOpacity={0.55} fontSize={9.5} className="tabular-nums">
            {[seconds(ms), call.status !== "ok" && call.status].filter(Boolean).join(" · ")}
          </text>
        </g>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] text-xs" align="start">
        <div className="flex items-center gap-2">
          <span className="font-medium">{call.name}</span>
          <span className={cn(bad ? "text-red-500" : call.status === "ok" ? "text-green-600 dark:text-green-500" : "text-muted-foreground")}>{call.status}</span>
          <span className="ml-auto tabular-nums text-muted-foreground">{seconds(ms)}</span>
        </div>
        <pre className="max-h-48 overflow-auto font-mono text-meta whitespace-pre-wrap break-all text-muted-foreground">{call.args}</pre>
        {call.error && <pre className="max-h-32 overflow-auto font-mono text-meta whitespace-pre-wrap text-red-500">{call.error}</pre>}
      </PopoverContent>
    </Popover>
  )
}

// The calls as a string diagram, read top to bottom: the script's wire runs down to its return, through a box per
// call; calls that ran at once split the wire and merge it again. Sized to its container, so it never scrolls sideways.
export function Wiring({ calls }: { calls: CodemodeCall[] }) {
  const gs = useMemo(() => groups(calls), [calls])
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  const l = useMemo(() => (width ? layout(gs, width) : undefined), [gs, width])
  if (!calls.length) return <div className="text-meta text-muted-foreground">No tool calls.</div>
  return (
    <div ref={ref} className="w-full min-w-0 text-foreground">
      {l && (
        <svg width={l.wd} height={l.height} viewBox={`0 0 ${l.wd} ${l.height}`} className="block overflow-visible" role="img" aria-label={`Wiring of ${calls.length} tool calls`}>
          <g fill="none" stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.5} strokeLinecap="round">
            {l.wires.map((d, i) => (
              <path key={i} d={d} />
            ))}
          </g>
          <g fill="currentColor" fillOpacity={0.55}>
            {l.dots.map(([x, y], i) => (
              <circle key={i} cx={x} cy={y} r={2.5} />
            ))}
          </g>
          <g fill="currentColor" fillOpacity={0.55} fontSize={10}>
            {l.marks.map((m, i) => (
              <text key={i} x={m.x} y={m.y} textAnchor={m.end ? "end" : "start"} fontSize={m.end ? 17 : 10}>
                {m.text}
              </text>
            ))}
          </g>
          <Terminal x={l.cx} y={TERM} label="script" top />
          <Terminal x={l.cx} y={l.height - TERM} label="return" />
          {l.boxes.map((b) => (
            <Box key={b.call.id} {...b} />
          ))}
        </svg>
      )}
    </div>
  )
}

// The script's input at the top, its return at the bottom: a ring on the wire and a label beyond it.
function Terminal({ x, y, label, top }: { x: number; y: number; label: string; top?: boolean }) {
  return (
    <g>
      <circle cx={x} cy={y} r={3.5} className="fill-background" stroke="currentColor" strokeOpacity={0.6} strokeWidth={1.5} />
      <text x={x} y={top ? y - 9 : y + 17} textAnchor="middle" fill="currentColor" fillOpacity={0.6} fontSize={10} fontWeight={500} className="tracking-wide uppercase">
        {label}
      </text>
    </g>
  )
}

// The step itself, fetched when the steps are opened.
export function CodemodeStep({ id }: { id: string }) {
  const [call, setCall] = useState<{ arguments: Record<string, unknown>; calls?: CodemodeCall[] } | null>()
  useEffect(() => {
    fetch(`/api/tool/${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setCall, () => setCall(null))
  }, [id])
  if (call === undefined) return <Skeleton className="h-16 rounded-lg bg-black/5 dark:bg-white/5" />
  if (call === null) return null
  const code = typeof call.arguments.code === "string" ? call.arguments.code : ""
  return (
    <div className="flex flex-col gap-2 pt-1 pb-2">
      {call.calls ? <Wiring calls={call.calls} /> : <div className="text-meta text-muted-foreground animate-pulse">running…</div>}
      {code && <Script id={`tool:${id}:code`} code={code} />}
    </div>
  )
}
