// The Cost explorer opens on today, by hour (components/CostToday). Lifetime, a toggle away, is the overall cost (lib/cost
// overall: log's own calls plus Claude Code's) over its whole life, per week, day or hour, as single-colour bars, with the
// moments that explain it (the user's life, big builds, tool switches) as thin vertical rules, like supply-chain shocks on a
// price chart. Where it went (log and Claude Code apart, log's parts and models, cost per model call, the ledger) waits in
// "What it was spent on" (CostToday SpentOn), collapsed. Opened from the contact card's Usage (lib/cost): a wide modal
// (components/Modal) at #cost.
//
// Data: GET /api/cost/daily[?by=hour] (costhistory.mjs): every model call in log.sqlite, reconciled with the usage snapshots
// for compactions, every Claude Code call (claudeCode, per bucket), plus the moments records (usage/moments.mjs) and
// auto-flagged shock days. Weeks are summed here from the day buckets, Monday to Sunday in local time.
//
// The charts are hand-built SVG (no chart library is a dependency), drawn at the container's real pixel width so text
// stays crisp at 390 and at 2560. Moment labels go into up to three lanes and fold into numbered dots (details below
// the chart) when they would collide or the screen is narrow. Cost per model call is a second chart on the same time
// axis, never a second y-scale.
import { TZ } from "@/lib/instance"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { ExternalLink, Scissors, ZoomIn, ZoomOut } from "lucide-react"
import { Modal } from "@/components/Modal"
import { CostToday, SpentOn } from "@/components/CostToday"
import { Workers } from "@/components/Workers"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { ClaudeCodeSection, LedgerLine, type ClaudeCode, type Ledger } from "@/components/ClaudeCode"
import { usd, tokens, fmtHour, useWidth, niceTicks, axisUsd, overall, overallTokens, axisTokens, cents, barPath, type Metric } from "@/lib/cost"
import { Skeleton } from "@/components/ui/skeleton"
import { Item } from "@/components/ui/item"
import { Num } from "@/components/Num"
import { fetchQ } from "@/components/Records"

// A span's cost from the named views (usage/views.sql: cost-today for one New York day, cost-span for several). The
// figure shown stays the chart's own (costhistory.mjs); it opens the view's rows only where the two agree to the cent,
// since days before 30 Nov still hold ledger-only compaction calls no row can show (the user decides what Lifetime means;
// UI.md rule 14).
const nyDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ })
function useSpan(from: number, to: number): { usd?: number; num: (children: ReactNode) => ReactNode } {
  const one = to - from <= DAY + HOUR && nyDay(from) === nyDay(to - 1)
  const [day, args] = one ? [nyDay(from), undefined] : [undefined, { from: nyDay(from), to: nyDay(to) }]
  const [usd, setUsd] = useState<{ key: string; v: number }>()
  const key = `${from}-${to}`
  useEffect(() => {
    let gone = false
    fetchQ(one ? "cost-today" : "cost-span", day, false, args).then(
      (q) => !gone && setUsd({ key, v: Array.isArray(q.value) ? Number(q.value[0]?.usd ?? 0) : Number(q.value) }),
      () => {},
    )
    return () => {
      gone = true
    }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  const q = one ? "cost-today" : "cost-span"
  return { usd: usd?.key === key ? usd.v : undefined, num: (children) => <Num q={q} day={day} args={args}>{children}</Num> }
}
// Lifetime from the lifetime view (its rows: recorded days, cache-warming pings and ledger-only calls per thread).
function useLifetime(): ReturnType<typeof useSpan> {
  const [v, setV] = useState<number>()
  useEffect(() => {
    fetchQ("lifetime", undefined, false).then((q) => setV(Array.isArray(q.value) ? Number(q.value[0]?.usd ?? 0) : Number(q.value)), () => {})
  }, [])
  return { usd: v, num: (children) => <Num q="lifetime">{children}</Num> }
}
const agrees = (span: { usd?: number }, figure: number) => span.usd !== undefined && Math.abs(span.usd - figure) < 0.02
const linked = (span: ReturnType<typeof useSpan>, figure: number) => (agrees(span, figure) ? span.num(cents(figure)) : cents(figure))

// ---- Data ----

type Parts = { input: number; output: number; cacheRead: number; cacheWrite: number }
type Bucket = {
  date: string
  start: number
  total: number
  cost: Parts & { other: number }
  tokens: Parts
  models: Record<string, number>
  calls: number
  claudeCode?: { total: number; calls: number; tokens?: Parts }
}
type Side = { cost: number; calls: number; perCall?: number; perDay: number; days: number }
type Moment = {
  date: string
  at?: number
  title: string
  kind: "life" | "build" | "tool" | "shock"
  note?: string
  link?: string
  split?: { before: Side; after: Side }
}
type Shock = { date: string; total: number; median: number; ratio: number }
type CostData = {
  at: number
  by: "day" | "hour"
  first?: string
  last?: string
  total: number
  models: Record<string, number>
  reconciled: number
  ledger?: Ledger
  claudeCode?: ClaudeCode
  days: Bucket[]
  shocks: Shock[]
  moments: Moment[]
}
type Scale = "week" | "day" | "hour"
type View = { key: string; start: number; end: number; b: Bucket }

const HOUR = 3_600_000
const DAY = 86_400_000

// A model's name without its provider/ prefix (and a leading claude-), whichever provider it is; an @key suffix stays.
const shortModel = (m: string) => m.replace(/^[^/]+\//, "").replace(/^claude-/, "")
const perCall = (b: Bucket) => (b.calls ? (b.total - b.cost.other) / b.calls : undefined)
const context = (b: Bucket) => (b.calls ? (b.tokens.input + b.tokens.cacheRead + b.tokens.cacheWrite) / b.calls : undefined)
const momentAt = (m: Moment) => m.at ?? new Date(m.date.length === 10 ? `${m.date}T12:00` : m.date).getTime()
const dayStart = (date: string) => {
  const [y, m, d] = date.split("-").map(Number)
  return new Date(y, m - 1, d).getTime()
}
const fmtDay = (t: number, year = false) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) })
const fmtWhen = (t: number) =>
  new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const label = (v: View, scale: Scale) =>
  scale === "hour"
    ? `${new Date(v.start).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}, ${fmtHour(v.start)}–${fmtHour(v.end)}`
    : scale === "week"
      ? `Week of ${new Date(v.start).toLocaleDateString(undefined, { weekday: "short", month: "long", day: "numeric", year: "numeric" })}`
      : new Date(v.start).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })

const empty = (date: string, start: number): Bucket => ({
  date,
  start,
  total: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, other: 0 },
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  models: {},
  calls: 0,
  claudeCode: { total: 0, calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
})
const add = (a: Bucket, b: Bucket) => {
  a.total += b.total
  a.calls += b.calls
  for (const k of Object.keys(a.cost) as (keyof Bucket["cost"])[]) a.cost[k] += b.cost[k]
  for (const k of Object.keys(a.tokens) as (keyof Parts)[]) a.tokens[k] += b.tokens[k]
  for (const [m, v] of Object.entries(b.models)) a.models[m] = (a.models[m] ?? 0) + v
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const k of Object.keys(t) as (keyof Parts)[]) t[k] = (a.claudeCode?.tokens?.[k] ?? 0) + (b.claudeCode?.tokens?.[k] ?? 0)
  a.claudeCode = { total: (a.claudeCode?.total ?? 0) + (b.claudeCode?.total ?? 0), calls: (a.claudeCode?.calls ?? 0) + (b.claudeCode?.calls ?? 0), tokens: t }
}

// Weeks (Monday to Sunday, local time) are summed from days here; hours and days come from the server.
const toViews = (days: Bucket[], scale: Scale): View[] => {
  if (scale !== "week") return days.map((b) => ({ key: b.date, start: b.start, end: b.start + (scale === "hour" ? HOUR : DAY), b }))
  const weeks = new Map<number, View>()
  for (const d of days) {
    const s = new Date(d.start)
    const start = new Date(s.getFullYear(), s.getMonth(), s.getDate() - ((s.getDay() + 6) % 7)).getTime()
    let v = weeks.get(start)
    if (!v) {
      const w = new Date(start)
      const key = `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, "0")}-${String(w.getDate()).padStart(2, "0")}`
      v = { key, start, end: new Date(w.getFullYear(), w.getMonth(), w.getDate() + 7).getTime(), b: empty(key, start) }
      weeks.set(start, v)
    }
    add(v.b, d)
  }
  return [...weeks.values()]
}

const useCost = (by: "day" | "hour", open: boolean) => {
  const [data, setData] = useState<Partial<Record<"day" | "hour", CostData | null>>>({})
  useEffect(() => {
    if (!open) return
    let gone = false
    fetch(`/api/cost/daily${by === "hour" ? "?by=hour" : ""}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (d) => !gone && setData((s) => ({ ...s, [by]: d })),
        () => !gone && setData((s) => ({ ...s, [by]: null })),
      )
    return () => void (gone = true)
  }, [by, open])
  return data
}

// ---- Mounting ----

// Opens on today, by hour and cause (components/CostToday); the lifetime explorer and the workers' jobs
// (components/Workers) are one toggle away. #cost/workers opens on the workers.
type Span = "today" | "lifetime" | "workers"
export function CostModal({ span: first, onClose }: { span?: "workers"; onClose: () => void }) {
  const [span, setSpan] = useState<Span>(first ?? "today")
  return (
    <Modal
      wide
      title="Usage"
      sub={
        span === "today"
          ? "The day's cost, hour by hour; pick an hour for its minutes."
          : span === "lifetime"
            ? "Every week, day or hour since the first message, with the moments that explain the jumps."
            : "What each worker job cost, how long it took and how it ended, by model."
      }
      lesson="usage"
      onClose={onClose}
      data-modal="cost"
    >
      <div className="flex flex-col gap-6 px-4 pt-4 pb-8 sm:px-8 sm:pt-6">
        <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={span} onValueChange={(v) => v && setSpan(v as Span)} className="self-start">
          <ToggleGroupItem value="today">Today</ToggleGroupItem>
          <ToggleGroupItem value="lifetime">Lifetime</ToggleGroupItem>
          <ToggleGroupItem value="workers">Workers</ToggleGroupItem>
        </ToggleGroup>
        {span === "today" ? <CostToday /> : span === "lifetime" ? <Explorer open /> : <Workers />}
      </div>
    </Modal>
  )
}

// ---- The explorer ----

const KINDS: Record<Moment["kind"], { name: string; fill: string; stroke: string; bg: string }> = {
  build: { name: "Build", fill: "fill-foreground", stroke: "stroke-foreground", bg: "bg-foreground" },
  tool: { name: "Tool", fill: "fill-violet-500 dark:fill-violet-400", stroke: "stroke-violet-500 dark:stroke-violet-400", bg: "bg-violet-500 dark:bg-violet-400" },
  life: { name: "Life", fill: "fill-viz-other", stroke: "stroke-viz-other", bg: "bg-viz-other" },
  shock: { name: "Shock", fill: "fill-viz-tool", stroke: "stroke-viz-tool", bg: "bg-viz-tool" },
}
const kindOf = (m: Moment) => KINDS[m.kind] ?? KINDS.build

function Explorer({ open }: { open: boolean }) {
  const [scale, setScale] = useState<Scale>("day")
  const [cumulative, setCumulative] = useState(false)
  const [metric, setMetric] = useState<Metric>("usd")
  const [zoom, setZoom] = useState<{ from: number; to: number }>()
  const [picked, setPicked] = useState<string>()
  const [hover, setHover] = useState<string>()
  const [moment, setMoment] = useState<number>()
  const [splitAt, setSplitAt] = useState<number>()
  const all = useCost(scale === "hour" ? "hour" : "day", open)
  const [weekAgo] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - 6).getTime())
  const week = useSpan(weekAgo, weekAgo + 7 * DAY)
  const life = useLifetime()
  const data = all[scale === "hour" ? "hour" : "day"] ?? all.day ?? all.hour

  const moments = useMemo(() => (data?.moments ?? []).map((m) => ({ ...m, at: momentAt(m) })).sort((a, b) => a.at - b.at), [data])
  // The before/after story: the moment chosen, else the cost controls, else none.
  const split = moments.find((m) => m.at === splitAt) ?? moments.find((m) => m.split && /cost/i.test(m.title))
  // While the other resolution loads, the one at hand stands in (hours can't make weeks, so they show as hours).
  const effective: Scale = data?.by === "hour" ? "hour" : scale === "hour" ? "day" : scale
  const views = useMemo(() => {
    if (!data) return []
    const v = toViews(data.days, effective)
    return zoom ? v.filter((x) => x.end > zoom.from && x.start < zoom.to) : v
  }, [data, effective, zoom])

  if (data === null) return <div className="text-sm text-muted-foreground">Couldn't load the cost history.</div>
  if (!data) return <Skeleton className="h-80 rounded-xl bg-muted/60" />
  if (!data.days.length) return <div className="text-sm text-muted-foreground">No model calls yet.</div>

  const calls = data.days.reduce((n, d) => n + d.calls, 0)
  const lifetime = overall(data)
  const firstDay = dayStart(data.days[0].date.slice(0, 10))
  const lifeDays = Math.max(1, Math.round((dayStart(data.days.at(-1)!.date.slice(0, 10)) - firstDay) / DAY) + 1)
  const lastWeek = data.days.filter((d) => d.start >= weekAgo).reduce((n, d) => n + overall(d), 0)
  const focus = views.find((v) => v.key === (hover ?? picked)) ?? [...views].reverse().find((v) => overall(v.b) > 0)
  const shockFor = (v: View) => (effective === "week" ? undefined : data.shocks.find((s) => s.date === v.key.slice(0, 10)))
  const chosen = moment !== undefined ? moments[moment] : undefined
  const zoomTo = (s: Scale, v: View) => {
    setScale(s)
    setZoom({ from: v.start, to: v.end })
    setPicked(undefined)
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-3">
        <Stat label="Lifetime" value={linked(life, lifetime)} sub={`${lifeDays} days since ${fmtDay(firstDay, true)}`} />
        <Stat label="Per day" value={usd(lifetime / lifeDays)} sub="on average" />
        <Stat className="col-span-2 lg:col-span-1" label="Last 7 days" value={linked(week, lastWeek)} sub={`${usd(lastWeek / 7)} a day`} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={scale}
          onValueChange={(v) => {
            if (!v) return
            setScale(v as Scale)
            setPicked(undefined)
            setZoom(undefined)
          }}
        >
          <ToggleGroupItem value="week">Week</ToggleGroupItem>
          <ToggleGroupItem value="day">Day</ToggleGroupItem>
          <ToggleGroupItem value="hour">Hour</ToggleGroupItem>
        </ToggleGroup>
        <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={cumulative ? "cum" : "each"} onValueChange={(v) => v && setCumulative(v === "cum")}>
          <ToggleGroupItem value="each">Per {effective}</ToggleGroupItem>
          <ToggleGroupItem value="cum">Cumulative</ToggleGroupItem>
        </ToggleGroup>
        {effective === "week" && (
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={metric} onValueChange={(v) => v && setMetric(v as Metric)} aria-label="Weekly bars unit">
            <ToggleGroupItem value="usd">Dollars</ToggleGroupItem>
            <ToggleGroupItem value="tokens">Tokens</ToggleGroupItem>
          </ToggleGroup>
        )}
        {zoom && (
          <Button variant="ghost" size="sm" onClick={() => setZoom(undefined)}>
            <ZoomOut /> Whole life
          </Button>
        )}
        <Legend moments={moments} hasShocks={data.shocks.length > 0} />
      </div>

      <TimeCharts
        views={views}
        scale={effective}
        cumulative={cumulative}
        metric={effective === "week" ? metric : "usd"}
        moments={moments}
        split={split}
        shocks={data.shocks}
        hover={hover ?? picked}
        onHover={setHover}
        onPick={(k) => setPicked((p) => (p === k ? undefined : k))}
        chosen={moment}
        onMoment={(i) => setMoment((m) => (m === i ? undefined : i))}
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {focus && (
          <Focus
            view={focus}
            scale={effective}
            onZoom={effective === "week" ? () => zoomTo("day", focus) : effective === "day" ? () => zoomTo("hour", focus) : undefined}
            zoomTo={effective === "week" ? "Days" : "Hours"}
          />
        )}
        <Moments
          moments={moments}
          chosen={chosen}
          split={split}
          onChoose={(i) => setMoment((m) => (m === i ? undefined : i))}
          onSplit={(m) => setSplitAt(m.at)}
        />
      </div>

      <SpentOn>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
          <Stat label="log's threads" value={cents(data.total)} sub={`${calls.toLocaleString()} model calls`} />
          <Stat label="Claude Code" value={cents(data.claudeCode?.total ?? 0)} sub={`${(data.claudeCode?.calls ?? 0).toLocaleString()} calls, workers and sessions`} />
          <Stat label="log per model call" value={usd((data.total - data.reconciled) / Math.max(1, calls))} sub="grows with the context it re-reads" />
          {split?.split ? (
            <Stat
              label={`Since ${split.title.toLowerCase()}`}
              value={
                <span className="flex items-baseline gap-1.5">
                  <span className="text-muted-foreground line-through decoration-1">{usd(split.split.before.perCall)}</span>
                  <span>{usd(split.split.after.perCall)}</span>
                  <span className="text-sm font-normal text-muted-foreground">/call</span>
                </span>
              }
              sub={`${change(split.split.before.perCall, split.split.after.perCall)} per call · ${usd(split.split.before.perDay)} → ${usd(split.split.after.perDay)} a day`}
            />
          ) : (
            <Stat label="Models" value={String(Object.keys(data.models).length)} sub={Object.keys(data.models).map(shortModel).join(", ")} />
          )}
        </div>
        <PerCallChart views={views} moments={moments} split={split} chosen={moment} hover={hover ?? picked} onHover={setHover} onPick={(k) => setPicked((p) => (p === k ? undefined : k))} />
        {focus && <Parts view={focus} scale={effective} shock={shockFor(focus)} />}
        <ClaudeCodeSection cc={data.claudeCode} />
        <LedgerLine ledger={data.ledger} total={data.total} />
        {data.reconciled > 0.01 && (
          <p className="text-meta text-muted-foreground">
            log's figure includes {usd(data.reconciled)} of compaction summaries from before telemetry (Nov 3), counted by the daily usage snapshots and placed on the hour of each compaction; since then each compaction call is counted at its own time.
          </p>
        )}
      </SpentOn>
    </div>
  )
}

const change = (a?: number, b?: number) => (a && b !== undefined ? `${b < a ? "−" : "+"}${Math.abs(Math.round((1 - b / a) * 100))}%` : "")

function Stat({ label, value, sub, className }: { label: string; value: ReactNode; sub?: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      <div className="truncate text-meta tracking-wide text-muted-foreground uppercase">{label}</div>
      <div className="text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">{value}</div>
      {sub && <div className="truncate text-xs text-muted-foreground">{sub}</div>}
    </div>
  )
}

function Legend({ moments, hasShocks }: { moments: Moment[]; hasShocks: boolean }) {
  const kinds = [...new Set(moments.map((m) => m.kind))].filter((k) => KINDS[k])
  return (
    <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2 rounded-[2px] bg-viz-model" /> Cost
      </span>
      {kinds.map((k) => (
        <span key={k} className="flex items-center gap-1.5">
          <span className={cn("h-3 w-px", KINDS[k].bg)} /> {KINDS[k].name}
        </span>
      ))}
      {hasShocks && (
        <span className="flex items-center gap-1.5">
          <svg width="8" height="8" viewBox="0 0 8 8" className="fill-viz-tool">
            <path d="M4 0 8 8H0Z" />
          </svg>
          Shock day
        </span>
      )}
    </div>
  )
}

// ---- Charts ----


let measurer: CanvasRenderingContext2D | null = null
const textWidth = (s: string, px: number) => {
  measurer ??= document.createElement("canvas").getContext("2d")
  if (!measurer) return s.length * px * 0.55
  measurer.font = `500 ${px}px "Geist Variable", system-ui, sans-serif`
  return measurer.measureText(s).width
}

// lane >= 0 with an anchor: a text label; otherwise a numbered dot (narrow: lane -1-n is dot lane n; wide: folded).
type Placed = { i: number; x: number; lane: number; anchor?: "start" | "end"; w?: number }

// Moment labels: wide screens get up to three lanes of text, each label starting at its rule (or ending at it near the
// right edge); one that fits nowhere folds into a numbered dot. Narrow screens get numbered dots only, staggered.
const placeLabels = (xs: { i: number; x: number; text: string }[], width: number, wide: boolean, px: number): { placed: Placed[]; lanes: number } => {
  const placed: Placed[] = []
  if (!wide) {
    const ends: number[] = []
    for (const m of xs) {
      let lane = ends.findIndex((e) => m.x - e >= 20)
      if (lane < 0) lane = ends.length < 3 ? ends.length : ends.indexOf(Math.min(...ends))
      ends[lane] = m.x
      placed.push({ i: m.i, x: m.x, lane: -1 - lane })
    }
    return { placed, lanes: Math.max(1, ends.length) }
  }
  const ends: number[] = [-Infinity, -Infinity, -Infinity]
  for (const m of xs) {
    const w = textWidth(m.text, px) + 14
    let done = false
    for (let lane = 0; lane < 3 && !done; lane++) {
      const right = m.x + w <= width
      const from = right ? m.x : m.x - w
      if (from - ends[lane] >= 8 && from >= 0) {
        ends[lane] = right ? m.x + w : m.x
        placed.push({ i: m.i, x: m.x, lane, anchor: right ? "start" : "end", w })
        done = true
      }
    }
    if (!done) placed.push({ i: m.i, x: m.x, lane: -1 })
  }
  // Folded dots get a row of their own under the text lanes.
  const text = Math.max(0, ...placed.map((p) => p.lane + 1))
  return { placed, lanes: Math.max(1, text + (placed.some((p) => p.lane < 0) ? 1 : 0)) }
}

function TimeCharts({
  views,
  scale,
  cumulative,
  metric,
  moments,
  split,
  shocks,
  hover,
  onHover,
  onPick,
  chosen,
  onMoment,
}: {
  views: View[]
  scale: Scale
  cumulative: boolean
  metric: Metric
  moments: (Moment & { at: number })[]
  split?: Moment & { at: number }
  shocks: Shock[]
  hover?: string
  onHover: (k?: string) => void
  onPick: (k: string) => void
  chosen?: number
  onMoment: (i: number) => void
}) {
  const [ref, width] = useWidth()
  const wide = width >= 640
  const px = width >= 1600 ? 13 : 12
  const left = wide ? 52 : 40
  const right = wide ? 16 : 8
  const plotW = Math.max(10, width - left - right)
  const from = views[0]?.start ?? 0
  const to = views.at(-1)?.end ?? 1
  const x = (t: number) => left + ((t - from) / (to - from)) * plotW

  const visible = moments.map((m, i) => ({ m, i })).filter(({ m }) => m.at >= from && m.at <= to)
  const { placed, lanes } = placeLabels(
    visible.map(({ m, i }) => ({ i, x: x(m.at), text: m.title })),
    width - right,
    wide,
    px,
  )
  const laneH = wide ? Math.max(px + 9, 22) : 20
  const top = lanes * laneH + 10
  const plotH = wide ? Math.min(380, Math.max(240, Math.round(width * 0.22))) : 220
  const base = top + plotH
  const height = base + 34

  const val = metric === "tokens" ? overallTokens : overall
  const axis = metric === "tokens" ? axisTokens : axisUsd
  let run = 0
  const series = views.map((v) => (run += val(v.b)))
  const values = cumulative ? series : views.map((v) => val(v.b))
  const ticks = niceTicks(Math.max(...values, metric === "tokens" ? 1 : 0.01))
  const yMax = ticks[ticks.length - 1]
  const y = (v: number) => base - (v / yMax) * plotH

  const xTicks = timeTicks(from, to, plotW, scale)
  const hit = (clientX: number, el: SVGSVGElement) => {
    const r = el.getBoundingClientRect()
    const t = from + ((clientX - r.left - left) / plotW) * (to - from)
    return views.find((v) => t >= v.start && t < v.end)?.key
  }
  const hovered = views.find((v) => v.key === hover)

  const rules = (y0: number, y1: number, faint: boolean) =>
    visible.map(({ m, i }) => {
      const isSplit = m === split
      return (
        <line
          key={i}
          x1={x(m.at)}
          x2={x(m.at)}
          y1={y0}
          y2={y1}
          className={cn(kindOf(m).stroke, faint ? "opacity-25" : chosen === i || isSplit ? "opacity-90" : "opacity-50")}
          strokeWidth={chosen === i || isSplit ? 1.5 : 1}
          strokeDasharray={isSplit || chosen === i ? undefined : "3 3"}
        />
      )
    })

  const events = {
    onPointerMove: (e: React.PointerEvent<SVGSVGElement>) => e.pointerType === "mouse" && onHover(hit(e.clientX, e.currentTarget)),
    onPointerLeave: () => onHover(undefined),
    onClick: (e: React.MouseEvent<SVGSVGElement>) => {
      const k = hit(e.clientX, e.currentTarget)
      if (k) onPick(k)
    },
  }

  return (
    <div ref={ref} className="flex w-full flex-col gap-1 select-none">
      {width > 0 && (
        <>
          <svg width={width} height={height} className="block touch-pan-y" role="img" aria-label="Cost over time with moments" {...events}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={left} x2={width - right} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
                <text x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground tabular-nums" fontSize={px - 1}>
                  {axis(t)}
                </text>
              </g>
            ))}
            {hovered && <rect x={x(hovered.start)} width={Math.max(1, x(hovered.end) - x(hovered.start))} y={top} height={plotH} className="fill-muted" />}
            {split && split.at >= from && split.at <= to && (
              <>
                <text x={x(split.at) - 6} y={top + 14} textAnchor="end" className="fill-muted-foreground" fontSize={px - 1}>
                  before
                </text>
                <text x={x(split.at) + 6} y={top + 14} className="fill-muted-foreground" fontSize={px - 1}>
                  after
                </text>
              </>
            )}
            {cumulative ? (
              <Area views={views} series={series} x={x} y={y} base={base} />
            ) : (
              views.map((v) => {
                const total = val(v.b)
                if (!total) return null
                const x0 = x(v.start)
                const w = x(v.end) - x0
                const gap = Math.min(2, w * 0.25)
                const bw = Math.max(1, w - gap)
                return <path key={v.key} d={barPath(x0 + gap / 2, y(total), bw, base)} className={cn("fill-viz-model", hover && v.key !== hover && "opacity-60")} />
              })
            )}
            <line x1={left} x2={width - right} y1={base} y2={base} className="stroke-muted-foreground/50" strokeWidth={1} />
            {rules(top - 4, base, false)}
            {shocks.map((s) => {
              const t = dayStart(s.date) + DAY / 2
              if (t < from || t > to) return null
              return <path key={s.date} d={`M${x(t)},${base + 3}l4,7h-8Z`} className="fill-viz-tool" />
            })}
            {xTicks.map((t) => (
              <text key={t.t} x={x(t.t)} y={base + 24} textAnchor="middle" className={cn("tabular-nums", t.major ? "fill-foreground" : "fill-muted-foreground")} fontSize={px - 1}>
                {t.text}
              </text>
            ))}
            {placed.map((p) => {
              const m = moments[p.i]
              const k = kindOf(m)
              const active = chosen === p.i
              if (p.lane >= 0 && p.anchor) {
                const ly = p.lane * laneH + px
                return (
                  <g
                    key={p.i}
                    className="cursor-pointer"
                    onClick={(e) => {
                      e.stopPropagation()
                      onMoment(p.i)
                    }}
                  >
                    <title>{`${m.title} · ${fmtWhen(m.at)}${m.note ? `\n${m.note}` : ""}`}</title>
                    <line x1={p.x} x2={p.x} y1={ly + 4} y2={top - 4} className={cn(k.stroke, "opacity-50")} strokeWidth={1} strokeDasharray="3 3" />
                    <circle cx={p.x} cy={ly - px * 0.33} r={3} className={k.fill} />
                    <text
                      x={p.anchor === "start" ? p.x + 7 : p.x - 7}
                      y={ly}
                      textAnchor={p.anchor}
                      fontSize={px}
                      fontWeight={active ? 600 : 500}
                      className={active ? "fill-foreground" : "fill-foreground/85"}
                    >
                      {m.title}
                    </text>
                  </g>
                )
              }
              const lane = p.lane < -1 || !wide ? -1 - p.lane : lanes - 1
              const cy = wide ? (lanes - 1) * laneH + 10 : lane * laneH + 10
              return (
                <g
                  key={p.i}
                  className="cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation()
                    onMoment(p.i)
                  }}
                >
                  <title>{m.title}</title>
                  <line x1={p.x} x2={p.x} y1={cy + 8} y2={top - 4} className={cn(k.stroke, "opacity-50")} strokeWidth={1} strokeDasharray="3 3" />
                  <circle cx={p.x} cy={cy} r={8} className={cn(active ? k.fill : "fill-background", k.stroke)} strokeWidth={1.25} />
                  <text x={p.x} y={cy} dy="0.34em" textAnchor="middle" fontSize={9.5} fontWeight={600} className={active ? "fill-background" : "fill-foreground"}>
                    {p.i + 1}
                  </text>
                  <rect x={p.x - 14} y={cy - 14} width={28} height={28} fill="transparent" />
                </g>
              )
            })}
          </svg>

        </>
      )}
    </div>
  )
}

// Cost per model call (log's), on the main chart's time axis: same width and margins, the moments' rules faint.
function PerCallChart({
  views,
  moments,
  split,
  chosen,
  hover,
  onHover,
  onPick,
}: {
  views: View[]
  moments: (Moment & { at: number })[]
  split?: Moment & { at: number }
  chosen?: number
  hover?: string
  onHover: (k?: string) => void
  onPick: (k: string) => void
}) {
  const [ref, width] = useWidth()
  const wide = width >= 640
  const px = width >= 1600 ? 13 : 12
  const left = wide ? 52 : 40
  const right = wide ? 16 : 8
  const plotW = Math.max(10, width - left - right)
  const from = views[0]?.start ?? 0
  const to = views.at(-1)?.end ?? 1
  const x = (t: number) => left + ((t - from) / (to - from)) * plotW
  const hovered = views.find((v) => v.key === hover)
  const pc = views.map((v) => perCall(v.b))
  const pcTicks = niceTicks(Math.max(...pc.map((v) => v ?? 0), 0.001), 2)
  const pcMax = pcTicks[pcTicks.length - 1]
  const pcH = wide ? 110 : 90
  const pcTop = 14
  const pcBase = pcTop + pcH
  const py = (v: number) => pcBase - (v / pcMax) * pcH
  const pcPath = views
    .map((v, i) => (pc[i] === undefined ? null : [x((v.start + v.end) / 2), py(pc[i]!)] as const))
    .reduce((s, p, i, arr) => (p ? `${s}${i && arr[i - 1] ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}` : s), "")
  const rules = (y0: number, y1: number) =>
    moments.map((m, i) =>
      m.at < from || m.at > to ? null : (
        <line key={i} x1={x(m.at)} x2={x(m.at)} y1={y0} y2={y1} className={cn(kindOf(m).stroke, chosen === i || m === split ? "opacity-50" : "opacity-25")} strokeWidth={1} strokeDasharray="3 3" />
      ),
    )
  const hit = (clientX: number, el: SVGSVGElement) => {
    const t = from + ((clientX - el.getBoundingClientRect().left - left) / plotW) * (to - from)
    return views.find((v) => t >= v.start && t < v.end)?.key
  }
  const events = {
    onPointerMove: (e: React.PointerEvent<SVGSVGElement>) => e.pointerType === "mouse" && onHover(hit(e.clientX, e.currentTarget)),
    onPointerLeave: () => onHover(undefined),
    onClick: (e: React.MouseEvent<SVGSVGElement>) => {
      const k = hit(e.clientX, e.currentTarget)
      if (k) onPick(k)
    },
  }
  return (
    <div ref={ref} className="flex w-full flex-col gap-1 select-none">
      {width > 0 && (
        <>
          <div className="flex items-baseline justify-between gap-3 pt-2" style={{ paddingLeft: left }}>
            <div className="text-meta tracking-wide text-muted-foreground uppercase">log, cost per model call</div>
            <div className="text-xs text-muted-foreground tabular-nums">
              {hovered ? `${usd(perCall(hovered.b))} · ${hovered.b.calls} calls` : wide ? "dashed: the average before and after the split" : ""}
            </div>
          </div>
          <svg width={width} height={pcBase + 6} className="block touch-pan-y" role="img" aria-label="Cost per model call over time" {...events}>
            {pcTicks.map((t) => (
              <g key={t}>
                <line x1={left} x2={width - right} y1={py(t)} y2={py(t)} className="stroke-border" strokeWidth={1} />
                <text x={left - 8} y={py(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground tabular-nums" fontSize={px - 1}>
                  {axisUsd(t)}
                </text>
              </g>
            ))}
            {hovered && <rect x={x(hovered.start)} width={Math.max(1, x(hovered.end) - x(hovered.start))} y={pcTop} height={pcH} className="fill-muted" />}
            {rules(pcTop, pcBase)}
            {split && split.at >= from && split.at <= to && split.split && (
              <>
                {[
                  [from, split.at, split.split.before.perCall],
                  [split.at, to, split.split.after.perCall],
                ].map(([a, b, v], i) =>
                  v === undefined ? null : (
                    <line key={i} x1={x(a!)} x2={x(b!)} y1={py(v)} y2={py(v)} className="stroke-muted-foreground" strokeWidth={1} strokeDasharray="6 4" />
                  ),
                )}
              </>
            )}
            <path d={pcPath} fill="none" className="stroke-foreground" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {views.map((v, i) =>
              pc[i] === undefined || (views.length > 400 && v.key !== hover) ? null : (
                <circle key={v.key} cx={x((v.start + v.end) / 2)} cy={py(pc[i]!)} r={v.key === hover ? 4 : views.length > 60 ? 2 : 2.5} className="fill-foreground stroke-background" strokeWidth={1.5} />
              ),
            )}
          </svg>
        </>
      )}
    </div>
  )
}

function Area({ views, series, x, y, base }: { views: View[]; series: number[]; x: (t: number) => number; y: (v: number) => number; base: number }) {
  if (!views.length) return null
  let d = `M${x(views[0].start)},${y(0)}`
  views.forEach((v, i) => (d += `L${x(v.end)},${y(series[i])}`))
  return (
    <>
      <path d={`${d}L${x(views.at(-1)!.end)},${base}Z`} className="fill-viz-model opacity-15" />
      <path d={d} fill="none" className="stroke-viz-model" strokeWidth={2} strokeLinejoin="round" />
    </>
  )
}

// Date labels at least ~70px apart: days (and hours between when there is room) for an hourly chart, days for a daily
// one (every n-th), each week's Monday for a weekly one. The first of a month (or a midnight) reads in ink.
const timeTicks = (from: number, to: number, plotW: number, scale: Scale) => {
  const pxPer = plotW / (to - from)
  const out: { t: number; text: string; major: boolean }[] = []
  const minGap = 72
  if (scale === "week") {
    for (let t = from; t < to; ) {
      const d = new Date(t)
      const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getTime()
      out.push({ t: (t + next) / 2, text: fmtDay(t), major: d.getDate() <= 7 })
      t = next
    }
    return thin(out, pxPer, minGap)
  }
  if (scale === "hour") {
    const step = [1, 2, 3, 6, 12, 24].find((h) => h * HOUR * pxPer >= minGap) ?? 24
    const s = new Date(from)
    // Local wall-clock hours (a DST change makes some days 23 or 25 hours long).
    for (let h = 0, t = 0; t < to; h += step) {
      t = new Date(s.getFullYear(), s.getMonth(), s.getDate(), h).getTime()
      if (t < from || t >= to || new Date(t).getHours() % step) continue
      const midnight = new Date(t).getHours() === 0
      out.push({ t, text: midnight ? fmtDay(t) : fmtHour(t), major: midnight })
    }
    if (step >= 24) return thin(out, pxPer, minGap)
    return out
  }
  for (let t = from; t < to; t = new Date(new Date(t).getFullYear(), new Date(t).getMonth(), new Date(t).getDate() + 1).getTime())
    out.push({ t: t + DAY / 2, text: fmtDay(t), major: new Date(t).getDate() === 1 })
  return thin(out, pxPer, minGap)
}
const thin = <T extends { t: number }>(xs: T[], pxPer: number, gap: number) => {
  const out: T[] = []
  let last = -Infinity
  for (const t of xs) if ((t.t - last) * pxPer >= gap) out.push(t), (last = t.t)
  return out
}

// ---- Below the chart ----

const PARTS: { key: keyof Bucket["cost"]; name: string }[] = [
  { key: "cacheWrite", name: "Cache write" },
  { key: "cacheRead", name: "Cache read" },
  { key: "output", name: "Output" },
  { key: "input", name: "Input" },
  { key: "other", name: "Compaction" },
]

// The bucket under the pointer (or picked, else the latest that cost anything): its overall cost. Its shock line (a
// shock is judged on log's own calls) is in Parts.
function Focus({ view, scale, onZoom, zoomTo }: { view: View; scale: Scale; onZoom?: () => void; zoomTo: string }) {
  const total = overall(view.b)
  // Days and weeks read their views; an hour (and the old snapshot-placed days before telemetry) keeps the bar's figure.
  const span = useSpan(view.start, view.end)
  return (
    <section className="flex flex-col gap-3 self-start rounded-xl border p-4" data-focus>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <div className="text-meta tracking-wide text-muted-foreground uppercase">{label(view, scale)}</div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums">{scale !== "hour" ? linked(span, total) : cents(total)}</div>
        </div>
        {onZoom && total > 0 && (
          <Button variant="outline" size="sm" onClick={onZoom}>
            <ZoomIn /> {zoomTo}
          </Button>
        )}
      </div>
    </section>
  )
}

// The same bucket inside "What it was spent on": log and Claude Code apart, then log's parts, models and tokens.
function Parts({ view, scale, shock }: { view: View; scale: Scale; shock?: Shock }) {
  const b = view.b
  const parts = PARTS.filter((p) => b.cost[p.key] > 0)
  const max = Math.max(...parts.map((p) => b.cost[p.key]), 0.0001)
  const per = perCall(b)
  const tokenParts = [
    b.tokens.cacheRead > 0 && `${tokens(b.tokens.cacheRead)} cache read`,
    b.tokens.cacheWrite > 0 && `${tokens(b.tokens.cacheWrite)} written`,
    `${tokens(b.tokens.input)} in`,
    `${tokens(b.tokens.output)} out`,
  ].filter(Boolean)
  const models = Object.entries(b.models).sort((a, c) => c[1] - a[1])
  return (
    <section className="flex flex-col gap-3" data-parts>
      <div className="text-meta tracking-wide text-muted-foreground uppercase">{label(view, scale)}</div>
      <div className="text-xs text-muted-foreground tabular-nums">
        log's threads <span className="font-medium text-foreground">{b.total > 0 ? usd(b.total) : "none metered"}</span> over {b.calls} calls
        {(per !== undefined && per > 0) || context(b) !== undefined ? (
          <>
            {" ("}
            {[per !== undefined && per > 0 && `${usd(per)} a call`, context(b) !== undefined && `${tokens(context(b)!)} tokens of context each`].filter(Boolean).join(", ")}
            {")"}
          </>
        ) : null} · Claude Code <span className="font-medium text-foreground">{usd(b.claudeCode?.total ?? 0)}</span> over{" "}
        {b.claudeCode?.calls ?? 0} calls
      </div>
      {shock && (
        <div className="flex items-center gap-2 text-xs">
          <svg width="8" height="8" viewBox="0 0 8 8" className="shrink-0 fill-viz-tool">
            <path d="M4 0 8 8H0Z" />
          </svg>
          <span>
            Shock day (log's own calls): {usd(shock.total)}, {shock.ratio}× the 14-day median ({usd(shock.median)}).
          </span>
        </div>
      )}
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-xs tabular-nums">
        {parts.map((p) => (
          <div key={p.key} className="contents">
            <span className="text-muted-foreground">log, {p.name.toLowerCase()}</span>
            <span className="h-1.5 rounded-full bg-muted">
              <span className="block h-full rounded-full bg-viz-model" style={{ width: `${(b.cost[p.key] / max) * 100}%` }} />
            </span>
            <span className="text-right font-medium">{usd(b.cost[p.key])}</span>
          </div>
        ))}
      </div>
      {models.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
          {models.map(([m, v]) => (
            <span key={m}>
              {shortModel(m)} <span className="font-medium text-foreground">{usd(v)}</span>
            </span>
          ))}
        </div>
      )}
      <div className="text-meta text-muted-foreground">
        log's tokens: {tokenParts.join(" · ")}
      </div>
    </section>
  )
}

function Moments({
  moments,
  chosen,
  split,
  onChoose,
  onSplit,
}: {
  moments: (Moment & { at: number })[]
  chosen?: Moment
  split?: Moment
  onChoose: (i: number) => void
  onSplit: (m: Moment & { at: number }) => void
}) {
  if (!moments.length) return <section className="text-sm text-muted-foreground">No moments yet: the Usage thread keeps them (usage/moments.mjs).</section>
  return (
    <section className="flex flex-col gap-1">
      <div className="px-1 text-meta tracking-wide text-muted-foreground uppercase">Moments</div>
      <ol className="flex flex-col">
        {moments.map((m, i) => {
          const k = kindOf(m)
          const open = chosen === m
          return (
            <li key={i}>
              <Item asChild className={cn("cursor-pointer flex-col flex-nowrap items-stretch gap-1 rounded-lg border-0 px-2 py-1.5 transition-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring", open && "bg-muted")}>
              <div
                role="button"
                tabIndex={0}
                onClick={() => onChoose(i)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onChoose(i))}
                className="text-left"
              >
                <div className="flex items-baseline gap-2.5">
                  <span className="w-4 shrink-0 text-right text-meta text-muted-foreground tabular-nums">{i + 1}</span>
                  <span className={cn("size-2 shrink-0 translate-y-[-1px] rounded-full", k.bg)} />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{m.title}</span>
                  {split === m && <span className="shrink-0 text-meta text-muted-foreground uppercase">split</span>}
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{m.date.length === 10 ? fmtDay(m.at) : fmtWhen(m.at)}</span>
                </div>
                {open && (
                  <div className="flex flex-col gap-2 pl-[2.375rem] text-xs text-muted-foreground">
                    {m.note && <p className="text-note text-foreground/85">{m.note}</p>}
                    {m.split && (
                      <p className="tabular-nums">
                        Per call {usd(m.split.before.perCall)} → {usd(m.split.after.perCall)} ({change(m.split.before.perCall, m.split.after.perCall)}) · per day{" "}
                        {usd(m.split.before.perDay)} → {usd(m.split.after.perDay)}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {m.split && split !== m && (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={(e) => {
                            e.stopPropagation()
                            onSplit(m)
                          }}
                        >
                          <Scissors /> Compare before / after
                        </Button>
                      )}
                      {m.link && (
                        <Button variant="outline" size="xs" asChild onClick={(e) => e.stopPropagation()}>
                          <a href={m.link} target="_blank" rel="noreferrer">
                            <ExternalLink /> Open
                          </a>
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
              </Item>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
