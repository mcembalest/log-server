// One thread's path through meaning, a universe to explore the inside of. Every turn is embedded on this Mac (GET /api/explorer/semantic, explorer/semantic-work.ts)
// and drawn on its region's own chart: the region's turns on their two main directions of meaning. The test with the
// Math room found two timescales in how a thread moves (README in ~/Workers/explorer/semantic): it stays near one
// topic for a few hours (2.6 h) and drifts to the next over days (5.4 d). So two charts on the same axes: the hours
// around the slider's moment, joined in order and dark, over all the region's turns; and the days: each session's
// centre (turns with no gap of 2 h) a faint dot, and through them the thread's slow path, a Gaussian-weighted mean of
// its turns (σ one day, well under the 5.4 d drift) every 12 hours, dated. Averages sit near the middle, so that chart is
// magnified (its factor printed), the regions' centres alike, named at the rim in their direction when beyond it.
// Speakers' own means are taken out on the server (semantic-work.mjs), so the axes are topics, not who is talking. Regions split inside
// their parent; tapping a region's name zooms into it and re-reads its axes, the trail leads back out. Tapping near a
// turn shows it. Near on a chart is near in meaning only roughly: a chart is a projection.
import { useEffect, useMemo, useState } from "react"
import { Progress } from "@/components/ui/progress"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { explorerData, type XNode } from "@/lib/explorer"
import { useView } from "@/lib/view"

type Turn = { id: number; at: number; who: "max" | "note" | "thread"; head: string }
type Region = { id: string; parent: string | null; depth: number; label: string; mem: number[]; xy: number[] }
type SData = { thread: number; turns?: Turn[]; regions?: Region[]; embedding?: { done: number; total: number }; stale?: boolean }
// The last chart of each thread, so a panel reopened (or a thread revisited) draws at once and refreshes behind it.
const seen = new Map<string, SData>()

const HOURS = 2.6 * 3600e3 // the fast timescale: the hours around a moment
const GAP = 2 * 3600e3 // a session ends at a gap this long
const SIGMA = 24 * 3600e3 // the slow path's smoothing
const HALF = 12 * 3600e3 // and its step
// A label kept inside the frame: its centre moved in by half its (estimated) width.
const inside = (x: number, text: string, size: number) => { const h = (text.length * size * 0.56) / 2 + 3; return Math.min(S - h, Math.max(h, x) ) }
const S = 420 // a chart's side
const M = 16 // its margin
const day = (t: number) => new Date(t).toLocaleDateString("en-CA")
const dateLabel = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" })
const timeLabel = (t: number) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })

// Convex hull (monotone chain) of a region's points in its parent's chart.
function hull(pts: [number, number][]) {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (p.length < 3) return p
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lo: [number, number][] = []
  const hi: [number, number][] = []
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q) }
  for (const q of [...p].reverse()) { while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q) }
  return [...lo.slice(0, -1), ...hi.slice(0, -1)]
}

// fixed: one thread only (a thread's own panel, components/Panels), with no thread picker.
export function Meaning({ fixed }: { fixed?: string } = {}) {
  const [picked0, setThread] = useView<string>("explorer.meaning.thread", "1")
  const thread = fixed ?? picked0
  const [threads, setThreads] = useState<XNode[]>([])
  const [data, setData] = useState<SData>()
  const [at, setAt] = useState<string>("r")
  const [cursor, setCursor] = useState<number>()
  const [picked, setPicked] = useState<number>()

  // a thread's own panel needs no picker, and the explorer's data (some 400 ms of the server's time) would hold up the
  // chart's own request behind it
  useEffect(() => {
    if (fixed) return
    explorerData().then((d) => setThreads(d.nodes.filter((n) => n.kind === "mind" && /^\d+$/.test(n.id))), () => {})
  }, [fixed])
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    setData(seen.get(thread))
    setAt("r")
    setCursor(undefined)
    setPicked(undefined)
    const load = () =>
      fetch(`/api/explorer/semantic?thread=${thread}`)
        .then((r) => r.json() as Promise<SData>)
        .then((d) => {
          if (!live) return
          if (d.regions) seen.set(thread, d)
          setData((old) => (d.regions || !old?.regions ? d : { ...old, embedding: d.embedding }))
          if (d.embedding || d.stale) timer = setTimeout(load, 3000)
        }, () => live && (timer = setTimeout(load, 10e3)))
    load()
    return () => { live = false; clearTimeout(timer) }
  }, [thread])

  const regions = useMemo(() => new Map((data?.regions ?? []).map((r) => [r.id, r])), [data])
  const region = regions.get(at) ?? regions.get("r")
  const turns = data?.turns ?? []

  const view = useMemo(() => {
    if (!region) return
    const P = (k: number): [number, number] => [M + ((region.xy[2 * k] + 1) / 2) * (S - 2 * M), M + ((1 - region.xy[2 * k + 1]) / 2) * (S - 2 * M)]
    const pos = new Map(region.mem.map((n, k) => [n, P(k)]))
    const kids = (data?.regions ?? []).filter((r) => r.parent === region.id).map((r) => {
      const pts = r.mem.map((n) => pos.get(n)!).filter(Boolean)
      const h = hull(pts)
      const c: [number, number] = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]
      return { r, h, c }
    })
    // Sessions (no gap of 2 h) with a few turns, and the slow path: a Gaussian mean (σ a day) every 12 h; magnified
    // about the region's centre so the path fills the chart.
    const mid = (ns: number[]): [number, number] => [ns.reduce((s, n) => s + pos.get(n)![0], 0) / ns.length, ns.reduce((s, n) => s + pos.get(n)![1], 0) / ns.length]
    const o = mid(region.mem)
    const sessions: number[][] = []
    for (const n of region.mem) { const cur = sessions.at(-1); if (cur && turns[n].at - turns[cur.at(-1)!].at < GAP) cur.push(n); else sessions.push([n]) }
    const spots = sessions.filter((ns) => ns.length >= 3).map((ns) => ({ at: turns[ns[0]].at, q: mid(ns) }))
    const t0 = turns[region.mem[0]].at
    const t1 = turns[region.mem[region.mem.length - 1]].at
    const raw: { k: string; at: number; q: [number, number] }[] = []
    for (let at = t0; at <= t1 + HALF / 2; at += HALF) {
      let w = 0, x = 0, y = 0
      for (const n of region.mem) { const g = Math.exp(-(((turns[n].at - at) / SIGMA) ** 2) / 2); if (g < 1e-4) continue; const p = pos.get(n)!; w += g; x += g * p[0]; y += g * p[1] }
      if (w > 1.5) raw.push({ k: String(at), at, q: [x / w, y / w] })
    }
    const reach = Math.max(1e-6, ...raw.map((d) => Math.hypot(d.q[0] - o[0], d.q[1] - o[1])))
    const R = S / 2 - M - 30
    const mag = Math.max(1, R / reach)
    const zoom = (q: [number, number]): [number, number] => [S / 2 + (q[0] - o[0]) * mag, S / 2 + (q[1] - o[1]) * mag]
    const days = raw.map((d) => ({ ...d, p: zoom(d.q) }))
    const dots = spots.map((d) => ({ at: d.at, p: zoom(d.q) }))
    // A region's centre beyond the days' reach is named at the rim, in its direction.
    const centres = kids.map((k) => {
      const p = zoom(k.c)
      const d = Math.hypot(p[0] - S / 2, p[1] - S / 2)
      const f = d > R + 14 ? (R + 14) / d : 1
      return { r: k.r, p: [S / 2 + (p[0] - S / 2) * f, S / 2 + (p[1] - S / 2) * f] as [number, number], rim: f < 1 }
    })
    // Region names never overprint: each is moved down (then up) by a line until its box is clear of those placed.
    const unclash = (ps: [number, number][], texts: string[], size: number) => {
      const boxes: { x: number; y: number; w: number }[] = []
      return ps.map((p, i) => {
        const w = texts[i].length * size * 0.56 + 6
        const x = inside(p[0], texts[i], size)
        const clear = (y: number) => boxes.every((b) => Math.abs(b.x - x) > (b.w + w) / 2 || Math.abs(b.y - y) > size + 2)
        let y = p[1]
        for (let k = 1; !clear(y) && k < 12; k++) y = p[1] + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (size + 3)
        y = Math.min(S - 4, Math.max(size, y))
        boxes.push({ x, y, w })
        return [x, y] as [number, number]
      })
    }
    const kidAt = unclash(kids.map((k) => k.c), kids.map((k) => k.r.label || "…"), 12)
    const centreAt = unclash(centres.map((c) => c.p), centres.map((c) => c.r.label || "…"), 12)
    // and a date never overprints a region's name (a date's label sits right of and above its point, ~44 by 12)
    const clearOfNames = (p: [number, number]) =>
      centreAt.every((q, i) => { const w = (centres[i].r.label || "…").length * 12 * 0.56 + 6; return Math.abs(q[0] - (p[0] + 28)) > (w + 44) / 2 || Math.abs(q[1] - (p[1] - 9)) > 14 })
    // Date labels: the first, the last and any day clear of the ones already named.
    const named: [number, number][] = []
    const show = new Set<string>()
    const dated = new Set<string>()
    for (const d of [days.at(-1), days[0], ...days].filter((d): d is (typeof days)[number] => !!d))
      if (!show.has(d.k) && !dated.has(day(d.at)) && named.every((q) => Math.abs(q[0] - d.p[0]) > 46 || Math.abs(q[1] - d.p[1]) > 16) && clearOfNames(d.p)) { dated.add(day(d.at)); show.add(d.k); named.push(d.p) }
    return { pos, kids, kidAt, days, dots, centres, centreAt, mag, show, first: turns[region.mem[0]]?.at ?? 0, last: turns[region.mem[region.mem.length - 1]]?.at ?? 0 }
  }, [region, data, turns])

  const name = threads.find((n) => n.id === thread)?.name ?? (thread === "1" ? "Main chat" : fixed ? "this thread" : `thread ${thread}`)
  const trail: Region[] = []
  for (let r = region; r; r = r.parent ? regions.get(r.parent) : undefined) trail.unshift(r)

  const head = (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta">
      {!fixed && <Select value={thread} onValueChange={setThread}>
        <SelectTrigger size="sm" className="h-7 w-auto gap-1 px-2 text-meta" aria-label="Thread">
          <SelectValue placeholder={name} />
        </SelectTrigger>
        <SelectContent>
          {(threads.length ? threads : [{ id: "1", name: "Main chat" } as XNode]).map((n) => (
            <SelectItem key={n.id} value={n.id}>{n.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>}
      {trail.slice(1).map((r) => (
        <span key={r.id} className="flex items-center gap-2">
          <span className="text-muted-foreground">›</span>
          <button className={r.id === region?.id ? "text-foreground" : "text-muted-foreground underline-offset-2 hover:underline"} onClick={() => { setAt(r.id); setPicked(undefined); setCursor(undefined) }}>{r.label}</button>
        </span>
      ))}
      {trail.length > 1 && (
        <button className="text-muted-foreground underline-offset-2 hover:underline" onClick={() => { setAt(trail[trail.length - 2].id); setPicked(undefined); setCursor(undefined) }} aria-label="Zoom out">
          ↑ out
        </button>
      )}
    </div>
  )

  if (!data || !region || !view) {
    const e = data?.embedding
    return (
      <div className="flex flex-col gap-3" data-meaning>
        {head}
        {e ? (
          <div className="flex flex-col gap-1.5">
            <Progress value={e.total ? (100 * e.done) / e.total : 0} />
            <p className="text-meta text-muted-foreground">Reading {name} on this Mac: {e.done} of {e.total} turns</p>
          </div>
        ) : (
          // the chart's own square, quietly breathing, so nothing jumps when it arrives
          <div className="mx-auto aspect-square w-full max-w-[420px] animate-pulse rounded-sm bg-muted/40" />
        )}
      </div>
    )
  }

  const t = cursor ?? view.last
  const near = region.mem.filter((n) => Math.abs(turns[n].at - t) <= HOURS / 2)
  const pick = picked !== undefined ? turns[picked] : undefined
  const onTap = (ev: React.MouseEvent<SVGSVGElement>) => {
    const svg = ev.currentTarget
    const box = svg.getBoundingClientRect()
    const x = ((ev.clientX - box.left) / box.width) * S
    const y = ((ev.clientY - box.top) / box.height) * S
    let best: number | undefined
    let bd = (18 * S) / box.width
    for (const [n, p] of view.pos) { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = n } }
    setPicked(best)
  }

  return (
    <div className="flex flex-col gap-3" data-meaning data-region={region.id}>
      {head}
      <svg viewBox={`0 0 ${S} ${S}`} width="100%" style={{ maxWidth: S }} className="mx-auto touch-manipulation animate-in fade-in duration-500" role="img" aria-label={`${name}: its turns by meaning, its days and the hours around ${dateLabel(t)}`} onClick={onTap}>
        {view.kids.map(({ r, h }) => (
          <polygon key={`h${r.id}`} points={h.map((p) => p.join(",")).join(" ")} fill="none" strokeWidth={0.7} strokeLinejoin="round" className="stroke-muted-foreground/35" />
        ))}
        {region.mem.map((n) => {
          const [x, y] = view.pos.get(n)!
          return <circle key={n} cx={x} cy={y} r={turns[n].who === "max" ? 1.9 : 1.3} className={turns[n].who === "max" ? "fill-brand/45" : "fill-muted-foreground/30"} />
        })}
        <polyline points={near.map((n) => view.pos.get(n)!.join(",")).join(" ")} fill="none" strokeWidth={1.4} strokeLinejoin="round" className="stroke-foreground" />
        {near.map((n) => {
          const [x, y] = view.pos.get(n)!
          return <circle key={`n${n}`} cx={x} cy={y} r={2.6} className={turns[n].who === "max" ? "fill-brand" : "fill-foreground"} />
        })}
        {pick && view.pos.get(picked!) && <circle cx={view.pos.get(picked!)![0]} cy={view.pos.get(picked!)![1]} r={6} fill="none" strokeWidth={1.4} className="stroke-brand" />}
        {view.kids.map(({ r }, i) => (
          <text
            key={`l${r.id}`}
            x={view.kidAt[i][0]}
            y={view.kidAt[i][1]}
            fontSize={12}
            textAnchor="middle"
            className="cursor-pointer fill-foreground font-medium"
            style={{ paintOrder: "stroke", stroke: "var(--background)", strokeWidth: 4 }}
            onClick={(ev) => { ev.stopPropagation(); setAt(r.id); setPicked(undefined); setCursor(undefined) }}
            data-zoom={r.id}
          >
            {r.label || "…"}
          </text>
        ))}
      </svg>
      <div className="flex items-center gap-3">
        <Slider aria-label="When" min={view.first} max={view.last} step={600e3} value={[t]} onValueChange={([v]) => setCursor(v >= view.last ? undefined : v)} className="flex-1" />
        <span className="w-36 shrink-0 text-right text-meta text-muted-foreground tabular-nums">
          {dateLabel(t - HOURS / 2)}, {timeLabel(t - HOURS / 2)}–{timeLabel(t + HOURS / 2)}
        </span>
      </div>
      <p className="-mt-1 text-meta text-muted-foreground">
        Above: the {near.length === 1 ? "one turn" : `${near.length} turns`} in these hours, in order, over all {region.mem.length.toLocaleString()} here. Below: each session's centre (dots) and the thread's slow path through them, older fainter{view.mag >= 1.5 ? `, magnified ×${view.mag.toFixed(0)}` : ""}; a region named in italics lies beyond, that way.
      </p>
      <svg viewBox={`0 0 ${S} ${S}`} width="100%" style={{ maxWidth: S }} className="mx-auto" role="img" aria-label={`${name}: its path across days`}>
        {view.centres.map(({ r, rim }, i) => (
          <text key={`c${r.id}`} x={view.centreAt[i][0]} y={view.centreAt[i][1]} fontSize={12} textAnchor="middle" fontStyle={rim ? "italic" : undefined} className="cursor-pointer fill-muted-foreground" onClick={() => { setAt(r.id); setPicked(undefined); setCursor(undefined) }}>
            {r.label || "…"}
          </text>
        ))}
        {view.dots.map((d) => (
          <circle key={`s${d.at}`} cx={d.p[0]} cy={d.p[1]} r={1.3} className="fill-muted-foreground/35" />
        ))}
        {view.days.slice(1).map((d, i) => (
          <line key={`p${d.k}`} x1={view.days[i].p[0]} y1={view.days[i].p[1]} x2={d.p[0]} y2={d.p[1]} strokeWidth={1.4} strokeLinecap="round" className="stroke-foreground" strokeOpacity={0.15 + 0.75 * ((i + 1) / view.days.length) ** 1.5} />
        ))}
        {(() => {
          // The moment on the slow path: its nearest sample.
          const d = view.days.reduce((a, b) => (Math.abs(b.at - t) < Math.abs(a.at - t) ? b : a), view.days[0])
          return d && <circle cx={d.p[0]} cy={d.p[1]} r={4} className="fill-brand" />
        })()}
        {view.days.filter((d) => view.show.has(d.k)).map((d) => {
          const label = dateLabel(d.at)
          return (
            <text key={`d${d.k}`} x={inside(d.p[0] + 6 + (label.length * 11 * 0.56) / 2, label, 11)} y={d.p[1] - 5} fontSize={11} textAnchor="middle" className="fill-muted-foreground" style={{ paintOrder: "stroke", stroke: "var(--background)", strokeWidth: 3 }}>
              {label}
            </text>
          )
        })}
      </svg>
      {pick && (
        <p className="text-meta">
          <span className="text-muted-foreground">{pick.who === "max" ? "User" : pick.who === "note" ? "a note" : name} · {dateLabel(pick.at)} {timeLabel(pick.at)} · </span>
          {pick.head}
        </p>
      )}
    </div>
  )
}
