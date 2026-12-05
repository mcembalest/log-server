// Draws one of How Log works' pictures from its graph (./graphs.ts) and ELK's layout of it (./layout.json, written by
// ./layout.mjs): every position, bend and label place comes from ELK; this file only turns them into SVG. A name is
// text in its box, an edge is ELK's orthogonal route as a hairline path with a small arrowhead, a label sits where ELK
// put it, and a dot rides the routed path itself (kit Trip), in story order.
import type { Topic } from "@/lib/teach"
import { Flow, MONO, Name as Text, PartLink, Pic, To, Trip, type Dir } from "./kit"
import { GRAPH, LINE, PAD, SIZE, SUB, type GEdge, type GNode, type Graph } from "./graphs"
import LAYOUT from "./layout.json"

type Box = { x: number; y: number; w: number; h: number; label?: Box }
type Layout = { w: number; h: number; boxes: Record<string, Box>; edges: { points: [number, number][]; label?: Box }[] }
const LAYOUTS = LAYOUT as unknown as Record<string, Layout>

const pathOf = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x},${y}`).join(" ")
const length = (pts: [number, number][]) => pts.slice(1).reduce((s, [x, y], i) => s + Math.hypot(x - pts[i][0], y - pts[i][1]), 0)
// The way the path is heading as it arrives at its last point.
const heading = ([x0, y0]: [number, number], [x1, y1]: [number, number]): Dir =>
  Math.abs(x1 - x0) > Math.abs(y1 - y0) ? (x1 > x0 ? "r" : "l") : y1 > y0 ? "d" : "u"

// The story: trips with the same number play together, each number after the last.
function schedule(g: Graph, L: Layout) {
  const legs: { d: string; n: number; len: number }[] = []
  g.edges.forEach((e, i) => {
    const pts = L.edges[i].points
    if (e.trip) legs.push({ d: pathOf(pts), n: e.trip, len: length(pts) })
    if (e.back) legs.push({ d: pathOf([...pts].reverse()), n: e.back, len: length(pts) })
  })
  const out: { d: string; at: [number, number] }[] = []
  let t = 0.3
  for (const n of [...new Set(legs.map((l) => l.n))].sort((a, b) => a - b)) {
    const group = legs.filter((l) => l.n === n)
    const dur = Math.max(...group.map((l) => 0.5 + l.len / 180))
    for (const l of group) out.push({ d: l.d, at: [t, t + dur] })
    t += dur + 0.35
  }
  return { trips: out, T: out.length ? Math.ceil(t + 0.8) : 0 }
}

function Name({ n, b }: { n: GNode; b: Box }) {
  const size = n.size ?? SIZE.name
  const cx = b.x + b.w / 2
  const y = b.y + PAD.down + size * 0.8
  const body = (
    <g>
      <Text
        link={!!(n.part || n.topic)}
        x={cx}
        y={y}
        textAnchor="middle"
        fontSize={size}
        fontWeight={n.view ? 400 : 600}
        fontStyle={n.view && !n.mono ? "italic" : undefined}
        fontFamily={n.mono ? MONO : undefined}
        className={n.sees ? "fill-brand-text" : n.view ? "fill-muted-foreground" : "fill-foreground"}
      >
        {n.name}
      </Text>
      {(n.sub ?? []).map((l, i) => (
        <text key={l} x={cx} y={y + (i + 1) * LINE} textAnchor="middle" fontSize={SUB} fontFamily={n.mono || n.view ? MONO : undefined} className="fill-muted-foreground">
          {l}
        </text>
      ))}
    </g>
  )
  if (n.part) return <PartLink id={n.part} b={b} rx={6}>{body}</PartLink>
  if (n.topic) return <To topic={n.topic as Topic} b={b} rx={6}>{body}</To>
  return body
}

function Edge({ e, pts, label }: { e: GEdge; pts: [number, number][]; label?: Box }) {
  const n = pts.length
  const ends: { x: number; y: number; dir: Dir }[] = []
  if (!e.plain) ends.push({ x: pts[n - 1][0], y: pts[n - 1][1], dir: heading(pts[n - 2], pts[n - 1]) })
  if (e.both) ends.push({ x: pts[0][0], y: pts[0][1], dir: heading(pts[1], pts[0]) })
  return (
    <Flow
      d={pathOf(pts)}
      ends={ends}
      label={e.label}
      at={label && [label.x + label.w / 2, label.y + SIZE.small + 1]}
      anchor="middle"
      mono={e.mono}
      dotted={e.dotted}
      part={e.part}
    />
  )
}

export function Diagram({ id }: { id: string }) {
  const g = GRAPH.get(id)!
  const L = LAYOUTS[id]
  const { trips, T } = schedule(g, L)
  return (
    <Pic h={Math.ceil(L.h)} label={g.label} T={T}>
      {(g.groups ?? []).map((gr) => {
        const b = L.boxes[gr.id]
        // A divider's name: in the top padding ELK keeps for it (layout.mjs), at the group's left.
        const lb = b.label ?? (gr.name ? { x: b.x + 2, y: b.y + 2, w: gr.name.length * SIZE.small * 0.55 + 8, h: SIZE.small + 6 } : undefined)
        const outline = gr.style === "outline"
        const name = gr.name && lb && (
          <Text
            link={!!gr.part}
            x={outline ? lb.x + lb.w / 2 : lb.x + 2}
            y={lb.y + lb.h - 4}
            textAnchor={outline ? "middle" : "start"}
            fontSize={SIZE.small}
            fontStyle={outline ? undefined : "italic"}
            fontFamily={gr.mono ? MONO : undefined}
            className="fill-muted-foreground"
          >
            {gr.name}
          </Text>
        )
        return (
          <g key={gr.id}>
            {gr.style === "outline" && <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={gr.round ?? 6} strokeWidth={1.1} className="fill-none stroke-foreground/35" />}
            {gr.style === "divider" && <path d={`M${b.x},${b.y + b.h} H${b.x + b.w}`} strokeWidth={1.1} strokeDasharray="2 4" strokeLinecap="round" className="fill-none stroke-foreground/35" />}
            {name && lb && (gr.part ? <PartLink id={gr.part} b={lb} rx={6}>{name}</PartLink> : name)}
          </g>
        )
      })}
      {g.edges.map((e, i) => <Edge key={i} e={e} pts={L.edges[i].points} label={L.edges[i].label} />)}
      {g.nodes.map((n) => (
        <Name key={n.id} n={n} b={L.boxes[n.id]} />
      ))}
      {trips.map((t, i) => (
        <Trip key={i} d={t.d} at={t.at} />
      ))}
    </Pic>
  )
}
