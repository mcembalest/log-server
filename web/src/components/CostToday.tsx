// The Cost explorer's first view: one day (today unless stepped back), its overall cost (lib/cost overall: log's own calls
// plus Claude Code's) by hour as single-colour bars; an hour picked opens its minutes the same way. Where the money went
// (causes, threads, Claude Code sources, the hour's calls, the ledger) waits in one collapsed section below, "What it was
// spent on", the only place log and Claude Code are named apart. Lifetime (components/CostExplorer) is one toggle away.
//
// Data: GET /api/cost/daily?by=hour&from&to&calls=1 for the day (its buckets carry total, claudeCode, causes and threads;
// its calls are log's model calls), the same for the day before (the header's comparison), and ?by=minute&from&to for
// the hour picked (costhistory.mjs).
import { TZ } from "@/lib/instance"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import { ClaudeCodeSection, LedgerLine, type ClaudeCode, type Ledger } from "@/components/ClaudeCode"
import { usd, tokens, fmtHour, useWidth, niceTicks, axisUsd, axisTokens, overall, overallTokens, cents, barPath, type Metric } from "@/lib/cost"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { UsageTable } from "@/components/UsageTable"
import { Skeleton } from "@/components/ui/skeleton"
import { Num } from "@/components/Num"
import { fetchQ } from "@/components/Records"

// The header's figure is Usage's named view cost-today (usage/views.sql: log's turns plus the day's jobs, from
// log.sqlite and the job records), so a tap opens exactly the rows it adds up.
const nyDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ })
// The chart's dollars from the same views (cost-by-hour, cost-by-minute: [{hour, minute?, threads, claude_code}]),
// laid over telemetry's dense buckets, which keep tokens, causes and calls. Keyed by New York hour and minute.
type Cell = { threads: number | null; claude_code: number | null }
const nyHM = (ms: number) => {
  const [h, m] = new Date(ms).toLocaleTimeString("en-GB", { timeZone: TZ, hour12: false }).split(":").map(Number)
  return { h: h % 24, m }
}
function useCells(name: "cost-by-hour" | "cost-by-minute", day: number) {
  const [v, setV] = useState<{ day: number; cells: Map<string, Cell> }>()
  useEffect(() => {
    let gone = false
    const load = () =>
      fetchQ(name, nyDay(day), false).then(
        (q) => {
          const cells = new Map<string, Cell>()
          for (const r of (Array.isArray(q.value) ? q.value : []) as Record<string, number | null>[])
            cells.set(r.minute == null ? `${r.hour}` : `${r.hour}:${r.minute}`, { threads: r.threads, claude_code: r.claude_code })
          if (!gone) setV({ day, cells })
        },
        () => {},
      )
    load()
    const timer = day + 86_400_000 > Date.now() ? setInterval(load, 60_000) : undefined
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [name, day])
  return v?.day === day ? v.cells : undefined
}
function overlay<B extends Bucket>(buckets: B[], cells: Map<string, Cell> | undefined, byMinute: boolean): B[] {
  if (!cells) return buckets
  return buckets.map((b) => {
    const { h, m } = nyHM(b.start)
    const c = cells.get(byMinute ? `${h}:${m}` : `${h}`)
    const cc = c?.claude_code ?? 0
    return { ...b, total: c?.threads ?? 0, claudeCode: b.claudeCode ? { ...b.claudeCode, total: cc } : cc ? { total: cc, calls: 0, cwds: {} } : b.claudeCode }
  })
}

export function useDayTotal(day: number) {
  const [v, setV] = useState<{ day: number; usd: number | null; row?: Record<string, number | null> }>()
  useEffect(() => {
    let gone = false
    const load = () =>
      fetchQ("cost-today", nyDay(day), false).then(
        (q) => {
          const row = Array.isArray(q.value) ? (q.value[0] as Record<string, number | null>) : undefined
          if (!gone) setV({ day, usd: row ? Number(row.usd ?? 0) : Number(q.value), row })
        },
        () => !gone && setV({ day, usd: null }),
      )
    load()
    const timer = day + 86_400_000 > Date.now() ? setInterval(load, 60_000) : undefined
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [day])
  return v?.day === day ? v : undefined
}

export const CAUSES = [
  { key: "io", name: "Output + input", short: "output", bg: "bg-viz-model", fill: "fill-viz-model" },
  { key: "cacheRead", name: "Cache read", short: "read", bg: "bg-viz-tool", fill: "fill-viz-tool" },
  { key: "turn", name: "Write: new turn", short: "new turn", bg: "bg-viz-other", fill: "fill-viz-other" },
  { key: "idle", name: "Write: after idle", short: "idle rewrite", bg: "bg-viz-c4", fill: "fill-viz-c4" },
  { key: "compaction", name: "Write: after compaction", short: "post-compaction", bg: "bg-viz-c5", fill: "fill-viz-c5" },
  { key: "compactionCall", name: "Compaction call", short: "compaction", bg: "bg-viz-c6", fill: "fill-viz-c6" },
  { key: "warm", name: "Keep-warm ping", short: "warm", bg: "bg-viz-c7", fill: "fill-viz-c7" },
] as const
export type Cause = (typeof CAUSES)[number]["key"]
export type Causes = Record<Cause, number>
const CAUSE_NOTE: Record<Cause, string> = {
  io: "the tokens the model wrote, and the few it read uncached",
  cacheRead: "re-reading the cached context on every call",
  turn: "caching each turn's new content",
  idle: "re-caching a whole thread after the 1h cache expired",
  compaction: "re-caching a thread's new compacted prefix",
  compactionCall: "a compaction's own model call (none since the lossless switch)",
  warm: "retired: keep-warm pings that re-read an idle thread's cache, on old days only",
}

type Bucket = {
  date: string
  start: number
  total: number
  calls: number
  causes: Causes
  threads: Record<string, number>
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  claudeCode?: { total: number; calls: number; tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number }; cwds: Record<string, number>; sources?: Record<string, number> }
}
type Call = {
  at: number
  thread: number | null
  title: string
  model: string
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
  cause: Cause
}
export type Window = {
  at: number
  total: number
  lifetime: number
  lifetimeClaudeCode?: number
  ledger?: Ledger
  claudeCode?: ClaudeCode
  causes: Causes
  threads: Record<string, number>
  titles: Record<string, string>
  days: Bucket[]
  calls?: Call[]
}

const HOUR = 3_600_000
const MINUTE = 60_000

const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "–")
const midnight = (t: number) => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
const addDays = (t: number, n: number) => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime()
}
const fmtTime = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
const fmtDay = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })
const causeOf = (k: string) => CAUSES.find((c) => c.key === k) ?? CAUSES[0]

// GET a window of /api/cost/daily; refetched every minute while it reaches now.
export const useWindow = (q: { by: "hour" | "minute"; from: number; to: number; calls?: boolean } | undefined) => {
  const [data, setData] = useState<{ key: string; value: Window | null }>()
  const key = q ? `by=${q.by}&from=${q.from}&to=${q.to}${q.calls ? "&calls=1" : ""}` : ""
  const live = !!q && q.to > Date.now()
  useEffect(() => {
    if (!key) return
    let gone = false
    const load = () =>
      fetch(`/api/cost/daily?${key}`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (v) => !gone && setData({ key, value: v }),
          () => !gone && setData({ key, value: null }),
        )
    load()
    const timer = live ? setInterval(load, 60_000) : undefined
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [key, live])
  return data?.key === key ? data.value : undefined
}

// The one collapsed section both views keep their breakdown in.
export function SpentOn({ children }: { children: ReactNode }) {
  return (
    <Collapsible className="flex flex-col gap-4 border-t pt-2" data-spent-on>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="group -ml-2 self-start">
          What it was spent on
          <ChevronDown className="transition-transform group-data-[state=open]:rotate-180" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-6">{children}</CollapsibleContent>
    </Collapsible>
  )
}

export function CostToday() {
  const [day, setDay] = useState(() => midnight(Date.now()))
  const [picked, setPicked] = useState<string>()
  const [metric, setMetric] = useState<Metric>("usd")
  const isToday = day === midnight(Date.now())
  const data = useWindow({ by: "hour", from: day, to: addDays(day, 1), calls: true })
  const dayView = useDayTotal(day)
  const total = dayView?.usd
  const prior = useDayTotal(addDays(day, -1))?.usd
  const before = useWindow({ by: "hour", from: addDays(day, -1), to: day })
  // The hour opened below the chart: the one picked, else the latest that cost anything.
  const hour = data?.days.find((b) => b.date === picked) ?? [...(data?.days ?? [])].reverse().find((b) => overall(b) > 0)
  const rawMinutes = useWindow(hour ? { by: "minute", from: hour.start, to: hour.start + HOUR } : undefined)
  const hourCells = useCells("cost-by-hour", day)
  const minuteCells = useCells("cost-by-minute", day)
  const hours = useMemo(() => (data ? overlay(data.days, hourCells, false) : []), [data, hourCells])
  const minutes = useMemo(() => (rawMinutes ? { ...rawMinutes, days: overlay(rawMinutes.days, minuteCells, true) } : rawMinutes), [rawMinutes, minuteCells])
  const hourShown = hour && hours.find((b) => b.start === hour.start)

  const step = (n: number) => {
    setDay((d) => addDays(d, n))
    setPicked(undefined)
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" aria-label="Day before" onClick={() => step(-1)}>
          <ChevronLeft />
        </Button>
        <div className="min-w-0 flex-1 truncate text-center text-sm font-medium sm:flex-none sm:px-2">{isToday ? `Today, ${fmtDay(day)}` : fmtDay(day)}</div>
        <Button variant="ghost" size="icon-sm" aria-label="Day after" disabled={isToday} onClick={() => step(1)}>
          <ChevronRight />
        </Button>
        {!isToday && (
          <Button variant="ghost" size="sm" onClick={() => step(Math.round((midnight(Date.now()) - day) / 86_400_000))}>
            Today
          </Button>
        )}
      </div>

      {data === null ? (
        <div className="text-sm text-muted-foreground">Couldn't load the day's cost.</div>
      ) : !data ? (
        <Skeleton className="h-80 rounded-xl bg-muted/60" />
      ) : (
        <>
          <UsageTable day={day} isToday={isToday} view={dayView?.row} dayName={nyDay(day)} />
          <div className="flex flex-col gap-0.5" data-day-total>
            <div className="text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">
              {total === undefined ? <Skeleton className="h-9 w-32 rounded-md bg-muted/60 sm:h-10" /> : total === null ? cents(overall(data)) : <Num q="cost-today" day={nyDay(day)}>{cents(total)}</Num>}
            </div>
            <div className="text-xs text-muted-foreground tabular-nums">
              {prior != null ? `vs ${cents(prior)} ${isToday ? "yesterday" : "the day before"}` : before ? `vs ${cents(overall(before))} ${isToday ? "yesterday" : "the day before"}` : " "}
            </div>
          </div>
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={metric} onValueChange={(v) => v && setMetric(v as Metric)} className="self-start" aria-label="Chart unit">
            <ToggleGroupItem value="usd">Dollars</ToggleGroupItem>
            <ToggleGroupItem value="tokens">Tokens</ToggleGroupItem>
          </ToggleGroup>
          <HourChart day={day} buckets={hours} picked={hour?.date} onPick={setPicked} metric={metric} />
          {hourShown && <MinuteChart hour={hourShown} minutes={minutes} metric={metric} />}
          <SpentOn>
            <DayBreakdown data={data} hour={hour} />
          </SpentOn>
        </>
      )}
    </div>
  )
}

// ---- The bars ----

// Single-colour bars of overall cost, one per bucket, on a time axis.
function Bars({
  buckets,
  slot,
  from,
  to,
  height,
  picked,
  hover,
  onHover,
  onPick,
  ticks,
  label,
  metric = "usd",
}: {
  buckets: Bucket[]
  slot: number
  from: number
  to: number
  height: number
  picked?: string
  hover?: string
  onHover: (k?: string) => void
  onPick?: (k: string) => void
  ticks: { t: number; text: string }[]
  label: string
  metric?: Metric
}) {
  const [ref, width] = useWidth()
  const val = metric === "tokens" ? overallTokens : overall
  const axis = metric === "tokens" ? axisTokens : axisUsd
  const left = width >= 640 ? 48 : 40
  const right = 6
  const plotW = Math.max(10, width - left - right)
  const top = 6
  const base = top + height
  const x = (t: number) => left + ((t - from) / (to - from)) * plotW
  const yTicks = niceTicks(Math.max(...buckets.map(val), metric === "tokens" ? 1 : 0.01))
  const yMax = yTicks.at(-1)!
  const y = (v: number) => base - (v / yMax) * height
  const hit = (clientX: number, el: SVGSVGElement) => {
    const t = from + ((clientX - el.getBoundingClientRect().left - left) / plotW) * (to - from)
    return buckets.find((b) => t >= b.start && t < b.start + slot)?.date
  }
  const focus = hover ?? picked
  return (
    <div ref={ref} className="w-full select-none">
      {width > 0 && (
        <svg
          width={width}
          height={base + 24}
          className={cn("block touch-pan-y", onPick && "cursor-pointer")}
          role="img"
          aria-label={label}
          onPointerMove={(e) => e.pointerType === "mouse" && onHover(hit(e.clientX, e.currentTarget))}
          onPointerLeave={() => onHover(undefined)}
          onClick={(e) => {
            const k = hit(e.clientX, e.currentTarget)
            if (!k) return
            if (onPick) onPick(k)
            else onHover(k)
          }}
        >
          {yTicks.map((t) => (
            <g key={t}>
              <line x1={left} x2={width - right} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
              <text x={left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground tabular-nums" fontSize={11}>
                {axis(t)}
              </text>
            </g>
          ))}
          {buckets.map((b) =>
            b.date === focus ? <rect key={`h${b.date}`} x={x(b.start)} width={x(b.start + slot) - x(b.start)} y={top} height={height} className="fill-muted" /> : null,
          )}
          {buckets.map((b) => {
            const v = val(b)
            if (v <= 0) return null
            const x0 = x(b.start)
            const w = x(b.start + slot) - x0
            const gap = Math.min(2, w * 0.25)
            return <path key={b.date} d={barPath(x0 + gap / 2, y(v), Math.max(1, w - gap), base)} className={cn("fill-viz-model", focus && b.date !== focus && "opacity-60")} />
          })}
          <line x1={left} x2={width - right} y1={base} y2={base} className="stroke-muted-foreground/50" strokeWidth={1} />
          {ticks
            .filter((t) => t.t >= from && t.t <= to)
            .map((t) => (
              <text key={t.t} x={x(t.t)} y={base + 17} textAnchor="middle" className="fill-muted-foreground tabular-nums" fontSize={11}>
                {t.text}
              </text>
            ))}
        </svg>
      )}
    </div>
  )
}

// One line under the pointer: the bucket's time and its overall cost.
function Reading({ text, b, hint, metric }: { text: string; b?: Bucket; hint: string; metric: Metric }) {
  return (
    <div className="min-h-5 text-xs text-muted-foreground tabular-nums" data-reading>
      {b ? (
        <>
          {text} · <span className="font-medium text-foreground">{metric === "tokens" ? `${tokens(overallTokens(b))} tokens` : usd(overall(b))}</span>
        </>
      ) : (
        hint
      )}
    </div>
  )
}

function HourChart({ day, buckets, picked, onPick, metric }: { day: number; buckets: Bucket[]; picked?: string; onPick: (k: string) => void; metric: Metric }) {
  const [hover, setHover] = useState<string>()
  const to = addDays(day, 1)
  const [ref, width] = useWidth()
  const every = width >= 900 ? 2 : width >= 500 ? 3 : 6
  const ticks = useMemo(() => {
    const out = []
    const d = new Date(day)
    for (let h = 0; h <= 24; h += every) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime()
      out.push({ t, text: h === 24 ? "" : fmtHour(t) })
    }
    return out
  }, [day, every])
  const shown = buckets.find((b) => b.date === (hover ?? picked))
  return (
    <div ref={ref} className="flex flex-col gap-2">
      <Reading text={shown ? `${fmtHour(shown.start)}–${fmtHour(shown.start + HOUR)}` : ""} b={shown} hint="Hover or tap an hour." metric={metric} />
      <Bars metric={metric} label={metric === "tokens" ? "Tokens by hour" : "Cost by hour"} buckets={buckets} slot={HOUR} from={day} to={to} height={width >= 640 ? 240 : 180} picked={picked} hover={hover} onHover={setHover} onPick={onPick} ticks={ticks} />
    </div>
  )
}

// The hour picked, by minute.
function MinuteChart({ hour, minutes, metric }: { hour: Bucket; minutes: Window | null | undefined; metric: Metric }) {
  const [hover, setHover] = useState<string>()
  const [ref, width] = useWidth()
  const every = width >= 640 ? 5 : 15
  const ticks = useMemo(() => {
    const out = []
    for (let m = 0; m <= 60; m += every) out.push({ t: hour.start + m * MINUTE, text: m === 60 ? "" : fmtTime(hour.start + m * MINUTE) })
    return out
  }, [hour.start, every])
  const shown = minutes?.days.find((b) => b.date === hover)
  return (
    <section ref={ref} className="flex flex-col gap-2 rounded-xl border p-4" data-hour>
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-meta tracking-wide text-muted-foreground uppercase">
          {fmtHour(hour.start)}–{fmtHour(hour.start + HOUR)}, by minute
        </div>
        <div className="text-lg font-semibold tracking-tight tabular-nums">{metric === "tokens" ? tokens(overallTokens(hour)) : usd(overall(hour))}</div>
      </div>
      <Reading text={shown ? fmtTime(shown.start) : ""} b={shown} hint="Hover or tap a minute." metric={metric} />
      {minutes === undefined ? (
        <Skeleton className="h-36 rounded-lg bg-muted/60" />
      ) : minutes === null ? (
        <div className="text-xs text-muted-foreground">Couldn't load the minutes.</div>
      ) : (
        <Bars metric={metric} label={metric === "tokens" ? "Tokens by minute" : "Cost by minute"} buckets={minutes.days} slot={MINUTE} from={hour.start} to={hour.start + HOUR} height={120} hover={hover} onHover={setHover} ticks={ticks} />
      )}
    </section>
  )
}

// ---- What it was spent on ----

function DayBreakdown({ data, hour }: { data: Window; hour?: Bucket }) {
  const calls = data.days.reduce((n, d) => n + d.calls, 0)
  const cc = data.claudeCode
  const threads = Object.entries(data.threads)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
  const causes = CAUSES.filter((c) => data.causes[c.key] > 0)
  const cacheWrites = data.causes.turn + data.causes.idle + data.causes.compaction
  const perCall = calls ? data.total - data.causes.compactionCall - (data.causes.warm ?? 0) : 0
  const hourCalls = hour ? (data.calls ?? []).filter((c) => c.at >= hour.start && c.at < hour.start + HOUR) : []
  return (
    <>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
        <Stat label="log's threads" value={cents(data.total)} sub={`${calls.toLocaleString()} model calls${data.total > 0 ? "" : ", none metered"}`} />
        <Stat label="Claude Code" value={cents(cc?.total ?? 0)} sub={`${(cc?.calls ?? 0).toLocaleString()} calls, workers and sessions`} />
        <Stat label="log per call" value={perCall > 0 ? usd(perCall / calls) : "–"} sub="compaction calls aside" />
        <Stat label="log cache writes" value={cacheWrites > 0 ? usd(cacheWrites) : "–"} sub={cacheWrites > 0 ? `${pct(data.causes.idle + data.causes.compaction, data.total)} rewrote a whole thread` : "none measured"} />
      </div>

      <section className="flex flex-col gap-3">
        <div className="text-meta tracking-wide text-muted-foreground uppercase">log, by cause</div>
        {data.total > 0 && <CauseBar causes={data.causes} total={data.total} />}
        <div className="grid gap-x-8 gap-y-1.5 text-xs tabular-nums sm:grid-cols-2">
          {causes.map((c) => (
            <div key={c.key} className="flex min-w-0 items-baseline gap-2">
              <span className={cn("size-2.5 shrink-0 translate-y-[1px] rounded-[2px]", c.bg)} />
              <span className="shrink-0 font-medium">{c.name}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{CAUSE_NOTE[c.key]}</span>
              <span className="shrink-0 text-muted-foreground">{pct(data.causes[c.key], data.total)}</span>
              <span className="w-14 shrink-0 text-right font-medium">{usd(data.causes[c.key])}</span>
            </div>
          ))}
        </div>
        {threads.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums" data-threads>
            <span className="text-meta tracking-wide uppercase">By thread</span>
            {threads.map(([t, v]) => (
              <span key={t} className="max-w-full truncate">
                {data.titles[t] ?? t} <span className="font-medium text-foreground">{usd(v)}</span>
              </span>
            ))}
          </div>
        )}
        <LedgerLine ledger={data.ledger} total={data.lifetime} />
      </section>

      <ClaudeCodeSection cc={cc} />

      {hour && hourCalls.length > 0 && (
        <section className="flex flex-col gap-2">
          <div className="text-meta tracking-wide text-muted-foreground uppercase">
            log's calls, {fmtHour(hour.start)}–{fmtHour(hour.start + HOUR)}
          </div>
          <Calls calls={hourCalls} />
        </section>
      )}
    </>
  )
}

export function CauseBar({ causes, total, className }: { causes: Causes; total: number; className?: string }) {
  if (total <= 0) return null
  return (
    <div className={cn("flex h-2.5 gap-0.5 overflow-hidden rounded-full", className)} role="img" aria-label={CAUSES.filter((c) => causes[c.key] > 0).map((c) => `${c.name} ${usd(causes[c.key])}`).join(", ")}>
      {CAUSES.filter((c) => causes[c.key] > 0).map((c) => (
        <span key={c.key} className={c.bg} style={{ width: `${(causes[c.key] / total) * 100}%` }} title={`${c.name}: ${usd(causes[c.key])}`} />
      ))}
    </div>
  )
}

export function Stat({ label, value, sub, className }: { label: string; value: ReactNode; sub?: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      <div className="truncate text-meta tracking-wide text-muted-foreground uppercase">{label}</div>
      <div className="text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">{value}</div>
      {sub && <div className="truncate text-xs text-muted-foreground">{sub}</div>}
    </div>
  )
}

// Every call in the hour, newest first: time, thread, cause, tokens, cost. Rows stack on a phone.
function Calls({ calls }: { calls: Call[] }) {
  const [all, setAll] = useState(false)
  const rows = [...calls].sort((a, b) => b.at - a.at)
  const shown = all ? rows : rows.slice(0, 25)
  if (!rows.length) return null
  return (
    <div className="flex flex-col">
      <div className="hidden grid-cols-[4.5rem_minmax(0,1fr)_9rem_8rem_4rem] gap-x-3 border-b pb-1 text-meta tracking-wide text-muted-foreground uppercase sm:grid">
        <span>Time</span>
        <span>Thread</span>
        <span>Cause</span>
        <span className="text-right">Tokens r / w / out</span>
        <span className="text-right">Cost</span>
      </div>
      <ol className="flex flex-col divide-y text-xs tabular-nums">
        {shown.map((c, i) => {
          const k = causeOf(c.cause)
          return (
            <li key={`${c.at}-${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 py-1.5 sm:grid-cols-[4.5rem_minmax(0,1fr)_9rem_8rem_4rem] sm:items-baseline">
              <span className="text-muted-foreground sm:col-start-1 sm:row-start-1">
                {new Date(c.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}
              </span>
              <span className="text-right font-medium sm:col-start-5 sm:row-start-1">{c.cost.total > 0 ? usd(c.cost.total) : "–"}</span>
              <span className="col-span-2 truncate sm:col-span-1 sm:row-start-1 sm:col-start-2">{c.title}</span>
              <span className="flex items-center gap-1.5 text-muted-foreground sm:row-start-1 sm:col-start-3">
                <span className={cn("size-2 shrink-0 rounded-[2px]", k.bg)} />
                <span className="truncate">{k.name}</span>
              </span>
              <span className="text-right text-muted-foreground sm:row-start-1 sm:col-start-4">
                {c.tokens.cacheRead > 0 ? tokens(c.tokens.cacheRead) : "–"} / {c.tokens.cacheWrite > 0 ? tokens(c.tokens.cacheWrite) : "–"} / {tokens(c.tokens.output)}
              </span>
            </li>
          )
        })}
      </ol>
      {rows.length > shown.length && (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>
          Show all {rows.length} calls
        </Button>
      )}
    </div>
  )
}
