// The Log explorer's data (components/explorer): one week of Log's real movements from GET /api/explorer (log.mjs,
// read-only over log.sqlite): every message the user sends, every tell between threads, every event that wakes one, and
// what threads write to the stores. Shared by the picture and its node sheets, fetched once and refreshed while open.

export type XNode = {
  id: string
  name: string
  // mind: the user and the threads, which think; thing: the clock, listeners, cels and the stores.
  kind: "mind" | "thing"
  // Its place top to bottom (up = purpose); nodes without one follow, busiest first.
  order?: number
  mono?: boolean
  // A thread's room under the main chat; a node without an order is folded into it.
  top?: string | number
}
export type XMove = { at: number; from: string; to: string; kind: string; cel?: string }
export type XData = { since: number; now: number; nodes: XNode[]; moves: XMove[]; woke: Record<string, number> }
// A node's depth (GET /api/explorer/node?id=): its standing asks, open todos, last turns and cost this week.
export type XDepth = {
  asks?: { topic: string; quote: string }[]
  todos?: { id: string; text: string }[]
  last?: string[]
  cost?: number
  thread?: number
}

export const WEEK = 7 * 86400e3

let cache: { at: number; data: Promise<XData> } | undefined
export function explorerData(fresh = false): Promise<XData> {
  if (!cache || fresh || Date.now() - cache.at > 20e3) {
    const data = fetch(`/api/explorer?since=${Date.now() - WEEK}`).then((r) => {
      if (!r.ok) throw new Error(`explorer: ${r.status}`)
      return r.json().then(normal)
    })
    cache = { at: Date.now(), data }
    data.catch(() => (cache = undefined))
  }
  return cache.data
}

// Ids as strings everywhere (the server sends thread ids as numbers), and the window's end.
type Raw = { since: number; now?: number; nodes: (Omit<XNode, "id"> & { id: string | number })[]; moves: (Omit<XMove, "from" | "to"> & { from: string | number; to: string | number })[]; woke: Record<string, number> }
// The user, the main chat and the organs (each with an order, up = purpose) stand on their own; every other thread is folded
// into its room under the main chat (top), so the picture is the rooms the user sees in their sidebar, not every artifact.
function normal(d: Raw): XData {
  const own = new Set(d.nodes.filter((n) => n.kind === "thing" || n.order !== undefined || n.id === "max" || n.id === 1).map((n) => String(n.id)))
  const into = new Map(d.nodes.map((n) => [String(n.id), own.has(String(n.id)) || n.top == null ? String(n.id) : String(n.top)]))
  const at = (x: string | number) => into.get(String(x)) ?? String(x)
  const woke: Record<string, number> = {}
  for (const [k, v] of Object.entries(d.woke)) woke[at(k)] = (woke[at(k)] ?? 0) + v
  return {
    since: d.since,
    now: d.now ?? Date.now(),
    nodes: d.nodes.filter((n) => at(n.id) === String(n.id)).map((n) => ({ ...n, id: String(n.id) })),
    moves: d.moves
      .map((m) => ({ ...m, from: at(m.from), to: at(m.to) }))
      .filter((m) => m.from !== m.to)
      .sort((a, b) => a.at - b.at),
    woke,
  }
}

export const depthOf = (id: string): Promise<XDepth> =>
  fetch(`/api/explorer/node?id=${encodeURIComponent(id)}`).then((r) => (r.ok ? (r.json() as Promise<XDepth>) : {}), () => ({}))

// Each node's moves in and out, by the node at the other end.
export function talk(data: XData, id: string) {
  const rows = new Map<string, { in: number; out: number }>()
  for (const m of data.moves) {
    if (m.from === m.to) continue
    const other = m.from === id ? m.to : m.to === id ? m.from : undefined
    if (!other) continue
    const r = rows.get(other) ?? { in: 0, out: 0 }
    if (m.to === id) r.in++
    else r.out++
    rows.set(other, r)
  }
  return [...rows].sort((a, b) => b[1].in + b[1].out - (a[1].in + a[1].out))
}

// A node's week as counts in equal buckets, for its sparkline.
export function buckets(data: XData, id: string, n: number) {
  const b = Array<number>(n).fill(0)
  const span = data.now - data.since
  for (const m of data.moves) if (m.from === id || m.to === id) b[Math.min(n - 1, Math.max(0, Math.floor(((m.at - data.since) / span) * n)))]++
  return b
}

// Where each move started (how autonomous the threads are). Traced, not recorded: entries don't name their
// cause, so a move takes the origin of the last move that reached its sender (within TRACE), and a job's notes take
// the job's. max: the user asked, directly or down a chain from their ask. own: Log started it itself (a daily round, a
// listener, a server notice) and what that set going. unknown: nothing traceable reached the sender before it.
export type Origin = "max" | "own" | "unknown"
const TRACE = 6 * 3600e3
const SELF = new Set(["clock", "listener", "server"])
export function origins(data: XData): Origin[] {
  const last = new Map<string, { o: Origin; at: number }>()
  return data.moves.map((m) => {
    const held = (m.from === "cels" && m.cel && last.get(`cels:${m.cel}`)) || last.get(m.from)
    const o: Origin = m.from === "max" ? "max" : SELF.has(m.from) ? "own" : held && m.at - held.at < TRACE ? held.o : "unknown"
    last.set(m.to === "cels" && m.cel ? `cels:${m.cel}` : m.to, { o, at: m.at })
    return o
  })
}
