// The Log explorer
// (picture approved at the 12-01 gate,
// /media/explorer/explorer-sketch.png). One week of Log from GET /api/explorer (lib/explorer), drawn as one line:
// the log server, through which every message, tell, event and write passes. Minds (the user and the threads) hang on its
// left, top to bottom by purpose; things (the clock, listeners, cels, the stores) on its right. ELK lays it out
// (layered, three partitions, the server a node whose ports are the stubs, in order); nothing is placed by hand.
// A stub's weight is its share of the week's moves; a thread nothing reached this week is grey. Each real move is a dot
// that leaves its sender's stub, slides along the line and lands on its receiver's: ▶ replays the week in 30 s, the
// slider scrubs it, and at its end the view is live. Tapping a name opens its sheet (#explore/<id>, ./NodeSheet).
import { Pause, Play } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import { buckets, explorerData, type XData, type XNode } from "@/lib/explorer"
import { openModal } from "@/lib/modals"

const FONT = 12
const ROW = 22
const SPARK = 44
const BINS = 28
const REPLAY = 30e3 // the week, replayed
const FLIGHT = 900 // one dot's flight, in replay time

type Pt = [number, number]
type Laid = {
  w: number
  h: number
  bus: { x: number; y0: number; y1: number }
  nodes: Map<string, { x: number; y: number; w: number; port: Pt; stub: Pt[] }>
}

let measureCtx: CanvasRenderingContext2D | null = null
const textWidth = (s: string, mono?: boolean) => {
  measureCtx ??= document.createElement("canvas").getContext("2d")
  if (!measureCtx) return s.length * 7
  measureCtx.font = `${mono ? FONT - 1 : FONT}px ${mono ? "ui-monospace, Menlo, monospace" : "system-ui, -apple-system, sans-serif"}`
  return Math.ceil(measureCtx.measureText(s).width) + 4
}

// Minds, then things, each in its order (up = purpose), the rest busiest first.
export function ordered(data: XData) {
  const volume = new Map<string, number>()
  for (const m of data.moves) for (const x of [m.from, m.to]) volume.set(x, (volume.get(x) ?? 0) + 1)
  const rank = (a: XNode, b: XNode) => (a.order ?? 1e9) - (b.order ?? 1e9) || (volume.get(b.id) ?? 0) - (volume.get(a.id) ?? 0)
  const minds = data.nodes.filter((n) => n.kind === "mind").sort(rank)
  const things = data.nodes.filter((n) => n.kind === "thing" && volume.get(n.id)).sort(rank)
  return { minds, things, volume }
}

async function layout(minds: XNode[], things: XNode[]): Promise<Laid> {
  const { default: ELK } = await import("elkjs/lib/elk.bundled.js")
  const child = (n: XNode, part: number) => ({ id: n.id, width: textWidth(n.name, n.mono), height: ROW - 4, layoutOptions: { "elk.partitioning.partition": String(part) } })
  const graph = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.partitioning.activate": "true",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.crossingMinimization.forceNodeModelOrder": "true",
      "elk.spacing.nodeNode": "4",
      "elk.layered.spacing.nodeNodeBetweenLayers": "28",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.nodePlacement.favorStraightEdges": "true",
      "elk.padding": "[top=4,left=0,bottom=4,right=0]",
    },
    children: [
      ...minds.map((n) => child(n, 0)),
      {
        id: "bus",
        width: 2,
        height: (minds.length + 1) * ROW,
        layoutOptions: { "elk.partitioning.partition": "1", "elk.portConstraints": "FIXED_ORDER", "elk.spacing.portPort": "4" },
        ports: [
          ...minds.map((n, i) => ({ id: `bus:${n.id}`, layoutOptions: { "elk.port.side": "WEST", "elk.port.index": String(minds.length - i) } })),
          ...things.map((n, i) => ({ id: `bus:${n.id}`, layoutOptions: { "elk.port.side": "EAST", "elk.port.index": String(i) } })),
        ],
      },
      ...things.map((n) => child(n, 2)),
    ],
    edges: [
      ...minds.map((n) => ({ id: `e:${n.id}`, sources: [n.id], targets: [`bus:${n.id}`] })),
      ...things.map((n) => ({ id: `e:${n.id}`, sources: [`bus:${n.id}`], targets: [n.id] })),
    ],
  }
  // ELK's input and output types differ (ElkNode, ElkExtendedEdge); the layout fills in positions and sections.
  type Out = { width?: number; height?: number; children?: { id: string; x?: number; y?: number; width?: number; height?: number }[]; edges?: { id: string; sections?: { startPoint: { x: number; y: number }; endPoint: { x: number; y: number }; bendPoints?: { x: number; y: number }[] }[] }[] }
  const out = (await new ELK().layout(graph)) as unknown as Out
  const bus = out.children!.find((c) => c.id === "bus")!
  const nodes: Laid["nodes"] = new Map()
  for (const e of out.edges ?? []) {
    const id = e.id.slice(2)
    const s = e.sections![0]
    const pts: Pt[] = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => [p.x, p.y])
    const c = out.children!.find((x) => x.id === id)!
    // From the name to the line, either side.
    const stub = c.x! < bus.x! ? pts : pts.reverse()
    nodes.set(id, { x: c.x!, y: c.y!, w: c.width!, port: [bus.x! + 1, stub.at(-1)![1]], stub })
  }
  return { w: out.width!, h: out.height!, bus: { x: bus.x! + 1, y0: bus.y!, y1: bus.y! + bus.height! }, nodes }
}

// A point a share f along a polyline.
function along(pts: Pt[], f: number): Pt {
  const seg = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]))
  let d = f * seg.reduce((a, b) => a + b, 0)
  for (let i = 0; i < seg.length; i++) {
    if (d <= seg[i] || i === seg.length - 1) {
      const t = seg[i] ? Math.min(1, d / seg[i]) : 0
      return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t]
    }
    d -= seg[i]
  }
  return pts.at(-1)!
}

const when = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })

export function ExplorerPicture() {
  const [data, setData] = useState<XData>()
  const [laid, setLaid] = useState<Laid>()
  const [failed, setFailed] = useState(false)
  const [t, setT] = useState<number>() // the moment shown; undefined: now, live
  const [playing, setPlaying] = useState(false)
  const [live, setLive] = useState<{ m: XData["moves"][number]; start: number }[]>([])
  const [, tick] = useState(0)

  // The week, refreshed every 20 s; a move new since the last look flies at once.
  useEffect(() => {
    let last = 0
    let alive = true
    const load = (fresh: boolean) =>
      explorerData(fresh).then(
        (d) => {
          if (!alive) return
          if (last) {
            const fresh = d.moves.filter((m) => m.at > last)
            if (fresh.length) setLive((q) => [...q, ...fresh.map((m, i) => ({ m, start: performance.now() + i * 160 }))])
          }
          last = d.moves.at(-1)?.at ?? d.now
          setData(d)
        },
        () => alive && setFailed(true),
      )
    load(false)
    const iv = setInterval(() => load(true), 20e3)
    return () => {
      alive = false
      clearInterval(iv)
    }
  }, [])

  const order = useMemo(() => data && ordered(data), [data])
  const shape = order && [...order.minds, ...order.things].map((n) => n.id).join(",")
  useEffect(() => {
    if (order) layout(order.minds, order.things).then(setLaid, () => setFailed(true))
    // Laid out again only when the set of names changes, not on every new move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape])

  // Replay: the week in REPLAY ms.
  const span = data ? data.now - data.since : 1
  useEffect(() => {
    if (!playing || !data) return
    let raf = 0
    let prev = performance.now()
    const step = (now: number) => {
      const dt = now - prev
      prev = now
      setT((cur) => {
        const next = (cur ?? data.since) + (dt * span) / REPLAY
        if (next >= data.now) {
          setPlaying(false)
          return undefined
        }
        return next
      })
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [playing, data, span])

  // Live dots fly for FLIGHT real ms each.
  useEffect(() => {
    if (!live.length) return
    let raf = 0
    const step = () => {
      const now = performance.now()
      setLive((q) => q.filter((d) => now - d.start < FLIGHT * 2))
      tick((x) => x + 1)
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [live.length])

  if (failed) return <p className="text-meta text-muted-foreground">The explorer couldn't load Log's movements.</p>
  if (!data || !laid || !order) return <div className="h-96" />

  const top = Math.max(1, ...order.volume.values())
  const dark = (n: XNode) => n.kind === "mind" && n.id !== "max" && !data.woke[n.id]
  const minds = new Set(order.minds.map((n) => n.id))
  const all = [...order.minds, ...order.things]
  const spark = (n: XNode) => buckets(data, n.id, BINS)
  const peak = Math.max(1, ...all.flatMap(spark))
  const LX = Math.min(...order.minds.map((n) => laid.nodes.get(n.id)?.x ?? 0)) - SPARK - 8
  const RX = Math.max(...order.things.map((n) => (laid.nodes.get(n.id)?.x ?? 0) + (laid.nodes.get(n.id)?.w ?? 0))) + 8
  const x0 = Math.min(LX, 0) - 2
  const x1 = Math.max(RX + SPARK, laid.w) + 2
  const at = t ?? data.now
  const cursor = (at - data.since) / span

  // A move's flight: its sender's stub, the line, its receiver's stub.
  const route = (from: string, to: string): Pt[] | undefined => {
    const a = laid.nodes.get(from)
    const b = laid.nodes.get(to)
    if (!a || !b) return
    return [...a.stub, [laid.bus.x, a.port[1]], [laid.bus.x, b.port[1]], ...[...b.stub].reverse()]
  }
  const flight = (FLIGHT * span) / REPLAY
  const dots: Pt[] = []
  if (t !== undefined) for (const m of data.moves) if (m.at <= t && m.at > t - flight) { const r = route(m.from, m.to); if (r) dots.push(along(r, (t - m.at) / flight)) }
  const now = performance.now()
  if (t === undefined) for (const d of live) { const f = (now - d.start) / FLIGHT; const r = route(d.m.from, d.m.to); if (r && f >= 0 && f <= 1) dots.push(along(r, f)) }

  return (
    <div className="flex flex-col gap-3" data-explorer data-dots={dots.length}>
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="icon"
          className="size-9 shrink-0 rounded-full"
          aria-label={playing ? "Pause" : "Replay the week"}
          onClick={() => {
            if (!playing && t === undefined) setT(data.since)
            setPlaying(!playing)
          }}
        >
          {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
        </Button>
        <Slider
          aria-label="When"
          min={data.since}
          max={data.now}
          step={span / 2000}
          value={[at]}
          onValueChange={([v]) => {
            setPlaying(false)
            setT(v >= data.now - span / 400 ? undefined : v)
          }}
          className="flex-1"
        />
        <span className="w-24 shrink-0 text-right text-meta text-muted-foreground tabular-nums">{t === undefined ? "now" : when(t)}</span>
      </div>
      <svg viewBox={`${x0} 0 ${x1 - x0} ${laid.h + 18}`} width="100%" style={{ maxWidth: x1 - x0 }} className="mx-auto overflow-visible" role="img" aria-label="Log's threads and stores, and the week's moves between them">
        <line x1={laid.bus.x} x2={laid.bus.x} y1={laid.bus.y0} y2={laid.bus.y1} strokeWidth={2} className="stroke-muted-foreground" />
        {all.map((n) => {
          const p = laid.nodes.get(n.id)
          if (!p) return null
          const w = 0.6 + 3.2 * Math.sqrt((order.volume.get(n.id) ?? 0) / top)
          return <polyline key={`s${n.id}`} points={p.stub.map((q) => q.join(",")).join(" ")} fill="none" strokeWidth={w} className={dark(n) ? "stroke-muted-foreground/20" : "stroke-muted-foreground/60"} />
        })}
        {all.map((n) => {
          const p = laid.nodes.get(n.id)
          if (!p) return null
          const sx = minds.has(n.id) ? LX : RX
          const y = p.y + ROW / 2 - 2
          const pts = spark(n).map((v, i) => `${(sx + (i * SPARK) / (BINS - 1)).toFixed(1)},${(y + 5 - 11 * Math.sqrt(v / peak)).toFixed(1)}`)
          return (
            <g key={`n${n.id}`}>
              <polyline points={pts.join(" ")} fill="none" strokeWidth={0.8} className={dark(n) ? "stroke-muted-foreground/25" : "stroke-muted-foreground"} />
              <line x1={sx + cursor * SPARK} x2={sx + cursor * SPARK} y1={y - 7} y2={y + 6} strokeWidth={0.8} className="stroke-brand/40" />
              <text
                x={minds.has(n.id) ? p.x + p.w - 2 : p.x + 2}
                y={y + 4}
                fontSize={n.mono ? FONT - 1 : FONT}
                textAnchor={minds.has(n.id) ? "end" : "start"}
                fontFamily={n.mono ? "ui-monospace, Menlo, monospace" : undefined}
                className={`cursor-pointer ${n.id === "max" ? "fill-brand-text font-semibold" : dark(n) ? "fill-muted-foreground/50" : "fill-foreground"}`}
                onClick={() => openModal({ kind: "explore", id: n.id })}
                data-explore={n.id}
              >
                {n.name}
              </text>
            </g>
          )
        })}
        <text x={laid.bus.x} y={laid.bus.y1 + 14} fontSize={11} textAnchor="middle" className="fill-muted-foreground">
          log server
        </text>
        {dots.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={2.6} className="pointer-events-none fill-brand" />
        ))}
      </svg>
    </div>
  )
}
