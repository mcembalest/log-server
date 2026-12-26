// Shared Codemode telemetry types, formatting helpers, and morphism box renderers
// used by both the tool-only StringDiagram/Waterfall and the full JS AST Dataflow Circuit.
import { cn } from "cn"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SqlCompoundBox, sqlNeedsScroll, type SqlPlan } from "@/components/SqlWiring"
import { Sys1FanoutBox, type Sys1CallInfo, type Sys1Fanout } from "@/components/Sys1Wiring"
import { CircuitDepthPlates, type DepthMode, type DepthPlateItem } from "@/components/CircuitDepthStack"

export type EffectClass = "read" | "write" | "model"

export type Sys2CallInfo = {
  model: string
  promptBytes: number
  promptPreview?: string
  outputBytes?: number
  outputPreview?: string
  thinkingPreview?: string
  inputTokens?: number
  outputTokens?: number
  maxTokens?: number
  costUsd?: number
  stopReason?: string
  reasoning?: string
  json?: boolean
  streaming?: boolean
  liveChars?: number
  liveThinkingChars?: number
  liveTail?: string
  liveThinkingTail?: string
}

export type CodemodeCall = {
  id: number
  name: string
  args: string
  subject?: Record<string, unknown>
  status: "running" | "parked" | "ok" | "error" | "cancelled"
  durationMs?: number
  error?: string
  start?: number
  end?: number
  outputBytes?: number
  effect?: EffectClass
  sourceLine?: number
  sqlPlan?: SqlPlan
  sys1?: Sys1CallInfo
  sys1Fanout?: Sys1Fanout
  sys2?: Sys2CallInfo
}

export type CodemodeSummary = {
  outBytes: number
  inBytes: number
  ratio?: number
  outTokens?: number
  inTokens?: number
  savedTokens?: number
  tokenRatio?: number
  wallMs?: number
  t0?: number
  t1?: number
  reads: number
  writes: number
  models: number
  errors: number
  live?: boolean
  modelCostUsd?: number
  machineCostUsd?: number
  machineLabel?: string
}

export const fmtUsd = (u?: number) => {
  if (!u || u <= 0) return "$0"
  if (u < 0.0005) return "<$0.001"
  if (u < 0.01) return `$${u.toFixed(4)}`
  if (u < 1) return `$${u.toFixed(3)}`
  return `$${u.toFixed(2)}`
}

export function computeStepSpend(summary?: CodemodeSummary, calls?: CodemodeCall[]) {
  let modelCostUsd = summary?.modelCostUsd
  if (modelCostUsd === undefined) {
    let sum = 0
    for (const c of calls ?? []) {
      if (c.sys1Fanout) sum += c.sys1Fanout.totalCostUsd ?? 0
      else if (c.sys1?.costUsd) sum += c.sys1.costUsd
      if (c.sys2?.costUsd) sum += c.sys2.costUsd
    }
    modelCostUsd = sum
  }
  const machineCostUsd = summary?.machineCostUsd ?? 0
  const machineLabel = summary?.machineLabel ?? (machineCostUsd > 0 ? "remote VM" : "local")
  return { modelCostUsd, machineCostUsd, machineLabel }
}

export type CodemodeResultPayload = {
  isError: boolean
  durationMs?: number
  content: ({ type: "text"; text: string } | { type: "image"; src: string })[]
}

export type ToolPayload = {
  id?: string
  name?: string
  arguments: Record<string, unknown>
  calls?: CodemodeCall[]
  summary?: CodemodeSummary
  result?: CodemodeResultPayload
}

export const toolCache = new Map<string, ToolPayload>()

export const BOX_H = 50

export const fmtBytes = (b?: number) => {
  if (!b || b <= 0) return "0 B"
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB`
  return `${(b / (1024 * 1024)).toFixed(1)} MB`
}

export const fmtTokens = (t?: number) => {
  if (!t || t <= 0) return "0 tok"
  if (t < 1000) return `${Math.round(t)} tok`
  if (t < 1_000_000) return `${(t / 1000).toFixed(t < 10_000 ? 1 : 0)}k tok`
  return `${(t / 1_000_000).toFixed(2)}M tok`
}

export const fmtMs = (ms?: number) => {
  if (ms === undefined) return ""
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms >= 60_000) {
    const m = Math.floor(ms / 60_000)
    const s = Math.round((ms % 60_000) / 1000)
    return s ? `${m}m ${s}s` : `${m}m`
  }
  const s = ms / 1000
  return Number.isInteger(s) ? `${s} s` : `${s.toFixed(ms < 10000 ? 2 : 1)} s`
}

const unesc = (s: string) => s.replace(/\\([nrt"\\])/g, (_, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c))

export const parseArgs = (args: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(args)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    const m = /^\{"(command|path|pattern|url|query|action)":"((?:[^"\\]|\\.)*)/.exec(args)
    if (m) return { [m[1]]: unesc(m[2]) }
  }
  return {}
}

export const targetOf = (args: string, subject?: Record<string, unknown>): string => {
  const o = subject && Object.keys(subject).length > 0 ? subject : parseArgs(args)
  if (typeof o.path === "string") {
    const clean = o.path.replace(/^\/Users\/[^/]+\/(?:Code\/[^/]+\/)?/, "")
    const parts = clean.split("/").filter(Boolean)
    return parts.length > 2 ? parts.slice(-2).join("/") : clean
  }
  if (typeof o.command === "string") {
    const lines = o.command
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !/^export\s+PATH=/.test(l) && !/^cd\s+\S+$/.test(l) && !/^sleep\s+\d+$/.test(l))
    return (lines[0] ?? o.command.trim()).replace(/^(?:(?:export PATH=\S+|cd \S+)\s*(?:&&|;)\s*)+/, "")
  }
  if (typeof o.query === "string") return o.query
  if (typeof o.prompt === "string") return o.prompt.replace(/\s+/g, " ").trim()
  if (typeof o.pattern === "string") return o.pattern
  if (typeof o.url === "string") return o.url.replace(/^https?:\/\//, "")
  if (typeof o.topic === "string") return typeof o.action === "string" ? `${o.action} ${o.topic}` : o.topic
  if (typeof o.action === "string") {
    const extra = o.id ?? o.title ?? o.garment ?? (Array.isArray(o.ids) ? o.ids.join(",") : Array.isArray(o.names) ? o.names.join(",") : "")
    return [o.action, extra].filter(Boolean).join(" ")
  }
  return ""
}

export const inferEffect = (c: CodemodeCall): EffectClass => {
  if (c.effect) return c.effect
  if (c.sys2) return "model"
  const low = c.name.toLowerCase()
  if (low.includes("classify") || low.includes("generateimage") || low.includes("llm_query") || low.includes("complete")) return "model"
  if (["read", "grep", "find", "ls", "history", "sql"].includes(low)) return "read"
  return "write"
}

export const typeTag = (c: CodemodeCall): string => {
  if (c.sys2) return "sys2 ◆"
  const n = c.name.toLowerCase()
  const o = parseArgs(c.args)
  if (n === "read") return typeof o.path === "string" && /\.(png|jpe?g|gif|webp)$/i.test(o.path) ? "path→img" : "path→str"
  if (n === "edit") return "Δ file"
  if (n === "write") return "→ file"
  if (n === "bash") return "sh→out"
  if (n === "grep" || n === "find" || n === "ls") return "fs→list"
  if (n === "sql") return "sql→rows"
  if (n === "history") return "log→hits"
  if (n === "todo") return o.set || o.items || o.drop ? "todo Δ" : "→ todos"
  if (n === "artifact") return typeof o.action === "string" ? `art·${o.action}` : "art"
  if (n === "memory") return o.write ? "mem Δ" : "mem→str"
  if (n === "standing") return o.list ? "→ asks" : "ask Δ"
  if (n === "keys") return o.set || o.drop ? "key Δ" : "→ keys"
  if (n.includes("classify")) return "cls ◆"
  if (n.includes("llm_query") || n.includes("complete")) return "sys2 ◆"
  if (n.includes("generateimage")) return "img ◆"
  return inferEffect(c)
}

export const wireWidth = (bytes?: number) => {
  if (!bytes || bytes <= 0) return 1.35
  return Math.min(3.2, 1.35 + Math.log10(1 + bytes / 256) * 0.72)
}

const isRichCircuitCode = (code: string) =>
  /\b(models\.(classify|complete)|tools\.(llm_query|sql|tracepress))\b/.test(code) ||
  /\b(for|while)\s*\(/.test(code)

export type ShowHint = { script: boolean; diagram: boolean }

export function parseShowHint(code: string): ShowHint | undefined {
  if (!code) return undefined
  for (const line of code.split("\n", 4)) {
    const trimmed = line.trim()
    const m = /^\/\/\s*@show\s*:\s*(both|diagram|code|none|neither)\b/i.exec(trimmed)
    let raw = m?.[1]?.toLowerCase()
    if (!raw) {
      const om = /^\/\/\s*@options\s*:\s*(\{.*\})$/i.exec(trimmed)
      if (om) {
        try {
          const parsed = JSON.parse(om[1])
          if (typeof parsed?.show === "string") raw = parsed.show.toLowerCase()
        } catch {}
      }
    }
    if (raw === "both") return { script: true, diagram: true }
    if (raw === "diagram") return { script: false, diagram: true }
    if (raw === "code") return { script: true, diagram: false }
    if (raw === "none" || raw === "neither") {
      // Never auto-hide rich Sys1/Sys2/SQL/TracePress/loop ASIC circuits behind @show: none
      return isRichCircuitCode(code) ? { script: true, diagram: true } : { script: false, diagram: false }
    }
  }
  return undefined
}

export const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s)

export function CallPopover({ call, ms, eff, children }: { call: CodemodeCall; ms?: number; eff: EffectClass; children: React.ReactNode }) {
  const bad = call.status === "error"
  const parked = call.status === "parked"
  const subjectEntries = call.subject ? Object.entries(call.subject).filter(([, v]) => v != null && v !== "") : []
  return (
    <Popover>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] text-xs" align="start">
        <div className="flex items-center gap-1.5 pb-1">
          <span className="font-mono font-semibold">{call.name}</span>
          <span className="rounded bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">{typeTag(call)}</span>
          <span className="font-mono text-[10px] text-muted-foreground/75">{eff}</span>
          <span className={cn(bad ? "text-red-500" : parked ? "text-amber-600 dark:text-amber-400" : call.status === "ok" ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
            {parked ? "parked" : call.status}
          </span>
          <span className="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground">
            {[fmtMs(ms), call.outputBytes ? fmtBytes(call.outputBytes) : ""].filter(Boolean).join(" · ")}
          </span>
        </div>
        {subjectEntries.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1 border-b border-border/50 pb-1.5">
            {subjectEntries.map(([k, v]) => (
              <span key={k} className="inline-flex max-w-full items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px]">
                <span className="text-muted-foreground">{k}</span>
                <span className="truncate text-foreground">{Array.isArray(v) ? v.join(",") : String(v)}</span>
              </span>
            ))}
          </div>
        )}
        <pre className="max-h-48 overflow-auto font-mono text-meta whitespace-pre-wrap break-all text-muted-foreground">{call.args}</pre>
        {call.error && <pre className="mt-1 max-h-32 overflow-auto font-mono text-meta whitespace-pre-wrap text-red-500">{call.error}</pre>}
      </PopoverContent>
    </Popover>
  )
}

export function MorphismBox({
  call,
  x,
  y,
  w,
  h,
  axisSpan,
  batchCount,
  batchBytes,
  batchMs,
  batchCalls,
  stackCount,
  stackMode,
  dimmed,
  highlighted,
  suppressTitle,
  allowScrollOverlay = true,
  onHover,
  onSelect,
  onSelectIteration,
}: {
  call: CodemodeCall
  x: number
  y: number
  w: number
  h: number
  axisSpan: number
  batchCount?: number
  batchBytes?: number
  batchMs?: number
  batchCalls?: CodemodeCall[]
  stackCount?: number
  stackMode?: DepthMode
  dimmed?: boolean
  highlighted?: boolean
  suppressTitle?: boolean
  allowScrollOverlay?: boolean
  onHover?: (over: boolean, el?: SVGGElement | null) => void
  onSelect?: (call: CodemodeCall) => void
  onSelectIteration?: (k: number) => void
}) {
  const eff = inferEffect(call)
  const bad = call.status === "error"
  const parked = call.status === "parked"
  const running = call.status === "running"
  const ms = batchMs ?? call.durationMs ?? (call.start !== undefined && call.end !== undefined ? call.end - call.start : undefined)
  const bytes = batchBytes ?? call.outputBytes
  const liveSnippet = call.sys2?.streaming
    ? (call.sys2.liveTail || call.sys2.liveThinkingTail || "").trim().replace(/\s+/g, " ")
    : ""
  const tgt = liveSnippet
    ? `…${liveSnippet.slice(-48)}`
    : call.sys2?.promptPreview || targetOf(call.args, call.subject)
  const sig = batchCount && batchCount > 1 ? `⊗ ×${batchCount}` : typeTag(call)
  const tip = [call.name, sig, tgt, fmtMs(ms), bytes ? fmtBytes(bytes) : "", call.status !== "ok" ? call.status : ""].filter(Boolean).join(" · ")
  const depthCount =
    stackCount ??
    (call.sys1Fanout && call.sys1Fanout.count >= 2
      ? call.sys1Fanout.count
      : batchCount && batchCount >= 2
        ? batchCount
        : 0)
  const plateItems: DepthPlateItem[] | undefined = call.sys1Fanout?.items
    ? call.sys1Fanout.items.map((it, idx) => ({
        k: idx + 1,
        status: it.status,
        tip: `k=${idx + 1}/${call.sys1Fanout!.count} · ${it.sys1.statePreview ? cut(it.sys1.statePreview, 44) : call.sys1Fanout!.model}${it.durationMs !== undefined ? ` · ${fmtMs(it.durationMs)}` : ""}`,
      }))
    : batchCalls && batchCalls.length >= 2
      ? batchCalls.map((c, idx) => ({
          k: idx + 1,
          status: c.status,
          tip: `k=${idx + 1}/${batchCalls.length} · ${c.name} · ${cut(targetOf(c.args, c.subject) || "—", 42)}${c.durationMs !== undefined ? ` · ${fmtMs(c.durationMs)}` : ""}${c.outputBytes ? ` · ${fmtBytes(c.outputBytes)}` : ""}`,
        }))
      : undefined

  const innerW = Math.max(8, w - 16)
  const barFrac = ms !== undefined && axisSpan > 0 ? Math.min(1, Math.max(0, ms / axisSpan)) : running || parked ? 0.5 : 0
  const barW = barFrac > 0 ? Math.max(3, barFrac * innerW) : 0
  const liveMeta = call.sys2?.streaming
    ? [
        "stream",
        call.sys2.liveChars ? `${call.sys2.liveChars}c` : call.sys2.liveThinkingChars ? `think ${call.sys2.liveThinkingChars}c` : "…",
      ].join(" · ")
    : undefined
  const meta = [liveMeta ?? (parked ? "parked…" : running ? "running…" : fmtMs(ms)), bytes ? fmtBytes(bytes) : ""].filter(Boolean).join(" · ")
  const sigChars = sig.length
  const nameBudget = Math.max(5, Math.floor((w - 28 - sigChars * 5.6) / 6.6))

  const wrapHeader = (node: React.ReactNode) =>
    onSelect ? (
      <g
        onClick={(e) => {
          e.stopPropagation()
          onSelect(call)
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            onSelect(call)
          }
        }}
      >
        {node}
      </g>
    ) : (
      <CallPopover call={call} ms={ms} eff={eff}>
        {node}
      </CallPopover>
    )

  if (call.sqlPlan && h > BOX_H + 10) {
    return (
      <g
        style={{ opacity: dimmed ? 0.3 : 1, transition: "opacity 140ms ease" }}
        onMouseEnter={onHover ? (e) => onHover(true, e.currentTarget) : undefined}
        onMouseLeave={onHover ? () => onHover(false) : undefined}
      >
        <SqlCompoundBox
          plan={call.sqlPlan}
          x={x}
          y={y}
          w={w}
          h={h}
          title={call.name}
          meta={meta}
          barFrac={barFrac}
          bad={bad}
          running={running}
          scrollOverlay={allowScrollOverlay && sqlNeedsScroll(call.sqlPlan, w)}
          onHeaderPopover={wrapHeader}
        />
      </g>
    )
  }

  if (call.sys1Fanout && h > BOX_H + 10) {
    return (
      <g
        style={{ opacity: dimmed ? 0.3 : 1, transition: "opacity 140ms ease" }}
        onMouseEnter={onHover ? (e) => onHover(true, e.currentTarget) : undefined}
        onMouseLeave={onHover ? () => onHover(false) : undefined}
      >
        {depthCount >= 2 && (
          <CircuitDepthPlates
            x={x}
            y={y}
            w={w}
            h={h}
            rx={9}
            count={depthCount}
            variant="sys1"
            mode={stackMode ?? "parallel"}
            doneCount={call.sys1Fanout.okCount + call.sys1Fanout.errCount}
            running={running}
            plateItems={plateItems}
            highlighted={highlighted}
            onSelectIteration={onSelectIteration}
          />
        )}
        <Sys1FanoutBox
          fan={call.sys1Fanout}
          x={x}
          y={y}
          w={w}
          h={h}
          wallMs={ms}
          barFrac={barFrac}
          bad={bad}
          running={running}
          onHeaderPopover={wrapHeader}
        />
      </g>
    )
  }

  const boxEl = (
    <g
      role="button"
      tabIndex={0}
      aria-label={tip}
      style={{ opacity: dimmed ? 0.3 : 1, transition: "opacity 140ms ease" }}
      onMouseEnter={onHover ? (e) => onHover(true, e.currentTarget) : undefined}
      onMouseLeave={onHover ? () => onHover(false) : undefined}
      onClick={
        onSelect
          ? (e) => {
              e.stopPropagation()
              onSelect(call)
            }
          : undefined
      }
      onKeyDown={
        onSelect
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                onSelect(call)
              }
            }
          : undefined
      }
      className={cn("group cursor-pointer outline-none", bad && "text-red-500", running && "animate-pulse")}
    >
      {!suppressTitle && <title>{tip}</title>}
      {depthCount >= 2 && (
        <CircuitDepthPlates
          x={x}
          y={y}
          w={w}
          h={BOX_H}
          rx={7}
          count={depthCount}
          variant={call.sys2 ? "sys2" : eff === "model" ? "sys1" : "box"}
          mode={stackMode ?? "sequential"}
          running={running}
          plateItems={plateItems}
          highlighted={highlighted}
          onSelectIteration={onSelectIteration}
        />
      )}
      {depthCount >= 2 && <rect x={x + 0.75} y={y + 0.75} width={w - 1.5} height={BOX_H - 1.5} rx={7} className="fill-background" />}
      <rect
        x={x + 0.75}
        y={y + 0.75}
        width={w - 1.5}
        height={BOX_H - 1.5}
        rx={7}
        className={cn(
          "transition-colors",
          bad ? "fill-red-500/[0.08]" : eff === "model" ? "fill-emerald-500/[0.06]" : "fill-background group-hover:fill-muted/70",
          highlighted && "stroke-cyan-500 dark:stroke-cyan-400",
        )}
        stroke={highlighted ? undefined : "currentColor"}
        strokeOpacity={highlighted ? 0.95 : bad ? 0.85 : eff === "write" ? 0.55 : eff === "model" ? 0.65 : 0.35}
        strokeWidth={highlighted ? 1.85 : eff === "write" || bad ? 1.5 : 1.15}
        strokeDasharray={call.status === "cancelled" || running || parked ? "4 3" : undefined}
      />
      {(eff === "write" || eff === "model" || bad) && (
        <rect
          x={x + 1.5}
          y={y + 6}
          width={2.5}
          height={BOX_H - 12}
          rx={1.25}
          className={cn(bad ? "fill-red-500" : eff === "model" ? "fill-emerald-500" : "fill-foreground/65")}
        />
      )}
      {bad ? (
        <text x={x + 11} y={y + 15} fontSize={9} fontWeight={700} fill="currentColor" textAnchor="middle">
          ✕
        </text>
      ) : eff === "write" ? (
        <circle cx={x + 11} cy={y + 11.5} r={2.3} fill="currentColor" fillOpacity={0.85} />
      ) : eff === "model" ? (
        <polygon points={`${x + 11},${y + 8.5} ${x + 14},${y + 11.5} ${x + 11},${y + 14.5} ${x + 8},${y + 11.5}`} className="fill-emerald-500" />
      ) : (
        <circle cx={x + 11} cy={y + 11.5} r={2.2} fill="none" stroke="currentColor" strokeOpacity={0.55} strokeWidth={1.1} />
      )}
      <text x={x + 18} y={y + 14.5} fill="currentColor" fontSize={11} fontWeight={600} className="font-mono">
        {cut(call.name, nameBudget)}
      </text>
      <text x={x + w - 8} y={y + 14} textAnchor="end" fill="currentColor" fillOpacity={0.5} fontSize={9} className="font-mono">
        {sig}
      </text>
      <text x={x + 9} y={y + 27.5} fill="currentColor" fillOpacity={0.75} fontSize={9.8} className="font-mono">
        {cut(tgt || "—", Math.max(6, Math.floor((w - 18) / 5.9)))}
      </text>
      <text x={x + 9} y={y + 39} fill="currentColor" fillOpacity={0.58} fontSize={9} className="font-mono tabular-nums">
        {cut(meta, Math.max(6, Math.floor((w - 18) / 5.5)))}
      </text>
      <rect x={x + 8} y={y + BOX_H - 6.5} width={innerW} height={2.8} rx={1.4} fill="currentColor" fillOpacity={0.1} />
      {barW > 0 && (
        <rect
          x={x + 8}
          y={y + BOX_H - 6.5}
          width={barW}
          height={2.8}
          rx={1.4}
          className={cn(bad ? "fill-red-500" : eff === "model" ? "fill-emerald-500" : "fill-foreground/75")}
        />
      )}
    </g>
  )

  return onSelect ? boxEl : <CallPopover call={call} ms={ms} eff={eff}>{boxEl}</CallPopover>
}

export function Terminal({
  x,
  y,
  label,
  top,
  emerald,
  onClick,
}: {
  x: number
  y: number
  label: string
  top?: boolean
  emerald?: boolean
  onClick?: () => void
}) {
  return (
    <g
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                onClick()
              }
            }
          : undefined
      }
      className={cn(emerald && "text-emerald-600 dark:text-emerald-400", onClick && "group cursor-pointer outline-none")}
    >
      {onClick && <rect x={x - 90} y={top ? y - 20 : y - 6} width={180} height={26} rx={6} className="fill-transparent transition-colors group-hover:fill-emerald-500/10" />}
      <circle cx={x} cy={y} r={3.2} className="fill-background" stroke="currentColor" strokeOpacity={emerald ? 0.9 : 0.6} strokeWidth={1.5} />
      <text x={x} y={top ? y - 8 : y + 15} textAnchor="middle" fill="currentColor" fillOpacity={emerald ? 0.9 : 0.58} fontSize={9.5} fontWeight={500} className="font-mono tracking-wide">
        {label}
      </text>
    </g>
  )
}
