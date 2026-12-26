// Interactive Topos Sheaf view: brings web/src/components/teach/thread-map.svg to life on live Log data.
// Left spine = base space X (Main -> nested rooms as open squares -> artifacts as solid sheets, collapsible).
// Right field = conversation stalks/fibers (turns above/below axis), temporary worker spurs (dashed out, solid return),
// and cross-branch overlap curves styled by multi-valued Omega truth states (incorporated | read | submitted | queued).
import { useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight, RefreshCw, Search, X } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { openThread } from "@/components/explorer/types"
import { SheafDetailBar, type SheafTarget } from "@/components/explorer/SheafDetailBar"
import {
  buildSheafLayout,
  STATE_META,
  trunc,
  TRUTH_META,
  useSheaf,
  type OmegaTruth,
  type SheafClient,
  type SheafMode,
  type SheafState,
  type SheafWorker,
} from "@/components/explorer/sheaf-layout"
import { openModal } from "@/lib/modals"
import { useView } from "@/lib/view"
import { cn } from "@/lib/utils"

type Span = "1" | "7" | "30"

export function SheafView() {
  const [savedSpan, setSpan] = useView<string>("sheaf.days", "1")
  const [savedMode, setMode] = useView<string>("sheaf.mode", "fit")
  const [showAll, setShowAll] = useState(false)
  const [stateFilter, setStateFilter] = useState<SheafState | null>(null)
  const [truthFilter, setTruthFilter] = useState<OmegaTruth | null>(null)
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())
  const [query, setQuery] = useState("")
  const [nonce, setNonce] = useState(0)
  const [hovered, setHovered] = useState<SheafTarget>(null)
  const [pinned, setPinned] = useState<SheafTarget>(null)
  const [viewport, setViewport] = useState<{ w: number; h: number }>({ w: 1120, h: 620 })
  const searchRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)

  const span: Span = savedSpan === "1" || savedSpan === "30" ? savedSpan : "7"
  const mode: SheafMode = savedMode === "scroll" ? "scroll" : "fit"
  const fit = mode === "fit"
  const days = Number(span)
  const { data, loading, failed } = useSheaf(days, nonce)

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      const w = Math.floor(r.width)
      const h = Math.floor(r.height)
      if (w > 40 && h > 40) {
        setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      }
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const toggleCollapse = (id: number) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data])
  const clientById = useMemo(() => new Map<string, SheafClient>((data?.clients ?? []).map((c) => [c.id, c])), [data])

  const foldableRoomIds = useMemo(() => {
    if (!data) return []
    const hasChild = new Set<number>()
    for (const n of data.nodes) {
      if (n.home != null) hasChild.add(n.home)
    }
    return data.nodes.filter((n) => n.home === data.root && hasChild.has(n.id)).map((n) => n.id)
  }, [data])
  const allFolded = foldableRoomIds.length > 0 && foldableRoomIds.every((id) => collapsed.has(id))
  const toggleFoldAll = () => {
    setCollapsed(allFolded ? new Set() : new Set(foldableRoomIds))
  }

  const layout = useMemo(
    () => (data ? buildSheafLayout({ data, byId, query, stateFilter, truthFilter, showAll, collapsed, days, mode, viewport }) : null),
    [data, byId, query, stateFilter, truthFilter, showAll, collapsed, days, mode, viewport],
  )

  const activeTarget = hovered ?? pinned
  const focusNodeId =
    activeTarget?.kind === "node"
      ? activeTarget.id
      : activeTarget?.kind === "worker"
        ? activeTarget.worker.thread
        : null
  const focusEdgeId = activeTarget?.kind === "edge" ? activeTarget.edge.id : null
  const focusWorkerId = activeTarget?.kind === "worker" ? activeTarget.worker.id : null
  const focusClientId = activeTarget?.kind === "client" ? activeTarget.id : null
  const focusedClientTargets = useMemo(() => {
    if (!focusClientId || !layout) return null
    const pc = layout.placedClients.find((c) => c.client.id === focusClientId)
    if (!pc) return null
    return new Set(pc.edges.map((e) => e.targetRow.node.id))
  }, [focusClientId, layout])

  const openWorker = (w: SheafWorker) => {
    openModal({ kind: "sheet", cel: w.cel ? { label: w.cel } : { worker: w.name } })
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col [--sheaf-inc:#c04a22] [--sheaf-read:#475569] [--sheaf-sub:#0284c7] [--sheaf-que:#d97706] [--sheaf-unk:#94a3b8] [--sheaf-teal:#0d6e66] [--sheaf-client:#2b5c8f] [--sheaf-ink:#24303a] [--sheaf-axis:#cbd5e1] dark:[--sheaf-inc:#ea7043] dark:[--sheaf-read:#94a3b8] dark:[--sheaf-sub:#38bdf8] dark:[--sheaf-que:#f59e0b] dark:[--sheaf-unk:#64748b] dark:[--sheaf-teal:#2dd4bf] dark:[--sheaf-client:#60a5fa] dark:[--sheaf-ink:#e2e8f0] dark:[--sheaf-axis:#334155]"
      data-sheaf
    >
      {/* Top control bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            value={span}
            onValueChange={(v) => v && setSpan(v as Span)}
            className="[&_button]:h-7 [&_button]:px-2.5 [&_button]:font-mono [&_button]:text-xs"
            data-sheaf-span
          >
            <ToggleGroupItem value="1">24h</ToggleGroupItem>
            <ToggleGroupItem value="7">7d</ToggleGroupItem>
            <ToggleGroupItem value="30">30d</ToggleGroupItem>
          </ToggleGroup>

          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            value={showAll ? "all" : "active"}
            onValueChange={(v) => v && setShowAll(v === "all")}
            className="[&_button]:h-7 [&_button]:px-2.5 [&_button]:text-xs"
            data-sheaf-scope
          >
            <ToggleGroupItem value="active">Active</ToggleGroupItem>
            <ToggleGroupItem value="all">All{data ? ` (${data.nodes.length})` : ""}</ToggleGroupItem>
          </ToggleGroup>

          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={0}
            value={mode}
            onValueChange={(v) => v && setMode(v as SheafMode)}
            className="[&_button]:h-7 [&_button]:px-2.5 [&_button]:text-xs"
            data-sheaf-mode
          >
            <ToggleGroupItem value="fit">Fit</ToggleGroupItem>
            <ToggleGroupItem value="scroll">Scroll</ToggleGroupItem>
          </ToggleGroup>

          {foldableRoomIds.length > 0 && (
            <button
              type="button"
              onClick={toggleFoldAll}
              className="h-7 cursor-pointer rounded-md border px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              data-sheaf-fold
            >
              {allFolded ? "Unfold" : "Fold"}
            </button>
          )}
        </div>

        <div className="flex flex-1 items-center justify-end gap-1.5 sm:flex-initial">
          <div className="relative flex-1 sm:w-52 sm:flex-initial">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation()
                  if (query) setQuery("")
                  else searchRef.current?.blur()
                }
              }}
              placeholder="Filter rooms or files (/)"
              className="h-7 w-full rounded-md border bg-background pr-7 pl-8 text-xs outline-none placeholder:text-muted-foreground/70 focus:border-foreground/40"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNonce((n) => n + 1)}
            title="Refresh live sheaf"
            aria-label="Refresh live sheaf"
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* Tufte legend & clickable state / Omega truth filters */}
      {data && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b bg-muted/20 px-3 py-1.5 text-[11px] sm:px-5">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">Nodes</span>
            {(["running", "gated", "blocked", "idle", "muted"] as SheafState[]).map((st) => {
              const n = data.counts.states[st]
              if (st === "muted" && !showAll && stateFilter !== "muted") return null
              const on = stateFilter === st
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStateFilter(on ? null : st)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors",
                    on ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <span className={cn("size-2 rounded-full", on ? "bg-background" : STATE_META[st].dot)} />
                  <span>{STATE_META[st].label}</span>
                  <span className="font-mono text-[10px] tabular-nums opacity-75">{n}</span>
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">Ω truth</span>
            {(["incorporated", "read", "submitted", "queued"] as OmegaTruth[]).map((tr) => {
              const n = data.counts.truths[tr]
              const on = truthFilter === tr
              const meta = TRUTH_META[tr]
              return (
                <button
                  key={tr}
                  type="button"
                  title={`${meta.label}: ${meta.desc}`}
                  onClick={() => setTruthFilter(on ? null : tr)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors",
                    on ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <svg width="16" height="8" viewBox="0 0 16 8" className="shrink-0">
                    <line
                      x1="0"
                      y1="4"
                      x2="11"
                      y2="4"
                      stroke={on ? "currentColor" : meta.stroke}
                      strokeWidth="1.75"
                      strokeDasharray={meta.dash}
                    />
                    {meta.capDot ? (
                      <circle cx="13" cy="4" r="2" fill="var(--background)" stroke={on ? "currentColor" : meta.stroke} strokeWidth="1.5" />
                    ) : meta.filledHead ? (
                      <path d="M15.5 4L10 1.2v5.6z" fill={on ? "currentColor" : meta.stroke} />
                    ) : (
                      <path d="M10.5 1.5L14.5 4L10.5 6.5" fill="none" stroke={on ? "currentColor" : meta.stroke} strokeWidth="1.5" />
                    )}
                  </svg>
                  <span>{meta.label}</span>
                  <span className="font-mono text-[10px] tabular-nums opacity-75">{n}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Interactive SVG Sheaf canvas */}
      <div
        ref={canvasRef}
        className={cn(
          "min-h-0 flex-1 bg-background",
          fit ? "overflow-hidden" : "overflow-auto overscroll-contain",
        )}
        data-sheaf-canvas={mode}
      >
        {failed ? (
          <div className="p-8 text-center text-sm text-muted-foreground">Couldn't load live Sheaf data.</div>
        ) : !layout ? (
          <div className="flex flex-col gap-2.5 p-4 sm:p-6">
            <Skeleton className="h-8 w-full rounded-md bg-muted/40" />
            <Skeleton className="h-[420px] w-full rounded-md bg-muted/40" />
          </div>
        ) : layout.rows.length === 0 ? (
          <div className="p-10 text-center text-sm text-muted-foreground">No threads match that filter.</div>
        ) : (
          <div className={cn(fit ? "h-full w-full" : "min-w-[760px] px-2 py-2 sm:px-4")}>
            <svg
              viewBox={`0 0 ${layout.SVG_W} ${layout.totalH}`}
              preserveAspectRatio={fit ? "xMidYMid meet" : undefined}
              className={cn("block select-none", fit ? "h-full w-full" : "h-auto w-full")}
              role="img"
              aria-label="Live Topos Sheaf: base space hierarchy, conversation stalks, worker spurs, and cross-branch truth curves"
              onClick={() => setPinned(null)}
            >
              {/* Time-axis ticks and faint vertical gridlines */}
              <g>
                {layout.ticks.map((tk, i) => (
                  <g key={i}>
                    <line
                      x1={tk.x}
                      y1={layout.metrics.topPad - 2}
                      x2={tk.x}
                      y2={layout.totalH - 6}
                      stroke="currentColor"
                      strokeOpacity={i === layout.ticks.length - 1 ? 0.16 : 0.06}
                      strokeWidth={1}
                    />
                    <text
                      x={tk.x}
                      y={13}
                      textAnchor={i === 0 ? "start" : i === layout.ticks.length - 1 ? "end" : "middle"}
                      className="fill-muted-foreground font-mono text-[9.5px]"
                    >
                      {tk.label}
                    </text>
                  </g>
                ))}
                {layout.hasClients && (
                  <>
                    <text x={8} y={13} className="fill-muted-foreground font-mono text-[9.5px] tracking-wider uppercase">
                      clients
                    </text>
                    <line
                      x1={layout.BOUNDARY_X}
                      y1={layout.metrics.topPad - 2}
                      x2={layout.BOUNDARY_X}
                      y2={layout.totalH - 6}
                      stroke="var(--sheaf-axis)"
                      strokeWidth={1}
                      strokeDasharray="3 4"
                    />
                  </>
                )}
                <text x={layout.NODE_X0 - 6} y={13} className="fill-muted-foreground font-mono text-[9.5px] tracking-wider uppercase">
                  base space X
                </text>
              </g>

              {/* Layer 0b: Boundary clients (Log web / PWA + real scoped MCP grants & provenance) */}
              {layout.hasClients && (
                <g data-sheaf-clients>
                  {layout.placedClients.map((pc) => {
                    const c = pc.client
                    const isWeb = c.kind === "web"
                    const isHistorical = c.status === "historical"
                    const isConnected = c.status === "connected"
                    const isClientFocused = focusClientId === c.id
                    const touchesFocusedNode = focusNodeId != null && pc.edges.some((e) => e.targetRow.node.id === focusNodeId)
                    const anyFocus = focusClientId != null || focusNodeId != null || focusEdgeId != null || focusWorkerId != null
                    const opacity = anyFocus ? (isClientFocused || touchesFocusedNode ? 1 : 0.18) : isHistorical ? 0.62 : 0.96
                    const baseStroke = isWeb ? "var(--sheaf-ink)" : isHistorical ? "var(--sheaf-unk)" : "var(--sheaf-client)"
                    const broadScope = pc.edges.length > 8

                    return (
                      <g
                        key={`client-${c.id}`}
                        data-sheaf-client={c.id}
                        opacity={opacity}
                        className="cursor-pointer transition-opacity duration-150"
                        onMouseEnter={() => setHovered({ kind: "client", id: c.id })}
                        onMouseLeave={() => setHovered((h) => (h?.kind === "client" && h.id === c.id ? null : h))}
                        onClick={(e) => {
                          e.stopPropagation()
                          setPinned((p) => (p?.kind === "client" && p.id === c.id ? null : { kind: "client", id: c.id }))
                        }}
                      >
                        <rect x={2} y={pc.y - 10} width={layout.CLIENT_X + 6} height={20} fill="transparent" />
                        {pc.edges.map((ce) => {
                          const targetOffset = ce.targetRow.node.id === data?.root ? layout.metrics.rootHalf + 2 : layout.metrics.roomHalf + 2.5
                          const targetX = layout.NODE_X0 + Math.min(ce.targetRow.depth, 5) * layout.STEP_X - targetOffset
                          const x1 = layout.CLIENT_X + 5
                          const y1 = pc.y
                          const x2 = targetX
                          const y2 = ce.targetRow.y
                          const cx1 = layout.BOUNDARY_X + 2
                          const cx2 = Math.max(layout.BOUNDARY_X + 4, x2 - 18)
                          const d = `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`
                          const isEdgeHist = ce.edgeKind === "historical"
                          const isEdgeSolid = ce.edgeKind === "web" || ce.edgeKind === "active"
                          const edgeStroke = isEdgeHist ? "var(--sheaf-unk)" : baseStroke
                          const edgeDash = isEdgeSolid ? undefined : isEdgeHist ? "2 3.5" : "4 3"
                          const edgeHighlight = isClientFocused || focusNodeId === ce.targetRow.node.id
                          const edgeOpacity = edgeHighlight
                            ? 0.96
                            : broadScope && !isEdgeSolid
                              ? 0.16
                              : isEdgeSolid
                                ? 0.82
                                : isEdgeHist
                                  ? 0.52
                                  : 0.65
                          return (
                            <g key={`ce-${c.id}-${ce.targetRow.node.id}`}>
                              <path
                                d={d}
                                fill="none"
                                stroke={edgeStroke}
                                strokeWidth={edgeHighlight ? 1.9 : broadScope ? 0.9 : isEdgeSolid ? 1.5 : 1.15}
                                strokeDasharray={edgeDash}
                                strokeOpacity={edgeOpacity}
                              />
                              {(!broadScope || edgeHighlight) &&
                                (isEdgeSolid ? (
                                  <path d={`M ${x2 + 1.5} ${y2} L ${x2 - 4} ${y2 - 2.6} V ${y2 + 2.6} Z`} fill={edgeStroke} fillOpacity={edgeHighlight ? 1 : 0.85} />
                                ) : isEdgeHist ? (
                                  <circle cx={x2 - 1} cy={y2} r={2} fill="var(--background)" stroke={edgeStroke} strokeWidth={1.2} />
                                ) : (
                                  <path d={`M ${x2 - 3.5} ${y2 - 2.4} L ${x2 + 1} ${y2} L ${x2 - 3.5} ${y2 + 2.4}`} fill="none" stroke={edgeStroke} strokeWidth={1.25} />
                                ))}
                            </g>
                          )
                        })}

                        {isWeb ? (
                          <rect
                            x={layout.CLIENT_X - 3.5}
                            y={pc.y - 3.5}
                            width={7}
                            height={7}
                            rx={1.5}
                            fill={baseStroke}
                          />
                        ) : (
                          <circle
                            cx={layout.CLIENT_X}
                            cy={pc.y}
                            r={3.5}
                            fill={isConnected ? baseStroke : "var(--background)"}
                            stroke={baseStroke}
                            strokeWidth={1.6}
                            strokeDasharray={isHistorical ? "2 2" : undefined}
                          />
                        )}

                        <text
                          x={layout.CLIENT_X - 8}
                          y={pc.y + 3}
                          textAnchor="end"
                          fontSize={layout.metrics.compact ? 9.5 : 10.5}
                          className={cn(
                            isWeb ? "font-semibold" : "font-medium",
                            isClientFocused ? "fill-foreground underline" : isHistorical ? "fill-muted-foreground italic" : "fill-foreground/90",
                          )}
                        >
                          {trunc(c.label, layout.metrics.clientMaxChars)}
                        </text>
                      </g>
                    )
                  })}
                </g>
              )}

              {/* Layer 1: Conversation stalk axes & turn ticks */}
              <g>
                {layout.rows.map((r) => {
                  const n = r.node
                  const m = layout.metrics
                  const isFocused = focusNodeId === n.id || Boolean(focusedClientTargets?.has(n.id))
                  const isDimmed =
                    (focusClientId != null && !focusedClientTargets?.has(n.id)) ||
                    (focusNodeId != null &&
                      !isFocused &&
                      !layout.visEdges.some(
                        (ve) =>
                          (ve.fromRow.node.id === focusNodeId && ve.toRow.node.id === n.id) ||
                          (ve.toRow.node.id === focusNodeId && ve.fromRow.node.id === n.id),
                      )) ||
                    (focusEdgeId != null &&
                      !layout.visEdges.some((ve) => ve.edge.id === focusEdgeId && (ve.fromRow.node.id === n.id || ve.toRow.node.id === n.id)))
                  const teal = n.state === "running" || isFocused
                  const muted = n.state === "muted"
                  const opacity = isDimmed ? 0.22 : muted ? 0.45 : 1
                  const bandH = Math.max(m.rowH, 10)

                  return (
                    <g
                      key={`stalk-${n.id}`}
                      opacity={opacity}
                      className="transition-opacity duration-150"
                      onMouseEnter={() => setHovered({ kind: "node", id: n.id })}
                      onMouseLeave={() => setHovered((h) => (h?.kind === "node" && h.id === n.id ? null : h))}
                    >
                      <rect
                        x={layout.TRACK_X0}
                        y={r.y - bandH / 2}
                        width={layout.TRACK_X1 - layout.TRACK_X0}
                        height={bandH}
                        fill="transparent"
                      />
                      {isFocused && (
                        <rect
                          x={layout.hasClients ? layout.BOUNDARY_X + 3 : 3}
                          y={r.y - bandH / 2}
                          width={layout.SVG_W - (layout.hasClients ? layout.BOUNDARY_X + 6 : 6)}
                          height={bandH}
                          rx={m.compact ? 3 : 6}
                          className="fill-muted/50"
                        />
                      )}
                      <line
                        x1={layout.TRACK_X0}
                        y1={r.y}
                        x2={layout.TRACK_X1}
                        y2={r.y}
                        stroke={teal ? "var(--sheaf-teal)" : "var(--sheaf-axis)"}
                        strokeWidth={teal ? (m.compact ? 1.65 : 2.15) : m.ultraDense ? 0.75 : 1.1}
                        strokeDasharray={muted ? "2 4" : undefined}
                      />
                      {n.turns.map((t, idx) => {
                        const x = layout.timeToX(t.at)
                        const len = t.side === "in" ? 3.5 + t.w * 3 : 5 + t.w * 4.5
                        const clampedLen = Math.min(len, Math.max(2.5, layout.TRACK_X1 - x))
                        const ty = t.side === "in" ? r.y - m.tickOffset : r.y + m.tickOffset
                        return (
                          <line
                            key={idx}
                            x1={x}
                            y1={ty}
                            x2={x + clampedLen}
                            y2={ty}
                            stroke={teal ? "var(--sheaf-teal)" : "var(--sheaf-ink)"}
                            strokeOpacity={t.side === "in" ? (teal ? 0.92 : 0.55) : teal ? 0.42 : 0.24}
                            strokeWidth={m.tickStroke}
                            strokeLinecap="butt"
                          />
                        )
                      })}
                    </g>
                  )
                })}
              </g>

              {/* Layer 2: Base space hierarchy stems */}
              <g fill="none" stroke="var(--sheaf-ink)" strokeOpacity={0.22} strokeWidth={layout.metrics.ultraDense ? 0.9 : 1.25}>
                {layout.rows.map((r) => {
                  if (r.node.home == null) return null
                  const parent = layout.rowById.get(r.node.home)
                  if (!parent) return null
                  const x1 = layout.NODE_X0 + Math.min(parent.depth, 5) * layout.STEP_X
                  const x2 = layout.NODE_X0 + Math.min(r.depth, 5) * layout.STEP_X - (layout.metrics.roomHalf + 2)
                  const mx = x1 + (x2 - x1) * 0.55
                  return <path key={`stem-${r.node.id}`} d={`M ${x1} ${parent.y + layout.metrics.roomHalf} C ${x1} ${r.y}, ${mx} ${r.y}, ${x2} ${r.y}`} />
                })}
              </g>

              {/* Layer 3: Temporary worker spurs */}
              <g>
                {layout.rows.map((r) =>
                  r.workers.map((w) => {
                    const m = layout.metrics
                    const running = w.ended == null && (w.status === "running" || w.status === "queued" || w.status === "active")
                    const rawStart = layout.timeToX(w.started)
                    const rawEnd = w.ended != null ? layout.timeToX(w.ended) : layout.TRACK_X1 - 6
                    const minSpan = running ? (m.compact ? 18 : 28) : m.compact ? 26 : 42
                    const xEnd = Math.min(layout.TRACK_X1 - 4, Math.max(rawStart + minSpan, rawEnd))
                    const xStart = Math.max(layout.TRACK_X0 + 6, Math.min(rawStart, xEnd - minSpan))
                    const ySpur = Math.max(m.topPad - 2, r.y - m.spurBaseOffset - w.lane * m.spurStep)
                    const failedW = w.status === "failed" || w.status === "error"
                    const xMid = running ? xEnd - 3 : xStart + (xEnd - xStart) * 0.5
                    const shoulder = m.compact ? 7 : 13
                    const xShoulderL = Math.min(xMid - 3, xStart + shoulder)
                    const xShoulderR = Math.max(xMid + 3, xEnd - shoulder)
                    const isFocused = focusWorkerId === w.id || focusNodeId === r.node.id
                    const isDimmed = (focusNodeId != null || focusEdgeId != null || focusWorkerId != null || focusClientId != null) && !isFocused
                    const color = failedW ? "#dc2626" : "var(--sheaf-teal)"
                    return (
                      <g
                        key={`w-${w.id}`}
                        opacity={isDimmed ? 0.14 : 0.92}
                        className="cursor-pointer transition-opacity duration-150"
                        onMouseEnter={() => setHovered({ kind: "worker", worker: w })}
                        onMouseLeave={() => setHovered((h) => (h?.kind === "worker" && h.worker.id === w.id ? null : h))}
                        onClick={(e) => {
                          e.stopPropagation()
                          openWorker(w)
                        }}
                      >
                        <path
                          d={`M ${xStart} ${r.y} C ${xStart + 5} ${r.y}, ${xStart + 3} ${ySpur}, ${xShoulderL} ${ySpur} H ${xMid}`}
                          fill="none"
                          stroke={color}
                          strokeWidth={m.compact ? 1.15 : 1.5}
                          strokeDasharray="2.5 3"
                        />
                        {!running && (
                          <>
                            <path
                              d={`M ${xMid} ${ySpur} H ${xShoulderR} C ${xEnd - 3} ${ySpur}, ${xEnd - 5} ${r.y}, ${xEnd} ${r.y}`}
                              fill="none"
                              stroke={color}
                              strokeWidth={m.compact ? 1.3 : 1.7}
                            />
                            <circle cx={xEnd} cy={r.y} r={m.spurNodeR * 0.78} fill={color} />
                          </>
                        )}
                        <circle cx={xStart} cy={r.y} r={m.spurNodeR * 0.72} fill="var(--background)" stroke={color} strokeWidth={1.2} />
                        {running && (
                          <circle
                            cx={xMid}
                            cy={ySpur}
                            r={m.spurNodeR * 2}
                            fill="none"
                            stroke={color}
                            strokeOpacity={0.35}
                            strokeWidth={1.2}
                            className="animate-pulse"
                          />
                        )}
                        <circle cx={xMid} cy={ySpur} r={m.spurNodeR} fill="var(--background)" stroke={color} strokeWidth={m.compact ? 1.25 : 1.65} />
                        <path d={`M ${xStart} ${r.y} L ${xMid} ${ySpur} L ${xEnd} ${r.y}`} fill="none" stroke="transparent" strokeWidth={10} />
                      </g>
                    )
                  }),
                )}
              </g>

              {/* Layer 4: Cross-branch overlap curves with Omega multi-valued truth states */}
              <g>
                {layout.visEdges.map(({ edge, fromRow, toRow, count }, idx) => {
                  const m = layout.metrics
                  const meta = TRUTH_META[edge.truth]
                  const xBase = layout.timeToX(edge.at)
                  const x1 = Math.min(layout.TRACK_X1 - 24, xBase)
                  const dx = Math.min(34, Math.max(14, Math.abs(toRow.y - fromRow.y) * 0.14))
                  const x2 = Math.min(layout.TRACK_X1 - 6, x1 + dx)
                  const y1 = fromRow.y
                  const y2 = toRow.y
                  const cx1 = x1 + (x2 - x1) * 0.65
                  const cx2 = x1 + (x2 - x1) * 0.35
                  const d = `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`

                  const incident = focusNodeId != null && (fromRow.node.id === focusNodeId || toRow.node.id === focusNodeId)
                  const exact = focusEdgeId === edge.id
                  const anyFocus = focusNodeId != null || focusEdgeId != null || focusWorkerId != null || focusClientId != null
                  const isOlder = idx < layout.visEdges.length - 36
                  const baseOpacity =
                    edge.truth === "queued" || edge.truth === "submitted"
                      ? 0.92
                      : edge.truth === "incorporated"
                        ? isOlder
                          ? 0.25
                          : 0.7
                        : isOlder
                          ? 0.18
                          : 0.48
                  const opacity = anyFocus ? (exact || incident ? 1 : 0.08) : baseOpacity
                  const baseW = m.compact ? (edge.truth === "incorporated" ? 1.45 : 1.2) : edge.truth === "incorporated" ? 1.8 : 1.5
                  const strokeW = exact || incident ? 2.2 : count > 2 ? baseW + 0.35 : baseW

                  return (
                    <g
                      key={edge.id}
                      opacity={opacity}
                      className="cursor-pointer transition-opacity duration-150"
                      onMouseEnter={() => setHovered({ kind: "edge", edge })}
                      onMouseLeave={() => setHovered((h) => (h?.kind === "edge" && h.edge.id === edge.id ? null : h))}
                      onClick={(e) => {
                        e.stopPropagation()
                        setPinned((p) => (p?.kind === "edge" && p.edge.id === edge.id ? null : { kind: "edge", edge }))
                      }}
                    >
                      <path d={d} fill="none" stroke="var(--background)" strokeWidth={strokeW + m.haloPad} pathLength={100} strokeDasharray="0 12 76 100" />
                      <path d={d} fill="none" stroke={meta.stroke} strokeWidth={strokeW} strokeDasharray={meta.dash} />
                      <circle cx={x1} cy={y1} r={m.compact ? 2.1 : 2.6} fill={meta.stroke} />
                      {meta.capDot ? (
                        <circle cx={x2} cy={y2} r={m.compact ? 2.5 : 3.1} fill="var(--background)" stroke={meta.stroke} strokeWidth={1.5} />
                      ) : meta.filledHead ? (
                        <path
                          d={`M ${x2 + m.arrowLen - 0.5} ${y2} L ${x2 - m.arrowLen} ${y2 - m.arrowHalfH} V ${y2 + m.arrowHalfH} Z`}
                          fill={meta.stroke}
                        />
                      ) : (
                        <path
                          d={`M ${x2 - m.arrowLen} ${y2 - m.arrowHalfH} L ${x2 + 1.5} ${y2} L ${x2 - m.arrowLen} ${y2 + m.arrowHalfH}`}
                          fill="none"
                          stroke={meta.stroke}
                          strokeWidth={1.45}
                        />
                      )}
                      {count > 1 && (exact || incident) && (
                        <text x={(x1 + x2) / 2 + 5} y={(y1 + y2) / 2} className="fill-foreground font-mono text-[9px] font-semibold">
                          ×{count}
                        </text>
                      )}
                      <path d={d} fill="none" stroke="transparent" strokeWidth={10} />
                    </g>
                  )
                })}
              </g>

              {/* Layer 5: Base space nodes */}
              <g>
                {layout.rows.map((r) => {
                  const n = r.node
                  const m = layout.metrics
                  const nx = layout.NODE_X0 + Math.min(r.depth, 5) * layout.STEP_X
                  const isRoot = n.id === data?.root
                  const isFocused = focusNodeId === n.id || Boolean(focusedClientTargets?.has(n.id))
                  const isClientDimmed = focusClientId != null && !focusedClientTargets?.has(n.id)
                  const isRunning = n.state === "running"
                  const isGated = n.state === "gated"
                  const isBlocked = n.state === "blocked"
                  const isMuted = n.state === "muted"
                  const glyphHalf = isRoot ? m.rootHalf : n.room ? m.roomHalf : m.sheetW / 2
                  const labelX = nx + glyphHalf + (m.compact ? 4.5 : 6.5)
                  const charW = m.fontSize * 0.56
                  const maxChars = Math.max(7, Math.floor((layout.TRACK_X0 - labelX - (r.hiddenChildren > 0 ? 22 : 8)) / charW))
                  const strokeColor = isRunning ? "var(--sheaf-teal)" : isGated ? "#d97706" : "var(--sheaf-ink)"
                  const hitH = Math.max(r.rowH, 8)

                  return (
                    <g
                      key={`node-${n.id}`}
                      opacity={isClientDimmed ? 0.25 : isMuted && !isFocused ? 0.52 : 1}
                      onMouseEnter={() => setHovered({ kind: "node", id: n.id })}
                      onMouseLeave={() => setHovered((h) => (h?.kind === "node" && h.id === n.id ? null : h))}
                    >
                      {r.hasChildren && (!m.ultraDense || r.showLabel || isFocused) && (
                        <g
                          className="cursor-pointer"
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleCollapse(n.id)
                          }}
                        >
                          <rect x={nx - glyphHalf - m.chevronSize - 4} y={r.y - hitH / 2} width={m.chevronSize + 4} height={hitH} fill="transparent" />
                          {r.hiddenChildren > 0 ? (
                            <ChevronRight
                              x={nx - glyphHalf - m.chevronSize - 2}
                              y={r.y - m.chevronSize / 2}
                              width={m.chevronSize}
                              height={m.chevronSize}
                              className="text-muted-foreground"
                            />
                          ) : (
                            <ChevronDown
                              x={nx - glyphHalf - m.chevronSize - 2}
                              y={r.y - m.chevronSize / 2}
                              width={m.chevronSize}
                              height={m.chevronSize}
                              className="text-muted-foreground"
                            />
                          )}
                        </g>
                      )}

                      <g
                        className="cursor-pointer"
                        onClick={(e) => {
                          e.stopPropagation()
                          openThread(n.id)
                        }}
                      >
                        <rect
                          x={nx - glyphHalf - 2}
                          y={r.y - hitH / 2}
                          width={Math.max(16, layout.TRACK_X0 - (nx - glyphHalf - 2))}
                          height={hitH}
                          fill="transparent"
                        />

                        {isRunning && (
                          <circle
                            cx={nx}
                            cy={r.y}
                            r={glyphHalf + (m.compact ? 2.8 : 4)}
                            fill="none"
                            stroke="var(--sheaf-teal)"
                            strokeOpacity={0.38}
                            strokeWidth={1.3}
                            className="animate-pulse"
                          />
                        )}

                        {isRoot ? (
                          <>
                            <rect
                              x={nx - m.rootHalf}
                              y={r.y - m.rootHalf}
                              width={m.rootHalf * 2}
                              height={m.rootHalf * 2}
                              fill="var(--background)"
                              stroke={strokeColor}
                              strokeWidth={m.compact ? 1.6 : 2.1}
                            />
                            <rect
                              x={nx - m.rootHalf * 0.42}
                              y={r.y - m.rootHalf * 0.42}
                              width={m.rootHalf * 0.84}
                              height={m.rootHalf * 0.84}
                              fill={strokeColor}
                            />
                          </>
                        ) : n.room ? (
                          <rect
                            x={nx - m.roomHalf}
                            y={r.y - m.roomHalf}
                            width={m.roomHalf * 2}
                            height={m.roomHalf * 2}
                            fill="var(--background)"
                            stroke={strokeColor}
                            strokeWidth={isFocused ? 2 : m.compact ? 1.35 : 1.85}
                          />
                        ) : m.ultraDense ? (
                          <circle
                            cx={nx}
                            cy={r.y}
                            r={Math.max(1.5, m.roomHalf * 0.72)}
                            fill={isMuted ? "var(--background)" : strokeColor}
                            stroke={strokeColor}
                            strokeWidth={1}
                          />
                        ) : (
                          <path
                            d={`M ${nx - m.sheetW / 2} ${r.y - m.sheetH / 2} h ${m.sheetW * 0.6} l ${m.sheetW * 0.4} ${m.sheetW * 0.4} v ${m.sheetH - m.sheetW * 0.4} h ${-m.sheetW} z`}
                            fill={isMuted ? "var(--background)" : strokeColor}
                            stroke={isMuted ? strokeColor : "var(--background)"}
                            strokeWidth={isMuted ? 1.2 : 1.4}
                            paintOrder="stroke"
                          />
                        )}

                        {(isGated || isBlocked) && (
                          <circle
                            cx={nx + glyphHalf + 0.8}
                            cy={r.y - glyphHalf + 0.5}
                            r={m.compact ? 1.8 : 2.8}
                            fill={isGated ? "#f59e0b" : "#0284c7"}
                            stroke="var(--background)"
                            strokeWidth={0.9}
                          />
                        )}

                        {r.showLabel && (
                          <text
                            x={labelX}
                            y={r.y + m.fontSize * 0.34}
                            fontSize={m.fontSize}
                            stroke={m.ultraDense ? "var(--background)" : undefined}
                            strokeWidth={m.ultraDense ? 3 : undefined}
                            strokeLinejoin={m.ultraDense ? "round" : undefined}
                            paintOrder={m.ultraDense ? "stroke" : undefined}
                            className={cn(isRoot || n.room ? "font-semibold" : "font-normal", isFocused ? "fill-foreground underline" : "fill-foreground/90")}
                          >
                            {trunc(n.title, maxChars)}
                          </text>
                        )}

                        {r.hiddenChildren > 0 && (
                          <text
                            x={layout.TRACK_X0 - 5}
                            y={r.y + m.fontSize * 0.34}
                            textAnchor="end"
                            fontSize={Math.max(8.5, m.fontSize - 1)}
                            className="fill-muted-foreground font-mono"
                          >
                            +{r.hiddenChildren}
                          </text>
                        )}
                      </g>
                    </g>
                  )
                })}
              </g>

              {/* Layer 6: Floating focus label when hovering an unlabeled row in ultra-dense fit mode */}
              {layout.metrics.ultraDense && focusNodeId != null && (() => {
                const fr = layout.rowById.get(focusNodeId)
                if (!fr || fr.showLabel) return null
                const m = layout.metrics
                const nx = layout.NODE_X0 + Math.min(fr.depth, 5) * layout.STEP_X
                const labelX = nx + m.roomHalf + 6
                const text = trunc(fr.node.title, 28)
                const boxW = Math.min(layout.TRACK_X0 - labelX + 40, text.length * 6.2 + 12)
                return (
                  <g className="pointer-events-none">
                    <rect
                      x={labelX - 5}
                      y={fr.y - 8}
                      width={boxW}
                      height={16}
                      rx={3}
                      fill="var(--background)"
                      stroke="var(--sheaf-teal)"
                      strokeWidth={1}
                    />
                    <text x={labelX} y={fr.y + 3.2} fontSize={10} className="fill-foreground font-medium">
                      {text}
                    </text>
                  </g>
                )
              })()}
            </svg>
          </div>
        )}
      </div>

      <SheafDetailBar
        activeTarget={activeTarget}
        data={data}
        byId={byId}
        clientById={clientById}
        placedClients={layout?.placedClients}
        visibleRows={layout?.rows.length ?? 0}
        openWorker={openWorker}
      />
    </div>
  )
}
