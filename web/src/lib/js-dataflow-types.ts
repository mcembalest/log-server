// Shared AST dataflow graph types for Codemode wiring diagrams.
import type { CodemodeCall } from "@/components/CodemodeBox"
import type { LoopDeckInfo } from "@/lib/js-dataflow-runtime"
import type { SqlPlan } from "@/lib/sql-plan"

export type DataflowNodeKind = "tool" | "transform" | "join" | "gate" | "loop" | "bundle"

export type PureOpClass =
  | "regex"
  | "map"
  | "filter"
  | "reduce"
  | "slice"
  | "sort"
  | "parse"
  | "fn"
  | "diff"
  | "intersect"
  | "join"
  | "branch"
  | "chow"
  | "loop"
  | "scatter"
  | "gather"
  | "bundle"
  | "expr"

export type LoopProgress = {
  done: number
  running: number
  total: number
  ok: number
  err: number
  wallMs?: number
  ratePerSec?: number
}

export type DataflowNode = {
  id: string
  kind: DataflowNodeKind
  opClass: PureOpClass
  sym: string
  /** Bound variable / property name (e.g. "labels", "unusedBibs", "verifyHead") */
  varName?: string
  /** Short operation tag (e.g. "matchAll→map", "diff", "slice(0,3200)") */
  opLabel: string
  /** Concise operand/predicate detail (e.g. "/\\label\\{…\\}/g", "bibkeys \\ cites") */
  detail?: string
  /** Original JS source slice for click-to-inspect popover */
  source: string
  /** 1-based line number in script */
  line: number
  /** Tool name if kind === "tool" */
  toolName?: string
  /** Matched runtime CodemodeCall(s) if kind === "tool" */
  call?: CodemodeCall
  /** Count & individual calls when a map/loop AST node absorbed multiple homogeneous runtime calls */
  batchCount?: number
  batchBytes?: number
  batchMs?: number
  batchCalls?: CodemodeCall[]
  /** Visual 3D depth-stack iteration count K (when >= 2) & execution idiom */
  stackDepth?: number
  stackMode?: "parallel" | "sequential"
  /** Statically inferred loop iteration count from AST literal bounds */
  staticIterations?: number
  /** Per-iteration binding labels (e.g. "$id=15", "$id=23", …) for hover/drill-in */
  iterLabels?: string[]
  /** Explicit body node IDs when parsed directly from a structured sub-circuit (e.g. bash loop) */
  explicitLoopBodyIds?: string[]
  /** Parsed relational-algebra SQL plan unpacked from bash/python/JS embedded SQL or static tools.sql */
  sqlPlan?: SqlPlan
  /** Live iteration/progress & 3D loop deck metadata for kind === "loop" nodes */
  loopProgress?: LoopProgress
  loopInfo?: LoopDeckInfo
  /** Promise.all / parallel batch group id */
  parallelGroup?: number
  /** True for projections created directly inside `return { key: expr }` */
  isReturnProj?: boolean
  /** Sequential effect order barrier index */
  orderGroup: number
}

export type DataflowEdge = {
  id: string
  from: string
  to: string
  kind: "data" | "control" | "effect"
  /** Variable or key label on this wire */
  label?: string
  /** Optional port index on multi-input targets */
  portIndex?: number
  /** True for Sys2 -> Sys1 refinement feedback edges */
  refinement?: boolean
}

export type ReturnEntry = {
  key?: string
  from: string
  prop?: string
}

export type JsDataflowGraph = {
  nodes: DataflowNode[]
  edges: DataflowEdge[]
  returns: ReturnEntry[]
  returnKeys: string[]
  /** Number of pure/join/gate/loop/bundle JS nodes (excludes bare tool nodes) */
  pureNodeCount: number
  /** Number of multi-input join/diff gates */
  joinCount: number
  /** Number of copy spiders (nodes with >= 2 outgoing data edges) */
  spiderCount: number
  /** True when the script has enough JS dataflow structure to warrant the full ASIC circuit view */
  rich: boolean
  /** Map from nodeId -> count of outgoing data edges (for copy spiders Δ ×k) */
  outDegree: Record<string, number>
  /** True if parsing succeeded cleanly */
  parsed: boolean
}
