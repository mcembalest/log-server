// Lays out How Log works' pictures with ELK (elkjs, the layered algorithm, orthogonal routes) and writes ./layout.json,
// which ./Diagram.tsx draws. Nothing in a picture is placed by hand: the graphs (./graphs.ts) are names, flows and
// partitions (the user first), and ELK computes every box, bend and label position. ELK is deterministic (a fixed seed), so
// the same graphs give the same file, and check.mjs fails when layout.json is stale.
//
//   node web/src/components/teach/layout.mjs          rewrite layout.json
//   import { layoutAll } from "./layout.mjs"          the layouts, for check.mjs
//
// Run at build time, not in the browser: elkjs is 1.6 MB, and the pictures don't change between builds.
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, "layout.json")
export const FRAME = 440 // the picture's width in units (kit W): a layout wider than this would shrink its type below 11px

const ELK = createRequire(join(HERE, "../../../package.json"))("elkjs/lib/elk.bundled.js")

const OPTIONS = {
  "elk.algorithm": "layered",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.partitioning.activate": "true",
  "elk.separateConnectedComponents": "false",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.crossingMinimization.forceNodeModelOrder": "false",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.layered.nodePlacement.favorStraightEdges": "true",
  "elk.layered.mergeEdges": "false",
  "elk.layered.unnecessaryBendpoints": "false",
  // A label sits beside its line, never on it, so neither a line nor a moving dot crosses its text (lint: "crosses").
  "elk.layered.edgeLabels.sideSelection": "SMART_DOWN",
  "elk.edgeLabels.placement": "CENTER",
  "elk.edgeLabels.inline": "false",
  "elk.spacing.nodeNode": "26",
  "elk.layered.spacing.nodeNodeBetweenLayers": "20",
  "elk.spacing.edgeNode": "12",
  "elk.layered.spacing.edgeNodeBetweenLayers": "10",
  "elk.spacing.edgeEdge": "12",
  "elk.layered.spacing.edgeEdgeBetweenLayers": "10",
  "elk.spacing.edgeLabel": "8",
  "elk.spacing.labelNode": "6",
  "elk.padding": "[top=4,left=4,bottom=4,right=4]",
  "elk.randomSeed": "1",
}

const round = (v) => Math.round(v * 10) / 10

// One graph: its ELK input.
function elkGraph(g, { nodeSize, labelSize, SIZE }) {
  const group = new Map((g.groups ?? []).map((gr) => [gr.id, { ...gr, children: [] }]))
  const node = (n) => {
    const { w, h } = nodeSize(n)
    return { id: n.id, width: w, height: h, layoutOptions: n.p === undefined ? {} : { "elk.partitioning.partition": String(n.p) } }
  }
  const top = []
  for (const n of g.nodes) (n.in ? group.get(n.in).children : top).push(node(n))
  for (const gr of group.values()) {
    // Only an outline's name goes to ELK (centred inside its top): a name ELK places at a group's top left widens the
    // group by far more than the name, so a divider's name is drawn in the group's top padding instead (Diagram.tsx).
    const named = gr.name && gr.style === "outline" ? { w: Math.ceil(gr.name.length * SIZE.small * (gr.mono ? 0.61 : 0.55)) + 8, h: SIZE.small + 4 } : undefined
    top.push({
      id: gr.id,
      labels: named ? [{ id: `${gr.id}:label`, text: gr.name, width: named.w, height: named.h }] : [],
      layoutOptions: {
        // ELK reads spacing from a node's parent, so a group carries the picture's spacing for what's inside it.
        ...Object.fromEntries(Object.entries({ ...OPTIONS, ...g.elk }).filter(([k]) => k.includes("spacing"))),
        ...(gr.p === undefined ? {} : { "elk.partitioning.partition": String(gr.p) }),
        "elk.nodeLabels.placement": gr.style === "outline" ? "[H_CENTER, V_TOP, INSIDE]" : "[H_LEFT, V_TOP, INSIDE]",
        "elk.padding": gr.style === "outline" ? "[top=30,left=16,bottom=14,right=16]" : "[top=26,left=4,bottom=10,right=4]",
        "elk.nodeSize.constraints": "[NODE_LABELS]",
      },
      children: gr.children,
    })
  }
  // A lifecycle's back edge (loop) leaves and meets its two names on their left (their top, in a picture that runs
  // right), through a port there, so the main path keeps the middle of each name and stays one straight line.
  const side = g.dir === "RIGHT" ? "NORTH" : "WEST"
  const byId = new Map()
  const walk = (list) => list.forEach((c) => (byId.set(c.id, c), walk(c.children ?? [])))
  walk(top)
  // A side path (aside) leaves or rejoins the main path on that same side.
  const main = new Set(g.edges.filter((e) => e.straight).flatMap((e) => [e.from, e.to]))
  const port = (id, i) => {
    const n = byId.get(id)
    const p = `${id}:loop${i}`
    n.ports = [...(n.ports ?? []), { id: p, width: 1, height: 1, layoutOptions: { "elk.port.side": side } }]
    n.layoutOptions = { ...n.layoutOptions, "elk.portConstraints": "FIXED_SIDE" }
    return p
  }
  const edges = g.edges.map((e, i) => ({
    id: `e${i}`,
    sources: [e.loop || (e.aside && main.has(e.from)) ? port(e.from, i) : e.from],
    targets: [e.loop || (e.aside && main.has(e.to)) ? port(e.to, i) : e.to],
    // A label at the line's tail (near its source) takes no layer of its own, so the line's ends stay in one row with
    // their unlabelled siblings (UI: the Mac and the phone).
    labels: e.label ? [{ id: `e${i}:label`, text: e.label, ...(e.tail ? { layoutOptions: { "elk.edgeLabels.placement": "TAIL" } } : {}), ...(({ w, h }) => ({ width: w, height: h }))(labelSize(e)) }] : [],
    // The main path of a lifecycle (or a picture's spine): ELK keeps it straight and pointing the picture's way.
    layoutOptions: e.straight ? { "elk.layered.priority.straightness": "20", "elk.layered.priority.direction": "20", "elk.layered.priority.shortness": "20" } : {},
  }))
  return { id: g.id, layoutOptions: { ...OPTIONS, "elk.direction": g.dir ?? "DOWN", ...g.elk }, children: top, edges }
}

// ELK spreads the lines leaving one side of a name apart, then bends each back into line: a jog of a few units next to
// a name. Where the line it bends into still meets the name, start (or end) it there instead: one rule, the same for
// every edge, so no point is ever placed by hand.
const JOG = 24
function unjog(edge, from, to) {
  let pts = edge.points
  const along = (a, b) => (Math.abs(a[0] - b[0]) < 0.5 ? 0 : Math.abs(a[1] - b[1]) < 0.5 ? 1 : -1) // 0: vertical, 1: horizontal
  const inside = (box, axis, v) => box && v >= box[axis ? "y" : "x"] + 3 && v <= box[axis ? "y" : "x"] + box[axis ? "h" : "w"] - 3
  const trim = (p, box) => {
    if (p.length < 4) return p
    const a = along(p[0], p[1])
    if (a < 0 || along(p[1], p[2]) !== 1 - a || along(p[2], p[3]) !== a) return p
    const k = a // the axis the jog moves along: x (0) for a vertical start
    if (Math.abs(p[2][k] - p[1][k]) >= JOG || !inside(box, k, p[2][k])) return p
    const start = [...p[0]]
    start[k] = p[2][k]
    return [start, ...p.slice(3)]
  }
  pts = trim(pts, from)
  pts = trim([...pts].reverse(), to).reverse()
  // A label beside a line that moved moves with it, keeping its side and its gap.
  let label = edge.label
  if (label && pts.length === 2 && edge.points.length > 2) {
    const v = Math.abs(pts[0][0] - pts[1][0]) < 0.5 // the line that is left: vertical (moves in x) or horizontal (in y)
    const k = v ? 0 : 1
    // The label was placed beside the longest run of the line that way.
    let near
    let run = 0
    for (let i = 1; i < edge.points.length; i++) {
      const [p, q] = [edge.points[i - 1], edge.points[i]]
      const len = Math.abs(p[1 - k] - q[1 - k])
      if (Math.abs(p[k] - q[k]) < 0.5 && len > run) (near = p[k]), (run = len)
    }
    if (near !== undefined) label = v ? { ...label, x: label.x + pts[0][0] - near } : { ...label, y: label.y + pts[0][1] - near }
  }
  return { points: pts, ...(label ? { label } : {}) }
}

// ELK's output, flattened to absolute units and centred in the frame.
function flatten(g, out) {
  const boxes = {}
  const walk = (n, ox, oy) => {
    for (const c of n.children ?? []) {
      const x = ox + c.x
      const y = oy + c.y
      boxes[c.id] = { x, y, w: c.width, h: c.height }
      const l = c.labels?.[0]
      if (l) boxes[c.id].label = { x: x + l.x, y: y + l.y, w: l.width, h: l.height }
      walk(c, x, y)
    }
  }
  walk(out, 0, 0)
  // Edges declared at the root are in root coordinates, except elkjs gives an edge between nodes of one group in that
  // group's: container names it.
  const edges = out.edges.map((e, i) => {
    const c = e.container && e.container !== g.id ? boxes[e.container] : { x: 0, y: 0 }
    const pts = []
    for (const s of e.sections ?? []) pts.push(s.startPoint, ...(s.bendPoints ?? []), s.endPoint)
    const l = e.labels?.[0]
    const edge = {
      points: pts.map((p) => [c.x + p.x, c.y + p.y]),
      ...(l ? { label: { x: c.x + l.x, y: c.y + l.y, w: l.width, h: l.height } } : {}),
    }
    return unjog(edge, boxes[g.edges[i].from], boxes[g.edges[i].to])
  })
  // The drawing's own extent (ELK can place a name left of 0), centred in the frame.
  const xs = []
  const ys = []
  const take = (b) => b && (xs.push(b.x, b.x + b.w), ys.push(b.y, b.y + b.h))
  for (const b of Object.values(boxes)) take(b), take(b.label)
  for (const e of edges) for (const [x, y] of e.points) xs.push(x), ys.push(y)
  for (const e of edges) take(e.label)
  const x0 = Math.min(...xs)
  const y0 = Math.min(...ys)
  const w = Math.max(...xs) - x0
  const h = Math.max(...ys) - y0 + 4
  const dx = (FRAME - w) / 2 - x0
  const dy = 2 - y0
  const shift = (b) => b && { ...b, x: round(b.x + dx), y: round(b.y + dy), w: round(b.w), h: round(b.h) }
  for (const k of Object.keys(boxes)) boxes[k] = { ...shift(boxes[k]), ...(boxes[k].label ? { label: shift(boxes[k].label) } : {}) }
  return {
    w: round(w),
    h: round(h),
    boxes,
    edges: edges.map((e) => ({ points: e.points.map(([x, y]) => [round(x + dx), round(y + dy)]), ...(e.label ? { label: shift(e.label) } : {}) })),
  }
}


// What a picture must never do, checked on ELK's output (check.mjs 8 fails on any; layout.mjs prints them):
// - crosses: a line (and so the dot that rides it) through a label's text or through a name it doesn't join;
// - crossing: two lines crossing;
// - bends: a line with more than 2 bends; straight: a line on the main path (straight) with any bend;
// - wrap-around: a line that leaves the span between its two ends and comes back, i.e. one that turns back on itself
//   along either axis. The one exception is a lifecycle's back edge (loop), drawn as a single U (2 bends) that turns
//   back across the picture's flow only, with every loop of a picture on the same side.
const DOT = 4 // kit Trip: a dot's radius (4.5) and stroke, less the label's own 4 units of padding, plus a hair
export function lint(g, L) {
  const out = []
  const segs = (pts) => pts.slice(1).map((q, i) => [pts[i], q])
  const shrink = (b, d) => ({ x: b.x + d, y: b.y + d, w: b.w - 2 * d, h: b.h - 2 * d })
  // A segment (axis-parallel) through the inside of a box.
  const through = ([p, q], b) => {
    const [x0, x1] = [Math.min(p[0], q[0]), Math.max(p[0], q[0])]
    const [y0, y1] = [Math.min(p[1], q[1]), Math.max(p[1], q[1])]
    return x1 > b.x && x0 < b.x + b.w && y1 > b.y && y0 < b.y + b.h
  }
  const name = (e) => `${e.from} → ${e.to}${e.label ? ` (${e.label})` : ""}`
  const across = g.dir === "RIGHT" ? 1 : 0 // the axis across the picture's flow: x when it flows down
  const loopSides = new Set()
  g.edges.forEach((e, i) => {
    const pts = L.edges[i].points
    const bends = pts.length - 2
    if (bends > 2) out.push(`bends: ${name(e)} has ${bends} bends (2 at most)`)
    if (e.straight && bends > 0) out.push(`straight: ${name(e)} is on the main path but bends`)
    for (const axis of [0, 1]) {
      const d = pts.slice(1).map((q, j) => Math.sign(Math.round(q[axis] - pts[j][axis])) || 0).filter(Boolean)
      if (d.some((v) => v !== d[0])) {
        if (e.loop && axis === across && bends === 2) loopSides.add(Math.sign(pts[1][axis] - pts[0][axis]))
        else out.push(`wrap-around: ${name(e)} turns back on itself in ${axis ? "y" : "x"}`)
      }
    }
    if (e.loop && !g.id.endsWith("-life")) out.push(`wrap-around: ${name(e)} is a loop outside a lifecycle`)
    // Lines through labels (every label, its own included) and through names other than its own two ends.
    // A line carrying a dot (trip, back) keeps the dot's radius and halo (DOT) clear of every label.
    const clear = e.trip || e.back ? -DOT : 1
    for (const s of segs(pts)) {
      L.edges.forEach((o, j) => {
        if (o.label && through(s, shrink(o.label, clear))) out.push(`crosses: ${name(e)}${clear < 0 ? "'s dot" : ""} runs through the label "${g.edges[j].label}"`)
      })
      for (const n of g.nodes) if (n.id !== e.from && n.id !== e.to && through(s, shrink(L.boxes[n.id], 2))) out.push(`crosses: ${name(e)} runs through ${n.name}`)
      for (const gr of g.groups ?? [])
        if (gr.style === "outline" && gr.id !== e.from && gr.id !== e.to && !g.nodes.some((n) => n.in === gr.id && (n.id === e.from || n.id === e.to)) && through(s, shrink(L.boxes[gr.id], -1)))
          out.push(`crosses: ${name(e)} runs over the ${gr.name} outline`)
    }
  })
  if (loopSides.size > 1) out.push("wrap-around: a lifecycle's back edges leave on both sides")
  // Two lines crossing: a vertical and a horizontal segment meeting inside both.
  for (let i = 0; i < g.edges.length; i++)
    for (let j = i + 1; j < g.edges.length; j++)
      for (const [p, q] of segs(L.edges[i].points))
        for (const [r, t] of segs(L.edges[j].points)) {
          const v1 = Math.abs(p[0] - q[0]) < 0.5
          const v2 = Math.abs(r[0] - t[0]) < 0.5
          if (v1 === v2) continue
          const [V, H] = v1 ? [[p, q], [r, t]] : [[r, t], [p, q]]
          const x = V[0][0]
          const y = H[0][1]
          const inV = y > Math.min(V[0][1], V[1][1]) + 1 && y < Math.max(V[0][1], V[1][1]) - 1
          const inH = x > Math.min(H[0][0], H[1][0]) + 1 && x < Math.max(H[0][0], H[1][0]) - 1
          if (inV && inH) out.push(`crossing: ${name(g.edges[i])} crosses ${name(g.edges[j])}`)
        }
  // Labels on names or on each other.
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  L.edges.forEach((e, i) => {
    if (!e.label) return
    for (const n of g.nodes) if (overlap(e.label, shrink(L.boxes[n.id], 2))) out.push(`crosses: the label "${g.edges[i].label}" sits on ${n.name}`)
    L.edges.forEach((o, j) => j > i && o.label && overlap(shrink(e.label, 1), shrink(o.label, 1)) && out.push(`crosses: labels "${g.edges[i].label}" and "${g.edges[j].label}" overlap`))
  })
  return [...new Set(out)]
}

export async function layoutOne(g) {
  const graphs = await import(join(HERE, "graphs.ts"))
  return flatten(g, await new ELK().layout(elkGraph(g, graphs)))
}

export async function layoutAll() {
  const graphs = await import(join(HERE, "graphs.ts"))
  const elk = new ELK()
  const res = {}
  for (const g of graphs.GRAPHS) res[g.id] = flatten(g, await elk.layout(elkGraph(g, graphs)))
  return res
}

export const serialize = (layouts) => JSON.stringify(layouts, null, 0).replace(/\},"/g, '},\n"') + "\n"

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const layouts = await layoutAll()
  const { GRAPH } = await import(join(HERE, "graphs.ts"))
  for (const [id, l] of Object.entries(layouts)) {
    console.log(`${id}: ${l.w} x ${l.h}${l.w > FRAME ? `  TOO WIDE (frame ${FRAME})` : ""}`)
    for (const p of lint(GRAPH.get(id), l)) console.log(`  ${p}`)
  }
  const text = serialize(layouts)
  let old = ""
  try {
    old = readFileSync(OUT, "utf8")
  } catch {}
  if (text !== old) writeFileSync(OUT, text)
  console.log(text === old ? "layout.json: unchanged" : "layout.json: written")
}
