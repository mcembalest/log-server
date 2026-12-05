// What log's telemetry shows (server: telemetry.mjs): one answer's trace as a small timeline in its Info, and the
// Usage line of the contact card. Both are fetched only when opened.
//
// Hand-rolled: shadcn's chart is Recharts, which has no timeline (Gantt) form, and a 30-bar sparkline doesn't need it.
import { useEffect, useMemo, useState } from "react"
import { ChartColumn } from "lucide-react"
import { cn } from "@/lib/utils"
import { openCost, cents } from "@/lib/cost"
import { useDayTotal } from "@/components/CostToday"
import { Skeleton } from "@/components/ui/skeleton"
import { Item } from "@/components/ui/item"

type Bar = {
  kind: "model" | "tool" | "phase"
  label: string
  start: number
  end: number
  source?: "native" | "mcp" | "host"
  firstChunkMs?: number
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  cacheShare?: number
  cost?: number
  stop?: string
  error?: boolean
  nested?: boolean
  resumed?: boolean
  outcome?: string
}
// What ran the turn (harness.mjs capabilities, as /api/trace sends them): everything below is drawn from what is declared
// and what is present, never from which harness or provider it was. A source is host (pi-durable ran the tool), mcp (Log's
// tool, called by an external harness) or native (the harness's own tool).
type Harness = {
  id: string
  loop: "pi-durable" | "external"
  caching: "explicit" | "implicit" | "none"
  measuresModelCalls: boolean
  nativeTools: boolean
  billing: "metered" | "quota"
  billingLabel?: string
}
type Trace = {
  start: number
  end: number
  harness?: Harness
  bars: Bar[]
  totals: { cost?: number; output: number; cacheShare?: number; models?: number; tools: number }
}

export const ms = (n?: number) =>
  n === undefined ? "–" : n < 1000 ? `${Math.round(n)} ms` : n < 60_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s`
export const usd = (n?: number) => (n === undefined ? "–" : n >= 10 ? `$${n.toFixed(0)}` : n >= 0.1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(3)}` : "$0")
export const pct = (n?: number) => (n === undefined ? "–" : `${Math.round(n * 100)}%`)
const tok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))

const KINDS = [
  { kind: "model", name: "model", color: "bg-viz-model" },
  { kind: "tool", name: "tools", color: "bg-viz-tool" },
  { kind: "phase", name: "other", color: "bg-viz-other" },
] as const

// Parallel bars of one kind stack into lanes: each bar takes the first lane free by its start.
function lanes(bars: Bar[]) {
  const ends: number[] = []
  return bars.map((b) => {
    let i = ends.findIndex((e) => e <= b.start)
    if (i < 0) i = ends.push(0) - 1
    ends[i] = Math.max(b.end, b.start + 1)
    return { bar: b, lane: i }
  })
}

const SOURCE = { native: "native", mcp: "MCP", host: "host" } as const
const metered = (h?: Harness) => h?.billing !== "quota"

function detail(b: Bar, h?: Harness) {
  const parts = [ms(b.end - b.start)]
  if (b.kind === "model") {
    if (b.firstChunkMs !== undefined) parts.push(`first chunk ${ms(b.firstChunkMs)}`)
    if (b.tokens) parts.push(`${tok(b.tokens.input + b.tokens.cacheRead + b.tokens.cacheWrite)} in · ${tok(b.tokens.output)} out`)
    if (b.cacheShare !== undefined) parts.push(`cache ${pct(b.cacheShare)}`)
    if (metered(h) && b.cost !== undefined) parts.push(usd(b.cost))
    if (b.stop && b.stop !== "stop" && b.stop !== "toolUse") parts.push(b.stop)
  } else {
    if (h?.nativeTools && b.source) parts.push(SOURCE[b.source])
    if (b.nested) parts.push("from codemode")
    if (b.outcome && b.outcome !== "done") parts.push(b.outcome)
    if (b.resumed) parts.push("resumed after restart")
  }
  return parts.join(" · ")
}

// One answer's trace: model calls, tool calls and other phases as bars on one time axis, parallel ones stacked.
// Hovering (or tapping) a bar shows its numbers on the line beneath. onModels hears which models the turn called.
export function TraceTimeline({ entries, onModels }: { entries: number[]; onModels?: (models: string[]) => void }) {
  const [trace, setTrace] = useState<Trace | null | "loading">("loading")
  const [hover, setHover] = useState<Bar>()
  const key = entries.join(",")
  useEffect(() => {
    fetch(`/api/trace?entry=${key}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (t: Trace | null) => {
          setTrace(t)
          onModels?.([...new Set(t?.bars.filter((b) => b.kind === "model").map((b) => b.label.replace(/^[^/]+\//, "")) ?? [])])
        },
        () => setTrace(null),
      )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const groups = useMemo(() => {
    if (!trace || trace === "loading") return []
    return KINDS.map((k) => ({ ...k, rows: lanes(trace.bars.filter((b) => b.kind === k.kind)) })).filter((g) => g.rows.length)
  }, [trace])
  if (trace === "loading") return <Skeleton className="h-10 rounded-md bg-muted/60" />
  if (!trace) return <div className="text-meta text-muted-foreground">No trace for this answer (telemetry began after it).</div>
  const span = Math.max(trace.end - trace.start, 1)
  const t = trace.totals
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-x-2 text-meta text-muted-foreground tabular-nums">
        <span className="font-medium text-foreground">{ms(span)}</span>
        {trace.harness?.measuresModelCalls !== false && t.models !== undefined && (
          <span>
            {t.models} model {t.models === 1 ? "call" : "calls"}
          </span>
        )}
        <span>{t.tools} {t.tools === 1 ? "tool" : "tools"}</span>
        {t.cacheShare !== undefined && <span>cache {pct(t.cacheShare)}</span>}
        {metered(trace.harness) ? t.cost !== undefined && <span>{usd(t.cost)}</span> : trace.harness?.billingLabel && <span>{trace.harness.billingLabel}</span>}
      </div>
      <div className="flex flex-col gap-1">
        {groups.map((g) => {
          const height = Math.max(...g.rows.map((r) => r.lane)) + 1
          return (
            <div key={g.kind} className="flex items-start gap-2">
              <span className="w-10 shrink-0 text-meta leading-none text-muted-foreground">{g.name}</span>
              <div className="relative flex-1" style={{ height: height * 10 - 2 }}>
                {g.rows.map(({ bar, lane }, i) => (
                  <button
                    key={i}
                    aria-label={`${bar.label}: ${detail(bar, trace.harness)}`}
                    onMouseEnter={() => setHover(bar)}
                    onFocus={() => setHover(bar)}
                    onClick={() => setHover(bar)}
                    className={cn(
                      "absolute h-2 min-w-[3px] rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      g.color,
                      bar.nested && "opacity-70",
                      bar.error && "ring-1 ring-destructive",
                      hover === bar && "ring-2 ring-foreground/40",
                    )}
                    style={{ left: `${(bar.start / span) * 100}%`, width: `${((bar.end - bar.start) / span) * 100}%`, top: lane * 10 }}
                  />
                ))}
              </div>
            </div>
          )
        })}
      </div>
      <div className="flex justify-between pl-12 text-meta text-muted-foreground/70 tabular-nums">
        <span>0</span>
        <span>{ms(span / 2)}</span>
        <span>{ms(span)}</span>
      </div>
      <div className="min-h-4 truncate text-meta text-muted-foreground tabular-nums">
        {hover ? (
          <>
            <span className="font-medium text-foreground">{hover.label}</span> · {detail(hover, trace.harness)}
          </>
        ) : (
          "Hover or tap a bar."
        )}
      </div>
    </div>
  )
}

// ---- Usage ----

// The contact card's Usage: one line, today's cost from the same view as the Usage header (cost-today, usage/views.sql:
// log's threads plus Claude Code), so the two never differ; it opens the Cost explorer on today.
export function UsageLine({ onExplore }: { onExplore?: () => void } = {}) {
  const [midnight] = useState(() => new Date(new Date().setHours(0, 0, 0, 0)).getTime())
  const today = useDayTotal(midnight)?.usd
  if (today === undefined) return <Skeleton className="h-5 rounded bg-muted/60" />
  return (
    <Item asChild className="group -mx-1 w-auto min-w-0 flex-nowrap gap-1.5 rounded-md border-0 px-1 py-0 text-note leading-[inherit] transition-none hover:bg-muted">
    <button
      onClick={() => {
        onExplore?.()
        openCost()
      }}
      title="Cost explorer: today by hour"
      data-usage-line
      className="text-left"
    >
      <ChartColumn className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
      <span className="font-medium tabular-nums underline decoration-muted-foreground/40 underline-offset-2">{today != null ? cents(today) : "–"}</span>
      <span className="truncate text-muted-foreground">today</span>
    </button>
    </Item>
  )
}
