// Types, data hook, visual styling metadata, and pure layout geometry for the Topos Sheaf view.
import { useEffect, useState } from "react"

export type SheafState = "running" | "gated" | "blocked" | "idle" | "muted"
export type OmegaTruth = "incorporated" | "read" | "submitted" | "queued" | "unknown"
export type SheafMode = "fit" | "scroll"

export type SheafTurn = { at: number; side: "in" | "out"; w: number }
export type SheafWorker = {
  id: string
  thread: number
  name: string
  cel?: string
  status: string
  started: number
  ended: number | null
  cost: number
}
export type SheafEdge = {
  id: string
  from: number
  to: number
  at: number
  kind: string
  truth: OmegaTruth
  applied?: string | null
  bbId?: number | null
  refsOk?: number
  refsBad?: number
  preview?: string
}
export type SheafNode = {
  id: number
  title: string
  home: number | null
  room: boolean
  type?: string
  path?: string
  state: SheafState
  stateReason?: string
  turns: SheafTurn[]
  turnCount: number
  usd: number
  lastAt: number | null
  openTodos: number
  gates: number
  queuedMail: number
  runningWorkers: number
  waits: number
}
export type SheafClientKind = "web" | "mcp"
export type SheafClientStatus = "connected" | "scoped" | "historical"
export type SheafClientEdgeKind = "web" | "active" | "scoped" | "historical"
export type SheafClientEvidence = {
  thread: number
  count: number
  lastAt: number
  preview?: string
}
export type SheafClient = {
  id: string
  label: string
  kind: SheafClientKind
  status: SheafClientStatus
  readOnly: boolean
  threads: number[]
  send: number[]
  historicalThreads?: number[]
  evidence: SheafClientEvidence[]
  lastAt: number | null
  eventCount: number
}
export type SheafData = {
  since: number
  now: number
  days: number
  root: number
  nodes: SheafNode[]
  workers: SheafWorker[]
  edges: SheafEdge[]
  clients?: SheafClient[]
  counts: {
    states: Record<SheafState, number>
    truths: Record<OmegaTruth, number>
    activeWorkers: number
    clients?: number
  }
}

export type FlatRow = {
  node: SheafNode
  depth: number
  hasChildren: boolean
  hiddenChildren: number
  y: number
  rowH: number
  showLabel: boolean
  workers: Array<SheafWorker & { lane: number }>
}

export type SheafMetrics = {
  compact: boolean
  ultraDense: boolean
  rowH: number
  fontSize: number
  rootHalf: number
  roomHalf: number
  sheetW: number
  sheetH: number
  tickOffset: number
  tickStroke: number
  spurBaseOffset: number
  spurStep: number
  spurNodeR: number
  chevronSize: number
  arrowLen: number
  arrowHalfH: number
  haloPad: number
  topPad: number
  clientMaxChars: number
}

export type PlacedClientEdge = {
  targetRow: FlatRow
  targetId: number
  edgeKind: SheafClientEdgeKind
  canSend: boolean
  evidence?: SheafClientEvidence
}

export type PlacedClient = {
  client: SheafClient
  y: number
  edges: PlacedClientEdge[]
  hiddenTargets: number
}

export type BundledEdge = { edge: SheafEdge; fromRow: FlatRow; toRow: FlatRow; count: number }

export const STATE_META: Record<SheafState, { label: string; dot: string; badge: string }> = {
  running: { label: "running", dot: "bg-teal-600 dark:bg-teal-400", badge: "bg-teal-500/12 text-teal-700 dark:text-teal-300" },
  gated: { label: "gated", dot: "bg-amber-500", badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300" },
  blocked: { label: "blocked", dot: "bg-sky-500", badge: "bg-sky-500/12 text-sky-700 dark:text-sky-300" },
  idle: { label: "idle", dot: "bg-foreground/60", badge: "bg-muted text-foreground/80" },
  muted: { label: "muted", dot: "border border-muted-foreground/50 bg-transparent", badge: "bg-muted/60 text-muted-foreground" },
}

export const TRUTH_META: Record<
  OmegaTruth,
  { label: string; desc: string; stroke: string; dash?: string; filledHead?: boolean; capDot?: boolean; badge: string }
> = {
  incorporated: {
    label: "incorporated",
    desc: "read + verified downstream write",
    stroke: "var(--sheaf-inc)",
    filledHead: true,
    badge: "bg-orange-500/15 text-orange-800 dark:text-orange-300",
  },
  read: {
    label: "read",
    desc: "answered, no verified write yet",
    stroke: "var(--sheaf-read)",
    filledHead: false,
    badge: "bg-slate-500/12 text-slate-700 dark:text-slate-300",
  },
  submitted: {
    label: "submitted",
    desc: "delivered to thread, awaiting reply",
    stroke: "var(--sheaf-sub)",
    dash: "5 3",
    filledHead: false,
    badge: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
  },
  queued: {
    label: "queued",
    desc: "waiting in mailbox / plugged",
    stroke: "var(--sheaf-que)",
    dash: "2 3",
    capDot: true,
    badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
  unknown: {
    label: "unknown",
    desc: "unverified transition",
    stroke: "var(--sheaf-unk)",
    dash: "1.5 3.5",
    capDot: true,
    badge: "bg-muted text-muted-foreground",
  },
}

const sheafCache = new Map<number, SheafData>()

export function useSheaf(days: number, nonce = 0) {
  const [data, setData] = useState<SheafData | undefined>(() => sheafCache.get(days))
  const [loading, setLoading] = useState(!sheafCache.has(days))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    const cached = sheafCache.get(days)
    if (cached) setData(cached)
    setLoading(!cached)
    setFailed(false)
    fetch(`/api/explorer/sheaf?days=${days}${nonce ? "&fresh=1" : ""}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: SheafData) => {
        if (!alive) return
        sheafCache.set(days, d)
        setData(d)
        setLoading(false)
      })
      .catch(() => {
        if (!alive) return
        setLoading(false)
        if (!sheafCache.has(days)) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [days, nonce])

  return { data, loading, failed }
}

export const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  return m < 60 ? `${m}m` : `${(m / 60).toFixed(1)}h`
}

const fmtAxisTick = (ts: number, days: number) => {
  const d = new Date(ts)
  if (days <= 1) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
  return d.toLocaleDateString([], { month: "short", day: "numeric" })
}

export const trunc = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

const clamp = (lo: number, v: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function buildSheafLayout(opts: {
  data: SheafData
  byId: Map<number, SheafNode>
  query: string
  stateFilter: SheafState | null
  truthFilter: OmegaTruth | null
  showAll: boolean
  collapsed: Set<number>
  days: number
  mode?: SheafMode
  viewport?: { w: number; h: number }
}) {
  const { data, byId, query, stateFilter, truthFilter, showAll, collapsed, days } = opts
  const mode: SheafMode = opts.mode ?? "fit"
  const fit = mode === "fit"
  const vpW = Math.max(320, Math.floor(opts.viewport?.w ?? 1120))
  const vpH = Math.max(220, Math.floor(opts.viewport?.h ?? 620))
  const q = query.trim().toLowerCase()
  const childrenOf = new Map<number, SheafNode[]>()
  for (const n of data.nodes) {
    if (n.home == null) continue
    let list = childrenOf.get(n.home)
    if (!list) childrenOf.set(n.home, (list = []))
    list.push(n)
  }

  const stateWeight: Record<SheafState, number> = { running: 5, gated: 4, blocked: 3, idle: 2, muted: 0 }
  for (const list of childrenOf.values()) {
    list.sort(
      (a, b) =>
        Number(b.room) - Number(a.room) ||
        stateWeight[b.state] - stateWeight[a.state] ||
        b.turnCount - a.turnCount ||
        (b.lastAt ?? 0) - (a.lastAt ?? 0) ||
        a.title.localeCompare(b.title),
    )
  }

  const matched = new Set<number>([data.root])
  const edgeMatchIds = new Set<number>()
  if (truthFilter) {
    for (const e of data.edges) {
      if (e.truth === truthFilter) {
        edgeMatchIds.add(e.from)
        edgeMatchIds.add(e.to)
      }
    }
  }
  const clientMatchThreadIds = new Set<number>()
  if (q && data.clients?.length) {
    for (const c of data.clients) {
      if (c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q)) {
        for (const tid of c.threads) clientMatchThreadIds.add(tid)
        for (const tid of c.historicalThreads ?? []) clientMatchThreadIds.add(tid)
      }
    }
  }
  for (const n of data.nodes) {
    const textOk = !q || n.title.toLowerCase().includes(q) || (n.path?.toLowerCase().includes(q) ?? false) || clientMatchThreadIds.has(n.id)
    const stateOk = !stateFilter || n.state === stateFilter
    const truthOk = !truthFilter || edgeMatchIds.has(n.id)
    const activeOk = showAll || Boolean(q) || Boolean(stateFilter) || Boolean(truthFilter) || n.state !== "muted"
    if (textOk && stateOk && truthOk && activeOk) {
      let cur: SheafNode | undefined = n
      let hops = 0
      while (cur && hops < 16) {
        matched.add(cur.id)
        cur = cur.home != null ? byId.get(cur.home) : undefined
        hops++
      }
    }
  }

  const workersByThread = new Map<number, SheafWorker[]>()
  for (const w of data.workers) {
    let list = workersByThread.get(w.thread)
    if (!list) workersByThread.set(w.thread, (list = []))
    list.push(w)
  }

  const assignLanes = (list: SheafWorker[]): Array<SheafWorker & { lane: number }> => {
    if (!list.length) return []
    const recent = list.slice(-6)
    const laneEnd: number[] = []
    const placed: Array<SheafWorker & { lane: number }> = []
    const pad = Math.max(60_000, (data.now - data.since) * 0.045)
    for (const w of recent) {
      const end = w.ended ?? data.now
      let lane = laneEnd.findIndex((t) => t + pad <= w.started)
      if (lane === -1) lane = Math.min(2, laneEnd.length)
      laneEnd[lane] = Math.max(laneEnd[lane] ?? 0, end)
      placed.push({ ...w, lane })
    }
    return placed
  }

  const countDescendants = (id: number): number => {
    const kids = (childrenOf.get(id) ?? []).filter((c) => matched.has(c.id))
    let total = kids.length
    for (const k of kids) total += countDescendants(k.id)
    return total
  }

  const rows: FlatRow[] = []
  const rowById = new Map<number, FlatRow>()
  const visibleAncestor = new Map<number, number>()
  let maxDepth = 0

  const walk = (id: number, depth: number) => {
    const node = byId.get(id)
    if (!node || !matched.has(id)) return
    maxDepth = Math.max(maxDepth, depth)
    const kids = (childrenOf.get(id) ?? []).filter((c) => matched.has(c.id))
    const isCollapsed = collapsed.has(id) && kids.length > 0
    const row: FlatRow = {
      node,
      depth,
      hasChildren: kids.length > 0,
      hiddenChildren: isCollapsed ? countDescendants(id) : 0,
      y: 0,
      rowH: 30,
      showLabel: true,
      workers: assignLanes(workersByThread.get(id) ?? []),
    }
    rows.push(row)
    rowById.set(id, row)
    visibleAncestor.set(id, id)

    if (isCollapsed) {
      const mapHidden = (pid: number) => {
        for (const c of childrenOf.get(pid) ?? []) {
          visibleAncestor.set(c.id, id)
          mapHidden(c.id)
        }
      }
      mapHidden(id)
      return
    }
    for (const c of kids) walk(c.id, depth + 1)
  }
  walk(data.root, 0)

  const TOP_PAD = fit ? 25 : 30
  const BOTTOM_PAD = fit ? 8 : 20
  let baseRowH = 30
  let SPUR_STEP = 11
  let curY = TOP_PAD

  if (fit) {
    const usableH = Math.max(120, vpH - TOP_PAD - BOTTOM_PAD)
    const n = rows.length
    const spurWeight = n <= 24 ? 0.26 : n <= 60 ? 0.14 : 0.05
    const rowLanes = rows.map((r) => Math.min(3, r.workers.reduce((m, w) => Math.max(m, w.lane + 1), 0)))
    const totalWeight = rowLanes.reduce((s, lanes) => s + 1 + lanes * spurWeight, 0)
    baseRowH = Math.min(30, usableH / Math.max(1, totalWeight))
    SPUR_STEP = clamp(2.1, baseRowH * 0.23, 10)
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const lanes = rowLanes[i]
      const spurSpace = lanes > 0 ? lanes * spurWeight * baseRowH : 0
      r.rowH = baseRowH + spurSpace
      r.y = curY + spurSpace + baseRowH * 0.54
      curY += r.rowH
    }
  } else {
    for (const r of rows) {
      const maxLane = r.workers.reduce((m, w) => Math.max(m, w.lane + 1), 0)
      const spurSpace = maxLane > 0 ? maxLane * SPUR_STEP + 6 : 0
      r.rowH = baseRowH + spurSpace
      curY += spurSpace
      r.y = curY + baseRowH / 2
      curY += baseRowH
    }
  }

  const compact = fit && baseRowH < 20
  const ultraDense = fit && baseRowH < 10.5
  const fontSize = ultraDense ? 9.5 : clamp(9, baseRowH * 0.72, 11)

  // In ultra-dense fit mode (e.g. 80–180 rows in one frame), draw priority labels without vertical collision.
  // Any unlabeled row still surfaces a crisp floating label on hover or click.
  if (ultraDense && rows.length > 0) {
    for (const r of rows) r.showLabel = false
    const minGap = fontSize + 2
    const priority = (r: FlatRow) => {
      if (r.node.id === data.root) return 1000
      if (r.node.state === "running") return 800 + r.node.turnCount
      if (r.node.state === "gated") return 750
      if (r.node.room && r.depth === 1) return 600 + r.node.turnCount
      if (r.node.room && r.depth === 2) return 400 + r.node.turnCount
      if (r.node.turnCount > 0) return 200 + Math.min(150, r.node.turnCount)
      return Math.max(0, 60 - r.depth * 10)
    }
    const order = rows.map((_, i) => i).sort((a, b) => priority(rows[b]) - priority(rows[a]))
    const takenY: number[] = []
    for (const idx of order) {
      const y = rows[idx].y
      if (takenY.every((ty) => Math.abs(ty - y) >= minGap)) {
        rows[idx].showLabel = true
        takenY.push(y)
      }
    }
  }

  const metrics: SheafMetrics = {
    compact,
    ultraDense,
    rowH: baseRowH,
    fontSize,
    rootHalf: clamp(3.4, baseRowH * 0.28, 8.5),
    roomHalf: clamp(2.2, baseRowH * 0.22, 6.2),
    sheetW: clamp(4.2, baseRowH * 0.36, 10.5),
    sheetH: clamp(5.2, baseRowH * 0.44, 13.5),
    tickOffset: clamp(1.3, baseRowH * 0.19, 5.2),
    tickStroke: clamp(1.1, baseRowH * 0.16, 3.2),
    spurBaseOffset: clamp(3.0, baseRowH * 0.29, 11),
    spurStep: SPUR_STEP,
    spurNodeR: clamp(1.6, baseRowH * 0.15, 3.5),
    chevronSize: clamp(7.5, baseRowH * 0.64, 12),
    arrowLen: compact ? 3.5 : 4.5,
    arrowHalfH: compact ? 2.6 : 3.5,
    haloPad: compact ? 1.8 : 3.8,
    topPad: TOP_PAD,
    clientMaxChars: vpW < 640 ? 9 : 14,
  }

  // Place boundary clients on the outer left rail when present, strictly separating current grants from historical provenance.
  const rawClients = (data.clients ?? []).filter((c) => {
    if (!q) return true
    if (c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q)) return true
    return [...c.threads, ...(c.historicalThreads ?? [])].some((tid) => {
      const anc = visibleAncestor.get(tid)
      return anc != null && rowById.has(anc)
    })
  })
  const hasClients = rawClients.length > 0
  const narrow = fit && vpW < 640
  const SVG_W = fit ? Math.max(360, vpW) : Math.max(hasClients ? 1040 : 920, vpW - 16)
  const CLIENT_X = narrow ? 62 : 104
  const BOUNDARY_X = narrow ? 74 : 122
  const STEP_X = narrow ? 10 : SVG_W >= 1000 ? 18 : 15
  const NODE_X0 = hasClients ? (narrow ? 88 : 144) : narrow ? 18 : 24
  const spineRoom = narrow
    ? hasClients
      ? 116
      : 138
    : clamp(190, Math.round(SVG_W * 0.21), 270)
  const spineEnd = NODE_X0 + Math.min(maxDepth, 5) * STEP_X + (narrow ? 86 : 142)
  const TRACK_X0 = Math.min(Math.round(SVG_W * (narrow ? 0.56 : 0.42)), Math.max(NODE_X0 + spineRoom, spineEnd))
  const TRACK_X1 = SVG_W - (narrow ? 10 : 18)

  const rootRow = rowById.get(data.root)
  const statusRank: Record<SheafClientStatus, number> = { connected: 0, scoped: 1, historical: 2 }
  const edgeKindRank: Record<SheafClientEdgeKind, number> = { web: 3, active: 2, scoped: 1, historical: 0 }
  const preClients = rawClients.map((client) => {
    const evByThread = new Map(client.evidence.map((e) => [e.thread, e]))
    const readSet = new Set(client.threads)
    const sendSet = new Set(client.send.filter((tid) => readSet.has(tid)))
    const historicalIds = client.historicalThreads ?? client.evidence.map((e) => e.thread).filter((tid) => !readSet.has(tid))
    const edgeByRow = new Map<number, PlacedClientEdge>()
    let hiddenTargets = 0

    const addTarget = (tid: number, isCurrentGrant: boolean) => {
      const anc = visibleAncestor.get(tid)
      const row = anc != null ? rowById.get(anc) : undefined
      if (!row) {
        if (isCurrentGrant) hiddenTargets++
        return
      }
      const ev = evByThread.get(tid)
      const canSend = isCurrentGrant && (client.kind === "web" || sendSet.has(tid))
      const edgeKind: SheafClientEdgeKind =
        client.kind === "web"
          ? "web"
          : !isCurrentGrant
            ? "historical"
            : ev
              ? "active"
              : "scoped"
      const prev = edgeByRow.get(row.node.id)
      if (!prev) {
        edgeByRow.set(row.node.id, { targetRow: row, targetId: tid, edgeKind, canSend, ...(ev ? { evidence: ev } : {}) })
      } else {
        if (edgeKindRank[edgeKind] > edgeKindRank[prev.edgeKind]) prev.edgeKind = edgeKind
        if (canSend) prev.canSend = true
        if (ev && (!prev.evidence || ev.lastAt > prev.evidence.lastAt)) prev.evidence = ev
      }
    }

    for (const tid of client.threads) addTarget(tid, true)
    for (const tid of historicalIds) {
      if (!readSet.has(tid)) addTarget(tid, false)
    }

    const edges = [...edgeByRow.values()].sort((a, b) => a.targetRow.y - b.targetRow.y)
    const idealY = edges.length
      ? edges.reduce((s, e) => s + e.targetRow.y, 0) / edges.length
      : (rootRow?.y ?? TOP_PAD + 20)
    return { client, edges, hiddenTargets, idealY }
  })
  preClients.sort(
    (a, b) =>
      (a.client.kind === "web" ? -1 : b.client.kind === "web" ? 1 : 0) ||
      statusRank[a.client.status] - statusRank[b.client.status] ||
      a.idealY - b.idealY ||
      a.client.label.localeCompare(b.client.label),
  )

  const targetTotalH = fit ? vpH : Math.max(240, curY + BOTTOM_PAD)
  const availClientH = Math.max(40, targetTotalH - TOP_PAD - BOTTOM_PAD - 16)
  const MIN_CLIENT_GAP = fit
    ? Math.min(34, Math.max(14, availClientH / Math.max(1, preClients.length)))
    : 36
  const clientYs: number[] = []
  let nextClientY = TOP_PAD + 10
  for (const pc of preClients) {
    const y = Math.max(nextClientY, pc.idealY)
    clientYs.push(y)
    nextClientY = y + MIN_CLIENT_GAP
  }
  if (fit && clientYs.length > 0) {
    const maxClientY = targetTotalH - BOTTOM_PAD - 8
    if (clientYs[clientYs.length - 1] > maxClientY) {
      clientYs[clientYs.length - 1] = maxClientY
      for (let i = clientYs.length - 2; i >= 0; i--) {
        clientYs[i] = Math.min(clientYs[i], clientYs[i + 1] - MIN_CLIENT_GAP)
      }
      if (clientYs[0] < TOP_PAD + 8) {
        const shift = TOP_PAD + 8 - clientYs[0]
        for (let i = 0; i < clientYs.length; i++) clientYs[i] += shift
      }
    }
  }
  const placedClients: PlacedClient[] = preClients.map((pc, i) => ({
    client: pc.client,
    y: clientYs[i],
    edges: pc.edges,
    hiddenTargets: pc.hiddenTargets,
  }))
  const clientBottom = placedClients.length ? placedClients[placedClients.length - 1].y + 24 : 0
  const totalH = fit ? targetTotalH : Math.max(targetTotalH, clientBottom)

  const spanMs = Math.max(1, data.now - data.since)
  const timeToX = (ts: number) => {
    const clamped = Math.max(data.since, Math.min(data.now, ts))
    return TRACK_X0 + 12 + ((clamped - data.since) / spanMs) * (TRACK_X1 - TRACK_X0 - 20)
  }

  const bundled = new Map<string, BundledEdge>()
  for (const e of data.edges) {
    if (truthFilter && e.truth !== truthFilter) continue
    const fromV = visibleAncestor.get(e.from)
    const toV = visibleAncestor.get(e.to)
    if (fromV == null || toV == null || fromV === toV) continue
    const fromRow = rowById.get(fromV)
    const toRow = rowById.get(toV)
    if (!fromRow || !toRow) continue
    const xBucket = Math.round(timeToX(e.at) / 22)
    const bKey = `${fromV}>${toV}:${e.truth}:${xBucket}`
    const prev = bundled.get(bKey)
    if (!prev) bundled.set(bKey, { edge: e, fromRow, toRow, count: 1 })
    else {
      prev.count++
      if (e.at >= prev.edge.at) prev.edge = e
    }
  }
  const visEdges = [...bundled.values()].sort((a, b) => a.edge.at - b.edge.at)

  const trackW = TRACK_X1 - TRACK_X0
  const tickCount = trackW < 240 ? 2 : trackW < 380 ? 3 : days <= 1 ? 6 : days <= 7 ? 7 : 6
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const ts = data.since + (spanMs * i) / tickCount
    return { ts, x: timeToX(ts), label: i === tickCount ? "now" : fmtAxisTick(ts, days) }
  })

  return {
    rows,
    rowById,
    visEdges,
    placedClients,
    hasClients,
    CLIENT_X,
    BOUNDARY_X,
    totalH,
    STEP_X,
    NODE_X0,
    TRACK_X0,
    TRACK_X1,
    SVG_W,
    timeToX,
    ticks,
    SPUR_STEP,
    metrics,
    mode,
  }
}
