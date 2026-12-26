// Unified JS AST + Tool/SQL/Sys1 monoidal ASIC dataflow circuit renderer for Codemode.
// Implements a synchronous Sugiyama layered DAG layout with virtual dummy waypoints (guaranteeing zero
// wire-box collisions), 2-pass barycenter crossing minimization, copy spiders (Δ ×k), pure transform chips,
// multi-input join/set-diff gates with distinct input port pins, Chow/branch gates (◇), loop scopes (↻),
// hover-to-trace causal cone highlighting, and click-to-inspect source popovers.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { cn } from "cn"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SqlCompoundBox, SqlScrollBody, sqlNeedsScroll } from "@/components/SqlWiring"
import { CodemodeGwernCard, type GwernAnchor } from "@/components/CodemodeGwernCard"
import { CircuitDepthPlates, LoopDeckEnclosure } from "@/components/CircuitDepthStack"
import {
  BOX_H,
  MorphismBox,
  Terminal,
  cut,
  fmtBytes,
  fmtMs,
  wireWidth,
  type CodemodeSummary,
} from "@/components/CodemodeBox"
import type { DataflowNode, JsDataflowGraph, PureOpClass } from "@/lib/js-dataflow"
import { TERM_Y, layoutCircuit, type PlacedNode } from "@/lib/dataflow-layout"


type ChipStyle = {
  fill: string
  stroke: string
  badgeFill: string
  badgeText: string
  accentStroke?: string
}

const OP_STYLES: Record<PureOpClass, ChipStyle> = {
  regex: {
    fill: "fill-sky-500/[0.06] dark:fill-sky-400/[0.08]",
    stroke: "stroke-sky-600/45 dark:stroke-sky-400/45",
    badgeFill: "fill-sky-500/16",
    badgeText: "fill-sky-700 dark:fill-sky-300",
  },
  map: {
    fill: "fill-indigo-500/[0.05] dark:fill-indigo-400/[0.08]",
    stroke: "stroke-indigo-600/40 dark:stroke-indigo-400/45",
    badgeFill: "fill-indigo-500/15",
    badgeText: "fill-indigo-700 dark:fill-indigo-300",
  },
  filter: {
    fill: "fill-amber-500/[0.06] dark:fill-amber-400/[0.08]",
    stroke: "stroke-amber-600/45 dark:stroke-amber-400/50",
    badgeFill: "fill-amber-500/18",
    badgeText: "fill-amber-700 dark:fill-amber-300",
  },
  reduce: {
    fill: "fill-teal-500/[0.06] dark:fill-teal-400/[0.08]",
    stroke: "stroke-teal-600/45 dark:stroke-teal-400/50",
    badgeFill: "fill-teal-500/18",
    badgeText: "fill-teal-700 dark:fill-teal-300",
  },
  slice: {
    fill: "fill-foreground/[0.03] dark:fill-white/[0.04]",
    stroke: "stroke-foreground/28",
    badgeFill: "fill-foreground/10",
    badgeText: "fill-foreground/75",
  },
  sort: {
    fill: "fill-violet-500/[0.06] dark:fill-violet-400/[0.08]",
    stroke: "stroke-violet-600/45 dark:stroke-violet-400/50",
    badgeFill: "fill-violet-500/18",
    badgeText: "fill-violet-700 dark:fill-violet-300",
  },
  parse: {
    fill: "fill-foreground/[0.03] dark:fill-white/[0.04]",
    stroke: "stroke-foreground/28",
    badgeFill: "fill-foreground/10",
    badgeText: "fill-foreground/75",
  },
  fn: {
    fill: "fill-emerald-500/[0.05] dark:fill-emerald-400/[0.07]",
    stroke: "stroke-emerald-600/40 dark:stroke-emerald-400/45",
    badgeFill: "fill-emerald-500/16",
    badgeText: "fill-emerald-700 dark:fill-emerald-300",
  },
  diff: {
    fill: "fill-amber-500/[0.08] dark:fill-amber-400/[0.11]",
    stroke: "stroke-amber-600/60 dark:stroke-amber-400/60",
    badgeFill: "fill-amber-500/22",
    badgeText: "fill-amber-800 dark:fill-amber-200",
  },
  intersect: {
    fill: "fill-cyan-500/[0.08] dark:fill-cyan-400/[0.11]",
    stroke: "stroke-cyan-600/60 dark:stroke-cyan-400/60",
    badgeFill: "fill-cyan-500/22",
    badgeText: "fill-cyan-800 dark:fill-cyan-200",
  },
  join: {
    fill: "fill-indigo-500/[0.08] dark:fill-indigo-400/[0.11]",
    stroke: "stroke-indigo-600/55 dark:stroke-indigo-400/60",
    badgeFill: "fill-indigo-500/20",
    badgeText: "fill-indigo-700 dark:fill-indigo-300",
  },
  chow: {
    fill: "fill-amber-500/[0.10] dark:fill-amber-400/[0.13]",
    stroke: "stroke-amber-600/70 dark:stroke-amber-400/70",
    badgeFill: "fill-amber-500/25",
    badgeText: "fill-amber-800 dark:fill-amber-200",
  },
  branch: {
    fill: "fill-amber-500/[0.07] dark:fill-amber-400/[0.09]",
    stroke: "stroke-amber-600/55 dark:stroke-amber-400/55",
    badgeFill: "fill-amber-500/20",
    badgeText: "fill-amber-700 dark:fill-amber-300",
  },
  loop: {
    fill: "fill-violet-500/[0.07] dark:fill-violet-400/[0.10]",
    stroke: "stroke-violet-600/55 dark:stroke-violet-400/55",
    badgeFill: "fill-violet-500/20",
    badgeText: "fill-violet-700 dark:fill-violet-300",
  },
  scatter: {
    fill: "fill-emerald-500/[0.08] dark:fill-emerald-400/[0.11]",
    stroke: "stroke-emerald-600/55 dark:stroke-emerald-400/60",
    badgeFill: "fill-emerald-500/20",
    badgeText: "fill-emerald-700 dark:fill-emerald-300",
  },
  gather: {
    fill: "fill-teal-500/[0.08] dark:fill-teal-400/[0.11]",
    stroke: "stroke-teal-600/55 dark:stroke-teal-400/60",
    badgeFill: "fill-teal-500/20",
    badgeText: "fill-teal-700 dark:fill-teal-300",
  },
  bundle: {
    fill: "fill-emerald-500/[0.05] dark:fill-emerald-400/[0.08]",
    stroke: "stroke-emerald-600/45 dark:stroke-emerald-400/50",
    badgeFill: "fill-emerald-500/18",
    badgeText: "fill-emerald-700 dark:fill-emerald-300",
  },
  expr: {
    fill: "fill-foreground/[0.03] dark:fill-white/[0.04]",
    stroke: "stroke-foreground/26",
    badgeFill: "fill-foreground/10",
    badgeText: "fill-foreground/75",
  },
}

// ============================================================================
// Pure / Join / Gate / Loop Chip Component + Source Popover
// ============================================================================

function PureNodePopover({
  node,
  inputs,
  outputs,
  children,
}: {
  node: DataflowNode
  inputs: string[]
  outputs: string[]
  children: React.ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] text-xs" align="start">
        <div className="flex items-center gap-1.5 pb-1">
          <span className="inline-flex h-5 min-w-5 items-center justify-center rounded bg-muted px-1 font-mono text-[11px] font-semibold">
            {node.sym}
          </span>
          <span className="font-mono font-semibold">{node.varName || node.opLabel}</span>
          <span className="rounded bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">{node.opLabel}</span>
          <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">L{node.line} · 0 ms</span>
        </div>
        {(inputs.length > 0 || outputs.length > 0) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5 border-b border-border/50 pb-1.5 font-mono text-[10px] text-muted-foreground">
            {inputs.length > 0 && <span>in: <span className="text-foreground">{inputs.join(", ")}</span></span>}
            {outputs.length > 0 && <span>→ <span className="text-foreground">{outputs.join(", ")}</span></span>}
          </div>
        )}
        <pre className="max-h-44 overflow-auto rounded bg-muted/60 p-1.5 font-mono text-[10.5px] whitespace-pre-wrap break-all text-foreground/85">
          {node.source}
        </pre>
      </PopoverContent>
    </Popover>
  )
}

function PureChip({
  placed,
  inputs,
  outputs,
  dimmed,
  highlighted,
  live,
  enclosedInDeck,
  suppressTitle,
  onHover,
  onSelect,
}: {
  placed: PlacedNode
  inputs: string[]
  outputs: string[]
  dimmed: boolean
  highlighted: boolean
  live?: boolean
  enclosedInDeck?: boolean
  suppressTitle?: boolean
  onHover: (over: boolean, el?: SVGGElement | null) => void
  onSelect?: (node: DataflowNode, iterIndex?: number) => void
}) {
  const { node, inPorts } = placed
  const x = placed.x
  const y = placed.y + placed.padT
  const w = placed.w - placed.padR
  const h = placed.h - placed.padT
  const st = OP_STYLES[node.opClass] ?? OP_STYLES.expr
  const isGate = node.kind === "gate"
  const isJoin = node.kind === "join"
  const isLoop = node.kind === "loop"
  const lp = node.loopProgress
  const loopActive = isLoop && (!!live || (lp?.running ?? 0) > 0)
  const standaloneDepth = isLoop && !enclosedInDeck && placed.padT > 0 ? (node.stackDepth ?? 0) : 0
  const title = node.varName || node.opLabel
  const loopTag = lp
    ? lp.running > 0
      ? `${lp.done}/${lp.total}`
      : lp.ratePerSec
        ? `×${lp.total} · ${lp.ratePerSec}/s`
        : `×${lp.total}`
    : ""
  const rightTag = loopTag || (node.varName ? node.opLabel : "")
  const badgeW = Math.max(17, node.sym.length * 6.0 + 7)
  const rightBudget = Math.max(6, Math.min(18, Math.floor((w - badgeW - title.length * 5.8 - 14) / 4.7)))
  const shortRight = rightTag ? cut(rightTag, rightBudget) : ""
  const rightW = shortRight ? shortRight.length * 4.7 + 6 : 0
  const titleBudget = Math.max(6, Math.floor((w - badgeW - rightW - 12) / 5.7))
  const detBudget = Math.max(8, Math.floor((w - 14) / 5.2))
  const tip = `${title} · ${node.opLabel}${node.detail ? ` · ${node.detail}` : ""} (L${node.line})`

  const chipEl = (
    <g
      role="button"
      tabIndex={0}
      aria-label={tip}
      style={{ opacity: dimmed ? 0.28 : 1, transition: "opacity 140ms ease" }}
      onMouseEnter={(e) => onHover(true, e.currentTarget)}
      onMouseLeave={() => onHover(false)}
      onClick={
        onSelect
          ? (e) => {
              e.stopPropagation()
              onSelect(node)
            }
          : undefined
      }
      onKeyDown={
        onSelect
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                onSelect(node)
              }
            }
          : undefined
      }
      className="group cursor-pointer outline-none"
    >
      {!suppressTitle && <title>{tip}</title>}
      {standaloneDepth >= 2 && (
        <CircuitDepthPlates
          x={x}
          y={y}
          w={w}
          h={h}
          rx={5}
          count={standaloneDepth}
          variant="loop"
          mode="sequential"
          doneCount={lp?.done}
          running={loopActive}
          highlighted={highlighted}
          onSelectIteration={onSelect ? (k) => onSelect(node, k) : undefined}
        />
      )}
      {standaloneDepth >= 2 && <rect x={x + 0.75} y={y + 0.75} width={w - 1.5} height={h - 1.5} rx={5} className="fill-background" />}
      <rect
        x={x + 0.75}
        y={y + 0.75}
        width={w - 1.5}
        height={h - 1.5}
        rx={isGate ? 9 : isJoin ? 6 : 5}
        className={cn(
          st.fill,
          highlighted ? "stroke-cyan-500 dark:stroke-cyan-400" : st.stroke,
          node.kind === "loop" && (live || highlighted) && "cm-loop-flow",
          "transition-colors group-hover:fill-muted/80",
        )}
        strokeWidth={highlighted ? 1.85 : isJoin || isGate ? 1.3 : 1.0}
        strokeDasharray={node.kind === "loop" ? "4 2.5" : undefined}
      />
      {/* Distinct top input port pins on multi-input join / diff / gate nodes */}
      {(isJoin || isGate) &&
        inPorts.length >= 2 &&
        inPorts.map((pt, i) => (
          <circle key={i} cx={pt.x} cy={y + 0.75} r={2.2} className="fill-background stroke-amber-600/80 dark:stroke-amber-400/80" strokeWidth={1.1} />
        ))}
      {/* Left algebraic symbol badge */}
      <rect x={x + 4.5} y={y + 4.5} width={badgeW} height={14.5} rx={3.5} className={st.badgeFill} />
      <text
        x={x + 4.5 + badgeW / 2}
        y={y + 14.5}
        textAnchor="middle"
        fontSize={node.sym.length > 2 ? 8.2 : 9.8}
        fontWeight={700}
        className={cn("font-mono", st.badgeText)}
      >
        {node.sym}
      </text>
      {/* Variable name */}
      <text x={x + 8.5 + badgeW} y={y + 14.5} fill="currentColor" fontSize={10.2} fontWeight={600} className="font-mono">
        {cut(title, titleBudget)}
      </text>
      {/* Right op chain tag (or live loop iteration progress) */}
      {shortRight && (
        <text
          x={x + w - 6}
          y={y + 14}
          textAnchor="end"
          fill="currentColor"
          fillOpacity={loopTag ? 0.85 : 0.55}
          fontSize={8.2}
          fontWeight={loopTag ? 600 : 400}
          className={cn("font-mono tabular-nums", loopActive && "fill-emerald-600 dark:fill-emerald-400")}
        >
          {shortRight}
        </text>
      )}
      {/* Bottom detail line (regex pattern, set-diff expression, slice range, predicate) */}
      <text x={x + 6} y={y + h - (lp ? 8.5 : 6.5)} fill="currentColor" fillOpacity={0.62} fontSize={8.8} className="font-mono">
        {cut(node.detail || "—", detBudget)}
      </text>
      {/* Living loop progress bar + animated loopback feedback arc */}
      {isLoop && lp && lp.total > 0 && (
        <g>
          <rect x={x + 5} y={y + h - 4.2} width={Math.max(8, w - 10)} height={2.5} rx={1.25} fill="currentColor" fillOpacity={0.1} />
          <rect
            x={x + 5}
            y={y + h - 4.2}
            width={Math.max(4, (w - 10) * Math.min(1, lp.done / Math.max(1, lp.total)))}
            height={2.5}
            rx={1.25}
            className={cn(
              lp.err > 0 ? "fill-amber-500" : "fill-emerald-500 dark:fill-emerald-400",
              loopActive && "cm-stream-bar",
            )}
            style={{ transition: "width 220ms ease" }}
          />
        </g>
      )}
      {isLoop && !enclosedInDeck && (loopActive || highlighted || (lp && lp.total > 1)) && (
        <path
          d={`M${x + w - 1} ${y + h - 8} C${x + w + 10} ${y + h - 8} ${x + w + 10} ${y + 8} ${x + w - 1} ${y + 8}`}
          fill="none"
          strokeWidth={loopActive || highlighted ? 1.55 : 1.15}
          strokeDasharray="3.5 3"
          className={cn(
            loopActive ? "stroke-emerald-500 dark:stroke-emerald-400 cm-loop-flow" : highlighted ? "stroke-cyan-500 cm-loop-flow" : "stroke-indigo-500/55 dark:stroke-indigo-400/55",
          )}
        />
      )}
    </g>
  )

  return onSelect ? chipEl : <PureNodePopover node={node} inputs={inputs} outputs={outputs}>{chipEl}</PureNodePopover>
}

// ============================================================================
// Main AST Dataflow Circuit Component
// ============================================================================

export function AstDataflowDiagram({
  graph,
  summary,
  width,
  axisSpan,
  spacious = false,
  zoom = 1,
  externalHoveredId,
  onHoverNode,
  onSelectNode,
  onSelectReturn,
}: {
  graph: JsDataflowGraph
  summary?: CodemodeSummary
  width: number
  axisSpan: number
  spacious?: boolean
  zoom?: number
  externalHoveredId?: string | null
  onHoverNode?: (id: string | null) => void
  onSelectNode?: (node: DataflowNode, iterIndex?: number) => void
  onSelectReturn?: () => void
}) {
  const [localHoveredId, setLocalHoveredId] = useState<string | null>(null)
  const hoveredId = externalHoveredId !== undefined ? externalHoveredId : localHoveredId
  const setHover = (id: string | null) => {
    setLocalHoveredId(id)
    onHoverNode?.(id)
  }
  const [fitView, setFitView] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Gwern-style ephemeral hover preview state (desktop inline diagram only; click hardens into full CodemodeModal)
  const gwernEnabled = !spacious && !!onSelectNode
  const [gwernAnchor, setGwernAnchor] = useState<GwernAnchor | null>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearGwernTimers = () => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => () => clearGwernTimers(), [])

  // Keep live streaming data inside an open Gwern card fresh whenever graph updates
  const liveGwernAnchor = useMemo(() => {
    if (!gwernAnchor) return null
    const fresh = graph.nodes.find((n) => n.id === gwernAnchor.node.id)
    return fresh ? { ...gwernAnchor, node: fresh } : null
  }, [gwernAnchor, graph.nodes])

  const handleNodeHover = (node: DataflowNode, over: boolean, el?: SVGGElement | null) => {
    setHover(over ? node.id : null)
    if (!gwernEnabled) return
    if (over && el) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      if (openTimerRef.current) clearTimeout(openTimerRef.current)
      const rect = el.getBoundingClientRect()
      const snap = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
      const delay = gwernAnchor ? 40 : 135
      openTimerRef.current = setTimeout(() => {
        setGwernAnchor({ node, rect: snap })
      }, delay)
    } else if (!over) {
      if (openTimerRef.current) {
        clearTimeout(openTimerRef.current)
        openTimerRef.current = null
      }
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
      closeTimerRef.current = setTimeout(() => {
        setGwernAnchor(null)
      }, 190)
    }
  }

  const handleCardEnter = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  const handleCardLeave = () => {
    clearGwernTimers()
    closeTimerRef.current = setTimeout(() => {
      setGwernAnchor(null)
      setHover(null)
    }, 140)
  }

  const handleSelectAndHarden = (node: DataflowNode, iterIndex?: number) => {
    clearGwernTimers()
    setGwernAnchor(null)
    onSelectNode?.(node, iterIndex)
  }

  // Track which nodes are actively executing for live animated dataflow pulses
  const runningIds = useMemo(() => {
    const s = new Set<string>()
    for (const n of graph.nodes) {
      if (n.call?.status === "running" || (n.call?.sys1Fanout && n.call.sys1Fanout.runningCount > 0)) {
        s.add(n.id)
      }
    }
    return s
  }, [graph.nodes])

  const layout = useMemo(
    () => (width > 0 ? layoutCircuit(graph, width, summary, spacious) : undefined),
    [graph, width, summary, spacious],
  )

  // Center initial scroll position on narrow viewports so the core circuit starts in view
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !layout?.needsScroll || fitView) return
    const target = Math.max(0, Math.round((layout.wd - width) / 2))
    el.scrollLeft = target
  }, [layout?.wd, layout?.needsScroll, width, fitView])

  // Precompute upstream + downstream causal cone for hover-to-trace highlighting
  const activeSet = useMemo(() => {
    if (!hoveredId) return null
    const set = new Set<string>([hoveredId])
    const up = new Map<string, string[]>()
    const down = new Map<string, string[]>()
    for (const e of graph.edges) {
      ;(up.get(e.to) ?? (up.set(e.to, []), up.get(e.to)!)).push(e.from)
      ;(down.get(e.from) ?? (down.set(e.from, []), down.get(e.from)!)).push(e.to)
    }
    const qUp = [hoveredId]
    while (qUp.length) {
      const cur = qUp.pop()!
      for (const p of up.get(cur) ?? []) {
        if (!set.has(p)) {
          set.add(p)
          qUp.push(p)
        }
      }
    }
    const qDown = [hoveredId]
    while (qDown.length) {
      const cur = qDown.pop()!
      for (const c of down.get(cur) ?? []) {
        if (!set.has(c)) {
          set.add(c)
          qDown.push(c)
        }
      }
    }
    return set
  }, [hoveredId, graph.edges])

  // Input/output name summaries for click-to-inspect popovers
  const ioMeta = useMemo(() => {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]))
    const ins = new Map<string, string[]>()
    const outs = new Map<string, string[]>()
    for (const e of graph.edges) {
      const fn = byId.get(e.from)
      const tn = byId.get(e.to)
      if (!fn || !tn) continue
      const inName = e.label || fn.varName || fn.opLabel
      const outName = tn.varName || tn.opLabel
      ;(ins.get(e.to) ?? (ins.set(e.to, []), ins.get(e.to)!)).push(inName)
      ;(outs.get(e.from) ?? (outs.set(e.from, []), outs.get(e.from)!)).push(outName)
    }
    for (const r of graph.returns) {
      ;(outs.get(r.from) ?? (outs.set(r.from, []), outs.get(r.from)!)).push(r.key ? `return.${r.key}` : "return")
    }
    return { ins, outs }
  }, [graph])

  if (!layout) return null

  const retKeysPart = graph.returnKeys.length > 1 ? `{${graph.returnKeys.length} keys}` : ""
  const retLabel = summary?.live
    ? "running…"
    : ["return", retKeysPart, summary?.inBytes ? fmtBytes(summary.inBytes) : ""].filter(Boolean).join(" · ")

  const scrollSql = layout.placedNodes.filter((p) => {
    const plan = p.node.call?.sqlPlan ?? p.node.sqlPlan
    return !!plan && p.h - p.padT > BOX_H + 10 && sqlNeedsScroll(plan, p.w - p.padR)
  })
  const enclosedLoopSet = new Set(layout.placedLoops.map((lp) => lp.loopNode.id))

  const baseScale = layout.needsScroll && fitView && width > 0 ? Math.min(1, width / layout.wd) : 1
  const effScale = baseScale * zoom
  const dispW = Math.round(layout.wd * effScale)
  const dispH = Math.round(layout.height * effScale)
  const needsPan = dispW > width + 2
  const topLabel = layout.topParallelMark ? `script · ${layout.topParallelMark}` : "script"

  return (
    <div className="relative w-full min-w-0">
      {layout.needsScroll && zoom === 1 && (
        <div className="mb-0.5 flex items-center justify-end gap-1.5 font-mono text-[9px] text-muted-foreground/70">
          {!fitView && <span>↔ pan</span>}
          <button
            type="button"
            onClick={() => setFitView((v) => !v)}
            className="rounded border border-border/60 bg-background/80 px-1.5 py-px text-muted-foreground transition-colors hover:text-foreground"
          >
            {fitView ? "1:1 pan" : "fit"}
          </button>
        </div>
      )}
      <div
        ref={scrollRef}
        className={cn("w-full min-w-0", needsPan ? "overflow-x-auto pb-1" : "flex justify-center")}
      >
        <div className="relative" style={{ width: dispW, height: dispH }}>
        <svg
          width={dispW}
          height={dispH}
          viewBox={`0 0 ${layout.wd} ${layout.height}`}
          className="block overflow-visible"
          role="img"
          aria-label={`JS dataflow circuit: ${graph.nodes.length} nodes, ${graph.pureNodeCount} pure ops, ${graph.joinCount} joins`}
        >
          {/* 3D Stacked Loop Deck Enclosures (behind wires & nodes so depth layers frame the loop body) */}
          {layout.placedLoops.map((deck) => {
            const info = deck.loopNode.loopInfo!
            const lp = deck.loopNode.loopProgress
            const deckHot = activeSet !== null && deck.memberIds.some((id) => activeSet.has(id))
            const deckDim = activeSet !== null && !deckHot
            const deckRunning = !!summary?.live && (lp?.running ?? 0) > 0
            return (
              <LoopDeckEnclosure
                key={`deck_${deck.loopNode.id}`}
                x={deck.x}
                y={deck.y}
                w={deck.w}
                h={deck.h}
                iterations={info.iterations}
                exact={info.exact}
                done={lp?.done}
                running={deckRunning}
                isRefinement={info.isRefinement}
                feedbackLabel={info.feedbackLabel}
                dimmed={deckDim}
                highlighted={deckHot}
                slices={info.slices}
                onSelectIteration={onSelectNode ? (k) => handleSelectAndHarden(deck.loopNode, k) : undefined}
              />
            )
          })}

          {/* Routed signal traces + live/causal animated dataflow pulses */}
          <g fill="none" strokeLinecap="round">
            {layout.wires.map((w) => {
              const hot =
                activeSet !== null &&
                ((w.from !== "SCRIPT" && activeSet.has(w.from) && (w.to === "RETURN" || activeSet.has(w.to))) ||
                  (w.from === "SCRIPT" && activeSet.has(w.to)))
              const dim = activeSet !== null && !hot
              const activeFlow =
                summary?.live === true &&
                (runningIds.has(w.from) || runningIds.has(w.to) || (w.from === "SCRIPT" && runningIds.size > 0))
              const fastFlow = activeFlow && (w.emerald || w.strokeW >= 2.1)
              return (
                <g key={w.id}>
                  <path
                    d={w.d}
                    stroke="currentColor"
                    className={cn(
                      "transition-opacity duration-150",
                      hot
                        ? "text-cyan-600 dark:text-cyan-400"
                        : activeFlow || w.emerald
                          ? "text-emerald-500"
                          : w.refinement
                            ? "text-indigo-600 dark:text-indigo-400"
                            : w.kind === "control"
                              ? "text-amber-600 dark:text-amber-400"
                              : undefined,
                    )}
                    strokeOpacity={dim ? 0.12 : hot ? 0.85 : activeFlow ? 0.55 : w.refinement ? 0.78 : w.kind === "effect" ? 0.24 : w.emerald ? 0.72 : 0.42}
                    strokeWidth={hot ? Math.max(1.9, w.strokeW + 0.5) : w.strokeW}
                    strokeDasharray={w.dashed ? "3 3" : undefined}
                  />
                  {(activeFlow || hot) && (
                    <path
                      d={w.d}
                      stroke="currentColor"
                      className={cn(
                        hot ? "text-cyan-500 dark:text-cyan-300 cm-wire-flow" : "text-emerald-500 dark:text-emerald-300",
                        !hot && (fastFlow ? "cm-wire-flow-fast" : "cm-wire-flow"),
                      )}
                      strokeOpacity={hot ? 0.95 : 0.9}
                      strokeWidth={Math.max(1.6, w.strokeW + 0.35)}
                    />
                  )}
                </g>
              )
            })}
          </g>

          {/* Copy spiders (Δ ×k) & output variable tags right below source nodes */}
          <g>
            {layout.placedNodes.map((p) => {
              const deg = graph.outDegree[p.node.id] ?? 0
              const cxNode = p.x + (p.w - p.padR) / 2
              const botY = p.y + p.h
              const dim = activeSet !== null && !activeSet.has(p.node.id)
              if (p.spiderY !== undefined && deg >= 2) {
                const tag = p.node.varName ? `${p.node.varName} · Δ×${deg}` : `Δ×${deg}`
                return (
                  <g key={`sp_${p.node.id}`} style={{ opacity: dim ? 0.2 : 1, transition: "opacity 140ms ease" }}>
                    <line
                      x1={cxNode}
                      y1={botY}
                      x2={cxNode}
                      y2={p.spiderY}
                      stroke="currentColor"
                      strokeOpacity={0.5}
                      strokeWidth={wireWidth(p.node.call?.outputBytes)}
                    />
                    <circle cx={cxNode} cy={p.spiderY} r={3.3} className="fill-foreground/85" />
                    <text
                      x={cxNode + 6.5}
                      y={p.spiderY + 2.8}
                      fill="currentColor"
                      fillOpacity={0.72}
                      fontSize={8.2}
                      fontWeight={600}
                      className="font-mono"
                    >
                      {tag}
                    </text>
                  </g>
                )
              }
              // Single-wire variable tag right below tool boxes so the binding name (ver, readme, brief) is visible
              if (p.node.kind === "tool" && p.node.varName && deg === 1) {
                return (
                  <text
                    key={`vt_${p.node.id}`}
                    x={cxNode + 5.5}
                    y={botY + 10.5}
                    fill="currentColor"
                    fillOpacity={dim ? 0.16 : 0.55}
                    fontSize={8}
                    className="font-mono"
                  >
                    {p.node.varName}
                  </text>
                )
              }
              return null
            })}
          </g>

          {/* Sparse wire labels (control branch T/F or renamed return keys) */}
          <g>
            {layout.wires.map((w) => {
              if (!w.label || w.lx === undefined || w.ly === undefined) return null
              const dim = activeSet !== null && !activeSet.has(w.from) && !activeSet.has(w.to)
              const pw = Math.max(12, w.label.length * 5.0 + 6)
              return (
                <g key={`lbl_${w.id}`} style={{ opacity: dim ? 0.16 : 1 }}>
                  <rect
                    x={w.lx - pw / 2}
                    y={w.ly - 5.5}
                    width={pw}
                    height={11}
                    rx={w.refinement ? 5.5 : 3}
                    className={cn("fill-background/95", w.refinement ? "stroke-indigo-500/65 dark:stroke-indigo-400/65" : "stroke-border/70")}
                    strokeWidth={0.75}
                  />
                  <text
                    x={w.lx}
                    y={w.ly + 2.8}
                    textAnchor="middle"
                    fill="currentColor"
                    fillOpacity={w.refinement ? 0.92 : 0.78}
                    fontSize={7.8}
                    fontWeight={w.kind === "control" || w.refinement ? 700 : 500}
                    className={cn(
                      "font-mono",
                      w.refinement
                        ? "fill-indigo-700 dark:fill-indigo-300"
                        : w.kind === "control" && "fill-amber-700 dark:fill-amber-300",
                    )}
                  >
                    {w.label}
                  </text>
                </g>
              )
            })}
          </g>

          {/* Terminals + global latency scale indicator */}
          <Terminal x={layout.cx} y={TERM_Y} label={topLabel} top />
          {axisSpan > 1 && (
            <text
              x={layout.wd - 4}
              y={TERM_Y - 8}
              textAnchor="end"
              fill="currentColor"
              fillOpacity={0.42}
              fontSize={8.5}
              className="font-mono tabular-nums"
            >
              bar / {fmtMs(axisSpan)}
            </text>
          )}
          <Terminal
            x={layout.cx}
            y={layout.retY}
            label={retLabel}
            emerald={!summary?.live && !!summary?.inBytes}
            onClick={onSelectReturn}
          />

          {/* Nodes: Tool / SQL / Sys1 boxes + Pure JS / Join / Gate / Loop chips */}
          {layout.placedNodes.map((p) => {
            const dim = activeSet !== null && !activeSet.has(p.node.id)
            const hot = hoveredId === p.node.id
            if (p.node.kind === "tool" && p.node.call) {
              const effectiveCall =
                p.node.sqlPlan && !p.node.call.sqlPlan ? { ...p.node.call, sqlPlan: p.node.sqlPlan } : p.node.call
              return (
                <MorphismBox
                  key={p.node.id}
                  call={effectiveCall}
                  x={p.x}
                  y={p.y + p.padT}
                  w={p.w - p.padR}
                  h={p.h - p.padT}
                  axisSpan={axisSpan}
                  batchCount={p.node.batchCount}
                  batchBytes={p.node.batchBytes}
                  batchMs={p.node.batchMs}
                  batchCalls={p.node.batchCalls}
                  stackCount={p.node.stackDepth}
                  stackMode={p.node.stackMode}
                  dimmed={dim}
                  highlighted={hot}
                  suppressTitle={gwernEnabled}
                  allowScrollOverlay={effScale === 1}
                  onHover={(over, el) => handleNodeHover(p.node, over, el)}
                  onSelect={onSelectNode ? () => handleSelectAndHarden(p.node) : undefined}
                  onSelectIteration={onSelectNode ? (k) => handleSelectAndHarden(p.node, k) : undefined}
                />
              )
            }
            if (p.node.sqlPlan && p.h - p.padT > BOX_H + 10) {
              const title = p.node.varName ? `${p.node.varName} = ${p.node.opLabel}` : p.node.opLabel
              const meta = p.node.detail ? `${p.node.detail} · ast` : `${p.node.sqlPlan.engine} · ast`
              return (
                <g
                  key={p.node.id}
                  style={{ opacity: dim ? 0.3 : 1, transition: "opacity 140ms ease" }}
                  onMouseEnter={(e) => handleNodeHover(p.node, true, e.currentTarget)}
                  onMouseLeave={() => handleNodeHover(p.node, false)}
                >
                  <SqlCompoundBox
                    plan={p.node.sqlPlan}
                    x={p.x}
                    y={p.y + p.padT}
                    w={p.w - p.padR}
                    h={p.h - p.padT}
                    title={title}
                    meta={meta}
                    barFrac={0}
                    bad={false}
                    running={!!summary?.live}
                    scrollOverlay={effScale === 1 && sqlNeedsScroll(p.node.sqlPlan, p.w - p.padR)}
                    onHeaderPopover={(hdr) => (
                      <g
                        onClick={
                          onSelectNode
                            ? (e) => {
                                e.stopPropagation()
                                handleSelectAndHarden(p.node)
                              }
                            : undefined
                        }
                      >
                        {hdr}
                      </g>
                    )}
                  />
                </g>
              )
            }
            return (
              <PureChip
                key={p.node.id}
                placed={p}
                inputs={ioMeta.ins.get(p.node.id) ?? []}
                outputs={ioMeta.outs.get(p.node.id) ?? []}
                dimmed={dim}
                highlighted={hot}
                live={summary?.live}
                enclosedInDeck={enclosedLoopSet.has(p.node.id)}
                suppressTitle={gwernEnabled}
                onHover={(over, el) => handleNodeHover(p.node, over, el)}
                onSelect={onSelectNode ? handleSelectAndHarden : undefined}
              />
            )
          })}
        </svg>

        {/* Scroll overlays for wide nested SQL DAGs */}
        {effScale === 1 && scrollSql.map((p) => (
          <SqlScrollBody key={`scroll-${p.node.id}`} plan={(p.node.call?.sqlPlan ?? p.node.sqlPlan)!} boxX={p.x} boxY={p.y + p.padT} boxW={p.w - p.padR} />
        ))}
        </div>
      </div>

      {/* Ephemeral Gwern-style hover preview (click to harden into full CodemodeModal) */}
      {liveGwernAnchor && (
        <CodemodeGwernCard
          anchor={liveGwernAnchor}
          inputs={ioMeta.ins.get(liveGwernAnchor.node.id) ?? []}
          outputs={ioMeta.outs.get(liveGwernAnchor.node.id) ?? []}
          onCardEnter={handleCardEnter}
          onCardLeave={handleCardLeave}
          onHarden={handleSelectAndHarden}
        />
      )}
    </div>
  )
}

