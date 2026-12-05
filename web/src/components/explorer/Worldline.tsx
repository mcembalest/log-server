// The explorer over time.
// Marey's train schedule (Tufte, VDQI): each thread
// and store is a lane, top to bottom in the explorer's own order (up = purpose; Explorer's ordered), time runs left to
// right, and each real move is a hairline from its sender's lane to its receiver's at its moment, ending in a tick on
// the receiver, so a lane's worldline is the string of what reached it. Colour is where a move started
// (lib/explorer origins): the user's, Log's own, or untraced; a lane's right-hand figure is its share started on its own. Lanes and time are a chart's two scales, not a hand-placed diagram. Day or week, fit to the width;
// on a phone it scrolls, opening at now. Tapping a name opens its sheet (#explore/<id>).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { explorerData, origins, type Origin, type XData, type XNode } from "@/lib/explorer"
import { openModal } from "@/lib/modals"
import { ordered } from "./Explorer"

const LANE = 18
const HOUR = 3600e3
const DAY = 24 * HOUR
const LABEL = 112 // the names' column, outside the scroller
const SUB = 15 // a row inside an open lane

// Inside a lane
// explorer-universe gate, 10:02): tapping a name opens its lane in place into rows on the same time axis, from Usage's
// views. A thread: its model calls and tool calls (model-waits, tool-waits). The cels: each job, set to end (job-spans),
// stacked so none overlap. Zoom in and the bars name themselves; tap one and it opens its records (#q) or its todo.
type Bar = { at: number; secs: number; what: string; tone: "model" | "tool" | "job"; open: () => void }
type Row = { label: string; bars: Bar[] }
const stamp = (v: unknown) => (typeof v === "number" ? v : new Date(String(v).replace(" ", "T")).getTime())
const q = (name: string, args: Record<string, string | number>) => openModal({ kind: "q", name, args: new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])).toString() })
const opens = (id: string) => /^\d+$/.test(id) || id === "cels"
async function inside(id: string, from: number, to: number): Promise<Row[]> {
  const get = (v: string, extra = "") => fetch(`/api/q/${v}?from=${Math.round(from)}&to=${Math.round(to)}${extra}`).then((r) => r.json()).then((d) => (Array.isArray(d.value) ? d.value : []) as Record<string, unknown>[])
  if (id === "cels") {
    const jobs = await get("job-spans")
    const tracks: number[] = [] // each track's end
    const rows: Row[] = []
    for (const j of jobs) {
      const at = stamp(j.at)
      const end = j.ended ? stamp(j.ended) : at
      let k = tracks.findIndex((e) => e < at)
      if (k < 0) k = tracks.push(0) - 1
      tracks[k] = end
      ;(rows[k] ??= { label: k ? "" : "jobs", bars: [] }).bars.push({
        at,
        secs: (end - at) / 1000,
        what: `${j.todo ?? j.brief ?? j.job} · ${j.outcome}${j.cost ? ` · $${j.cost}` : ""}`,
        tone: "job",
        open: () => (j.todo ? openModal({ kind: "todo", id: String(j.todo) }) : q("job-spans", { from: at - 1, to: at + 1 })),
      })
    }
    return rows.slice(0, 6)
  }
  const [m, t] = await Promise.all([get("model-waits", `&thread=${id}`), get("tool-waits", `&thread=${id}`)])
  const bar = (r: Record<string, unknown>, tone: Bar["tone"], what: string, view: string): Bar => {
    const at = stamp(r.at)
    const secs = Number(r.secs)
    return { at, secs, what, tone, open: () => q(view, { thread: id, from: at - 1000, to: at + secs * 1000 + 5000 }) }
  }
  return [
    { label: "model", bars: m.map((r) => bar(r, "model", `${r.model} · ${r.stop} · $${r.cost}`, "thread-turns")) },
    { label: "tools", bars: t.filter((r) => String(r.thread) === id).map((r) => bar(r, "tool", `${r.tool}: ${r.what ?? ""}`, "tool-waits")) },
  ]
}

export function Worldline({ span }: { span: "day" | "week" }) {
  const [data, setData] = useState<XData>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    const load = (fresh: boolean) => explorerData(fresh).then((d) => alive && setData(d), () => alive && setFailed(true))
    load(false)
    const iv = setInterval(() => load(true), 20e3)
    return () => {
      alive = false
      clearInterval(iv)
    }
  }, [])
  const order = useMemo(() => data && ordered(data), [data])
  const [open, setOpen] = useState<string>()
  const [zoom, setZoom] = useState(1)
  const [insides, setInsides] = useState<Row[]>()
  useEffect(() => {
    setInsides(undefined)
    if (open && data) inside(open, data.now - (span === "day" ? DAY : 7 * DAY), data.now).then(setInsides, () => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, span])
  const scroller = useRef<HTMLDivElement>(null)
  // The span fits the width it has; on a phone it keeps a legible minimum and scrolls, opening at now.
  const [room, setRoom] = useState(0)
  useLayoutEffect(() => {
    const s = scroller.current
    if (!s) return
    const ro = new ResizeObserver(() => setRoom(s.clientWidth))
    ro.observe(s)
    return () => ro.disconnect()
  }, [!!order])
  useLayoutEffect(() => {
    const s = scroller.current
    if (s) s.scrollLeft = s.scrollWidth
  }, [span, !!order, room])
  // Zoom about a point: keep the moment under it where it is.
  const zoomAt = (f: number, px?: number) => {
    const s = scroller.current
    if (!s) return
    const at = px ?? s.clientWidth / 2
    const share = (s.scrollLeft + at) / s.scrollWidth
    setZoom((z) => Math.min(400, Math.max(1, z * f)))
    requestAnimationFrame(() => (s.scrollLeft = share * s.scrollWidth - at))
  }

  if (failed) return <p className="text-meta text-muted-foreground">The explorer couldn't load Log's movements.</p>
  if (!data || !order) return <div className="h-96" />

  const lanes: XNode[] = [...order.minds, ...order.things]
  const y = new Map<string, number>()
  let H = 4
  for (const n of lanes) {
    y.set(n.id, H + LANE / 2)
    H += LANE + (n.id === open ? (insides?.length ?? 1) * SUB + 4 : 0)
  }
  H += 4
  const t1 = data.now
  const t0 = Math.max(data.since, t1 - (span === "day" ? DAY : 7 * DAY))
  const pxPerHour = zoom * Math.max(span === "day" ? 14 : 6, (room - 12) / ((t1 - t0) / HOUR))
  const W = Math.ceil(((t1 - t0) / HOUR) * pxPerHour) + 8
  const x = (t: number) => ((t - t0) / HOUR) * pxPerHour + 4
  const traced = origins(data)
  const moves = data.moves.map((m, i) => ({ ...m, o: traced[i] })).filter((m) => m.at >= t0 && y.has(m.from) && y.has(m.to))
  // Per lane, what it sent: how much the user set going and how much Log started on its own.
  const sent = new Map<string, Record<Origin, number>>()
  for (const m of moves) {
    const r = sent.get(m.from) ?? { max: 0, own: 0, unknown: 0 }
    r[m.o]++
    sent.set(m.from, r)
  }
  const all = moves.reduce((r, m) => ((r[m.o]++, r)), { max: 0, own: 0, unknown: 0 } as Record<Origin, number>)
  const pct = (n: number, of: number) => `${Math.round((100 * n) / Math.max(1, of))}%`

  const per = new Set(moves.flatMap((m) => [m.from, m.to]))

  // Midnights (and noons on the day view), New York time as the browser shows it.
  const ticks: { t: number; label: string; major: boolean }[] = []
  // The finer the zoom, the finer the ticks: 6 h, an hour, 10 minutes.
  const step = pxPerHour >= 400 ? HOUR / 6 : pxPerHour >= 60 ? HOUR : span === "day" || pxPerHour >= 20 ? 6 * HOUR : DAY
  const d = new Date(t0)
  d.setMinutes(0, 0, 0)
  for (let t = d.getTime() + step; t < t1; t += step) {
    const at = new Date(t)
    if (at.getHours() === 0 && at.getMinutes() === 0) ticks.push({ t, label: at.toLocaleDateString(undefined, { weekday: "short", day: "numeric" }), major: true })
    else if (step < DAY) ticks.push({ t, label: at.toLocaleTimeString(undefined, { hour: "numeric", ...(step < HOUR && { minute: "2-digit" }) }), major: false })
  }
  const when = (t: number) => new Date(t).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })
  const name = (id: string) => lanes.find((n) => n.id === id)?.name ?? id

  return (
    <div className="flex flex-col gap-2" data-worldline={span} data-moves={moves.length}>
      <p className="text-meta text-pretty text-muted-foreground">
        <span className="text-brand-text">{pct(all.max, moves.length)} traced to the user</span>, <span className="text-foreground">{pct(all.own, moves.length)} Log's own</span>{" "}
        (rounds, listeners, notices and what they set going), {pct(all.unknown, moves.length)} untraced, of {moves.length.toLocaleString()} moves. Traced from
        the last thing that reached each sender; entries don't record their cause.
      </p>
      <div className="flex items-center gap-2 text-meta text-muted-foreground">
        <button className="size-7 rounded-full border" onClick={() => zoomAt(1 / 3)} aria-label="Zoom out">−</button>
        <button className="size-7 rounded-full border" onClick={() => zoomAt(3)} aria-label="Zoom in">+</button>
        <span>Tap a thread or cels to open it; pinch or + to go closer; tap a bar for its records.</span>
      </div>
    <div className="flex">
      <svg width={LABEL} height={H + 18} className="shrink-0" role="img" aria-label="Log's threads and stores, top to bottom by purpose">
        {lanes.map((n) => (
          <text
            key={n.id}
            x={LABEL - 6}
            y={y.get(n.id)! + 4}
            fontSize={11}
            textAnchor="end"
            fontFamily={n.mono ? "ui-monospace, Menlo, monospace" : undefined}
            className={`cursor-pointer ${n.id === "max" ? "fill-brand-text font-semibold" : per.has(n.id) ? "fill-foreground" : "fill-muted-foreground/50"}`}
            onClick={() => (opens(n.id) ? setOpen(open === n.id ? undefined : n.id) : openModal({ kind: "explore", id: n.id }))}
            data-explore={n.id}
          >
            {n.name.length > 17 ? `${n.name.slice(0, 16)}…` : n.name}
          </text>
        ))}
        {open && (
          <text x={4} y={y.get(open)! + LANE / 2 + 10} fontSize={10} className="cursor-pointer fill-brand-text" onClick={() => openModal({ kind: "explore", id: open })} data-about={open}>
            about ›
          </text>
        )}
        {open &&
          insides?.map((r, i) => (
            <text key={i} x={LABEL - 6} y={y.get(open)! + LANE / 2 + SUB * i + 10} fontSize={10} textAnchor="end" className="fill-muted-foreground">
              {r.label}
            </text>
          ))}
      </svg>
      <div
        ref={scroller}
        className="min-w-0 flex-1 overflow-x-auto overscroll-x-contain"
        onWheel={(e) => {
          if (!e.ctrlKey) return
          e.preventDefault()
          zoomAt(Math.exp(-e.deltaY / 100), e.clientX - e.currentTarget.getBoundingClientRect().left)
        }}
        data-zoom={zoom}
      >
        <svg width={W} height={H + 18} role="img" aria-label={`Every move between them over the last ${span}`}>
          {ticks.map((k) => (
            <g key={k.t}>
              <line x1={x(k.t)} x2={x(k.t)} y1={0} y2={H} strokeWidth={0.5} className={k.major ? "stroke-muted-foreground/40" : "stroke-muted-foreground/15"} />
              <text x={x(k.t) + 2} y={H + 13} fontSize={10} className="fill-muted-foreground">
                {k.label}
              </text>
            </g>
          ))}
          {lanes.map((n) => (
            <line key={n.id} x1={x(t0)} x2={x(t1)} y1={y.get(n.id)!} y2={y.get(n.id)!} strokeWidth={0.5} className="stroke-muted-foreground/25" />
          ))}
          {moves.map((m, i) => {
            const mx = x(m.at)
            const [a, b] = [y.get(m.from)!, y.get(m.to)!]
            const cls = m.o === "max" ? "stroke-brand/60" : m.o === "own" ? "stroke-foreground/45" : "stroke-muted-foreground/20"
            return (
              <g key={i}>
                <title>{`${when(m.at)} · ${name(m.from)} → ${name(m.to)} (${m.kind}) · ${m.o === "max" ? "traced to the user" : m.o === "own" ? "Log's own" : "untraced"}`}</title>
                <line x1={mx} x2={mx} y1={a} y2={b} strokeWidth={0.6} className={cls} />
                <circle cx={mx} cy={b} r={1.6} className={m.o === "max" ? "fill-brand" : m.o === "own" ? "fill-foreground" : "fill-muted-foreground/50"} />
              </g>
            )
          })}
          {open && insides && (
            <g data-inside={open}>
              {insides.map((r, i) => {
                const ry = y.get(open)! + LANE / 2 + SUB * i + 2
                return r.bars.map((w, j) => {
                  const bx = x(w.at)
                  const bw = Math.max(1.5, (w.secs / 3600) * pxPerHour)
                  return (
                    <g key={`${i}.${j}`} className="cursor-pointer" onClick={w.open}>
                      <title>{`${when(w.at)} · ${w.secs < 90 ? `${Math.round(w.secs)} s` : `${Math.round(w.secs / 60)} min`} · ${w.what}`}</title>
                      <rect x={bx} y={ry} width={bw} height={SUB - 5} className={w.tone === "model" ? "fill-muted-foreground/45" : w.tone === "tool" ? "fill-foreground/70" : "fill-foreground/55"} />
                      {bw > 70 && (
                        <text x={bx + 3} y={ry + 8} fontSize={9} className="pointer-events-none fill-background font-mono">
                          {w.what.slice(0, Math.floor(bw / 5.6))}
                        </text>
                      )}
                    </g>
                  )
                })
              })}
            </g>
          )}
          <line x1={x(t1)} x2={x(t1)} y1={0} y2={H} strokeWidth={1} className="stroke-brand/60" />
          <text x={x(t1) - 2} y={H + 13} fontSize={10} textAnchor="end" className="fill-brand-text">
            now
          </text>
        </svg>
      </div>
      <svg width={40} height={H + 18} className="shrink-0" aria-label="Each lane's share of what it sent that Log started on its own">
        <text x={36} y={8} fontSize={10} textAnchor="end" className="fill-muted-foreground">
          own
        </text>
        {lanes.map((n) => {
          const r = sent.get(n.id)
          const tot = r ? r.max + r.own + r.unknown : 0
          if (!tot || n.id === "max" || ["clock", "listener", "server"].includes(n.id)) return null
          return (
            <text key={n.id} x={36} y={y.get(n.id)! + 4} fontSize={10} textAnchor="end" className="fill-muted-foreground tabular-nums">
              <title>{`${name(n.id)} sent ${tot}: ${r!.max} traced to the user, ${r!.own} Log's own, ${r!.unknown} untraced`}</title>
              {pct(r!.own, tot)}
            </text>
          )
        })}
      </svg>
    </div>
    </div>
  )
}
