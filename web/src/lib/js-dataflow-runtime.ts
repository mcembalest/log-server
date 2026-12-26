import type { CodemodeCall } from "@/components/CodemodeBox"
import { extractBashCommand, parseBashSubcircuit } from "@/lib/bash-subcircuit"
import type { Stmt } from "@/lib/js-ast"
import type { DataflowEdge, DataflowNode, ReturnEntry } from "@/lib/js-dataflow-types"
import { extractFirstSqlPlan, extractStringLiterals } from "@/lib/sql-plan"

export type LoopIterationSlice = {
  k: number
  calls: CodemodeCall[]
  durationMs?: number
  bytes: number
  status: "ok" | "error" | "running"
  label?: string
}

export type LoopDeckInfo = {
  bodyNodeIds: string[]
  iterations: number
  exact: boolean
  isRefinement: boolean
  hasSys1: boolean
  hasSys2: boolean
  feedbackLabel: string
  slices: LoopIterationSlice[]
}

/** Infer exact static iteration count for simple literal-bounded loops (e.g. `for (const x of [..])` or `for (let i = 0; i < 8; i++)`). */
export function inferStaticLoopCount(
  stmt: Extract<Stmt, { type: "ForOf" | "For" | "While" }>,
  code: string,
  constArrayLens: Map<string, number>,
): number | undefined {
  if (stmt.type === "ForOf") {
    if (stmt.right.type === "Arr" && stmt.right.elems.length > 0) return stmt.right.elems.length
    if (stmt.right.type === "Id" && constArrayLens.has(stmt.right.name)) return constArrayLens.get(stmt.right.name)
    const src = code.slice(stmt.right.start, stmt.right.end)
    const m = /Array\.from\(\s*\{\s*length\s*:\s*(\d+)\s*\}/.exec(src) ?? /\brange\(\s*(\d+)\s*\)/.exec(src)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0 && n <= 10000) return n
    }
    return undefined
  }
  if (stmt.type === "For" && stmt.test) {
    const hdr = code.slice(stmt.start, Math.min(stmt.end, stmt.test.end + 24))
    const m = /([a-zA-Z_$][\w$]*)\s*=\s*(\d+)[^;]*;\s*\1\s*(<=|<)\s*(\d+)/.exec(hdr)
    if (m) {
      const start = Number(m[2])
      const op = m[3]
      const end = Number(m[4])
      const n = op === "<=" ? end - start + 1 : end - start
      if (Number.isFinite(n) && n > 0 && n <= 10000) return n
    }
    const testSrc = code.slice(stmt.test.start, stmt.test.end)
    const mLen = /<\s*([a-zA-Z_$][\w$]*)\.length/.exec(testSrc)
    if (mLen && constArrayLens.has(mLen[1])) return constArrayLens.get(mLen[1])
  }
  return undefined
}

const isSys1Node = (n: DataflowNode) =>
  n.kind === "tool" && (!!n.call?.sys1Fanout || !!n.call?.sys1 || n.toolName?.toLowerCase().includes("classify") || n.opLabel === "sys1")

const isSys2Node = (n: DataflowNode) =>
  n.kind === "tool" && (!!n.call?.sys2 || /\b(llm_query|complete)\b/i.test(n.toolName ?? n.opLabel))

// Computes live iteration, completion, depth-stack metadata, per-iteration slices, and Sys2->Sys1
// refinement edge markers across the dataflow graph.
export function attachLoopProgress(
  nodes: DataflowNode[],
  edges: DataflowEdge[],
  batchMembers: Map<string, CodemodeCall[]>,
) {
  const outAdj = new Map<string, { to: string; kind: DataflowEdge["kind"] }[]>()
  const inAdj = new Map<string, string[]>()
  for (const e of edges) {
    ;(outAdj.get(e.from) ?? (outAdj.set(e.from, []), outAdj.get(e.from)!)).push({ to: e.to, kind: e.kind })
    ;(inAdj.get(e.to) ?? (inAdj.set(e.to, []), inAdj.get(e.to)!)).push(e.from)
  }
  const byId = new Map(nodes.map((n) => [n.id, n]))

  // 1. Attach batchCalls, stackDepth, and parallel vs sequential stackMode on every repeated tool / Sys1 fanout node
  for (const n of nodes) {
    if (n.kind !== "tool") continue
    const members = batchMembers.get(n.id)
    const parents = inAdj.get(n.id) ?? []
    const fromScatter = parents.some((pid) => byId.get(pid)?.opClass === "scatter")
    const fromLoop = parents.some((pid) => byId.get(pid)?.kind === "loop")
    if (n.call?.sys1Fanout && n.call.sys1Fanout.count >= 2) {
      n.stackDepth = n.call.sys1Fanout.count
      // Sys1 fan-out waves (Promise.all / concurrent kernel evaluations) are tightly laminated parallel copies
      n.stackMode = n.call.sys1Fanout.concurrency > 1 || fromScatter || n.parallelGroup !== undefined ? "parallel" : "sequential"
    } else if (members && members.length >= 2) {
      n.batchCalls = members
      n.stackDepth = members.length
      // Check actual overlap in runtime timestamps or scatter/Promise.all provenance to distinguish parallel vs sequential
      let overlapped = false
      const timed = members.filter((m) => m.start !== undefined && m.end !== undefined).sort((a, b) => a.start! - b.start!)
      for (let i = 1; i < timed.length; i++) {
        if (timed[i].start! < timed[i - 1].end!) {
          overlapped = true
          break
        }
      }
      n.stackMode = (fromScatter || n.parallelGroup !== undefined || overlapped) && !fromLoop ? "parallel" : "sequential"
    } else if (n.batchCount && n.batchCount >= 2) {
      n.stackDepth = n.batchCount
      n.stackMode = (fromScatter || n.parallelGroup !== undefined) && !fromLoop ? "parallel" : "sequential"
    }
  }

  // 2. Compute loop progress, body subgraph, per-iteration slices, and 3D depth metadata for every `loop` node
  for (const ln of nodes) {
    if (ln.kind !== "loop") continue
    const visited = new Set<string>()
    if (ln.explicitLoopBodyIds && ln.explicitLoopBodyIds.length > 0) {
      for (const bid of ln.explicitLoopBodyIds) {
        if (bid !== ln.id && byId.has(bid)) visited.add(bid)
      }
    } else {
      const queue = (outAdj.get(ln.id) ?? []).filter((e) => e.kind !== "effect").map((e) => e.to)
      while (queue.length) {
        const cur = queue.pop()!
        if (visited.has(cur) || cur === ln.id) continue
        const n = byId.get(cur)
        if (
          !n ||
          (n.opClass === "gather" && (n.detail?.includes(".push(") || n.opLabel === "stdout")) ||
          n.isReturnProj ||
          n.kind === "loop"
        ) {
          continue
        }
        visited.add(cur)
        for (const nxt of outAdj.get(cur) ?? []) {
          if (nxt.kind !== "effect" && !visited.has(nxt.to)) queue.push(nxt.to)
        }
      }
    }

    const bodyNodeIds = Array.from(visited)
    let total = 0
    let done = 0
    let running = 0
    let ok = 0
    let err = 0
    let minS = Infinity
    let maxE = -Infinity
    let hasSys1 = false
    let hasSys2 = false

    const siteGroups: CodemodeCall[][] = []
    const nonSys1Counts: number[] = []
    const allCounts: number[] = []

    for (const bid of bodyNodeIds) {
      const bn = byId.get(bid)
      if (!bn) continue
      if (isSys1Node(bn)) hasSys1 = true
      if (isSys2Node(bn)) hasSys2 = true
      if (!bn.call) continue

      if (bn.call.sys1Fanout) {
        const f = bn.call.sys1Fanout
        total += f.count
        ok += f.okCount
        err += f.errCount
        running += f.runningCount
        done += f.okCount + f.errCount
        allCounts.push(f.count)
        if (bn.call.start !== undefined && bn.call.start < minS) minS = bn.call.start
        if (bn.call.end !== undefined && bn.call.end > maxE) maxE = bn.call.end
      } else {
        const members = batchMembers.get(bn.id) ?? [bn.call]
        siteGroups.push(members)
        nonSys1Counts.push(members.length)
        allCounts.push(members.length)
        for (const m of members) {
          total += 1
          if (m.status === "running" || m.status === "parked") running += 1
          else {
            done += 1
            if (m.status === "error") err += 1
            else ok += 1
          }
          if (m.start !== undefined && m.start < minS) minS = m.start
          if (m.end !== undefined && m.end > maxE) maxE = m.end
        }
      }
    }

    if (total > 0) {
      const wallMs = Number.isFinite(minS) && Number.isFinite(maxE) && maxE > minS ? maxE - minS : undefined
      const ratePerSec = wallMs && wallMs >= 100 && done >= 2 ? Math.round((done / (wallMs / 1000)) * 10) / 10 : undefined
      ln.loopProgress = { done, running, total, ok, err, wallMs, ratePerSec }
    }

    // Determine the true per-iteration count K (don't double-count multi-tool loop bodies!)
    const staticK = ln.staticIterations
    let iterations = 0
    let exact = false
    if (staticK && staticK >= 2) {
      iterations = staticK
      exact = true
    } else if (nonSys1Counts.length > 0 && Math.max(...nonSys1Counts) >= 2) {
      iterations = nonSys1Counts.length > 1 ? Math.min(...nonSys1Counts.filter((c) => c >= 2)) : nonSys1Counts[0]
      exact = true
    } else if (allCounts.length > 0 && Math.max(...allCounts) >= 2) {
      iterations = Math.max(...allCounts)
      exact = true
    } else if (staticK && staticK >= 1) {
      iterations = staticK
      exact = true
    }

    // Build chronological per-iteration call slices (k = 1..K) for interactive drill-in
    const slices: LoopIterationSlice[] = []
    if (siteGroups.length > 0 && iterations >= 2) {
      const kCount = Math.min(iterations, Math.max(...siteGroups.map((g) => g.length)))
      for (let idx = 0; idx < kCount; idx++) {
        const calls: CodemodeCall[] = []
        for (const grp of siteGroups) {
          if (idx < grp.length) calls.push(grp[idx])
        }
        if (!calls.length) continue
        let sMin = Infinity
        let eMax = -Infinity
        let bytes = 0
        let hasErr = false
        let hasRun = false
        for (const c of calls) {
          bytes += c.outputBytes ?? 0
          if (c.status === "error") hasErr = true
          if (c.status === "running" || c.status === "parked") hasRun = true
          if (c.start !== undefined && c.start < sMin) sMin = c.start
          if (c.end !== undefined && c.end > eMax) eMax = c.end
        }
        const durationMs =
          Number.isFinite(sMin) && Number.isFinite(eMax) && eMax >= sMin
            ? eMax - sMin
            : calls.reduce((s, c) => s + (c.durationMs ?? 0), 0) || undefined
        slices.push({
          k: idx + 1,
          calls,
          durationMs,
          bytes,
          status: hasRun ? "running" : hasErr ? "error" : "ok",
        })
      }
    } else if (iterations >= 2 && ln.iterLabels && ln.iterLabels.length >= 2) {
      // Synthesize static iteration slices (e.g. bash `for id in 15 23 ...`) inheriting status from parent bash call
      const parentBash = (inAdj.get(ln.id) ?? []).map((pid) => byId.get(pid)).find((p) => p?.call)?.call
      const st: LoopIterationSlice["status"] =
        parentBash?.status === "error"
          ? "error"
          : parentBash?.status === "running" || parentBash?.status === "parked"
            ? "running"
            : "ok"
      for (let idx = 0; idx < ln.iterLabels.length; idx++) {
        slices.push({
          k: idx + 1,
          calls: [],
          bytes: 0,
          status: st,
          label: ln.iterLabels[idx],
        })
      }
    }

    const refRegex = /\b(refine|iter|pass|round|converge|cut|angle|rotat|step|epoch)\b/i
    const isRefinement = (hasSys1 && hasSys2) || (hasSys2 && iterations >= 2) || refRegex.test(`${ln.detail ?? ""} ${ln.varName ?? ""}`)
    const feedbackLabel =
      hasSys1 && hasSys2 ? "Sys2 → Sys1" : hasSys2 || isRefinement ? "refine k→k+1" : "k → k+1"

    ln.loopInfo = {
      bodyNodeIds,
      iterations: Math.max(iterations, slices.length),
      exact,
      isRefinement,
      hasSys1,
      hasSys2,
      feedbackLabel,
      slices,
    }
    if (ln.loopInfo.iterations >= 2) {
      ln.stackDepth = ln.loopInfo.iterations
      ln.stackMode = "sequential"
    }
  }

  // 3. Tag explicit Sys2 -> Sys1 refinement wires (direct or 1-hop via pure parse/filter transform)
  for (const e of edges) {
    const dst = byId.get(e.to)
    const src = byId.get(e.from)
    if (!dst || !src || !isSys1Node(dst)) continue
    if (isSys2Node(src)) {
      e.refinement = true
      continue
    }
    if (src.kind === "transform" || src.kind === "join" || src.kind === "gate") {
      const grandParents = inAdj.get(src.id) ?? []
      if (grandParents.some((gid) => { const gn = byId.get(gid); return gn ? isSys2Node(gn) : false })) {
        e.refinement = true
      }
    }
  }
}

/** Extract distinctive literal tokens from an AST call's source (including multi-line & long template literals). */
export function extractArgHints(srcSlice: string): string[] {
  const hints: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const s = raw.trim().toLowerCase()
    if (s.length < 3 || seen.has(s)) return
    seen.add(s)
    hints.push(s)
  }
  for (const lit of extractStringLiterals(srcSlice)) {
    const trimmed = lit.trim()
    if (trimmed.length < 3) continue
    const firstLine = trimmed
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length >= 3 && !l.startsWith("#"))
    if (firstLine) {
      push(firstLine.slice(0, 72))
      if (firstLine.includes("/")) {
        const tail = firstLine.split("/").filter(Boolean).slice(-2).join("/")
        push(tail.slice(0, 64))
      }
    }
    for (const pm of trimmed.matchAll(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]{3,60}/g)) {
      const segs = pm[0].split("/").filter(Boolean)
      push(segs.slice(-2).join("/"))
      if (hints.length >= 10) break
    }
    if (hints.length >= 12) break
  }
  return hints
}

/**
 * Bind AST tool nodes to actual runtime CodemodeCall telemetry (sourceLine -> literal hints -> single-site ->
 * positional in-order match -> loop/parallel batch absorption -> fallback `rt_*` nodes for truly dynamic calls).
 */
export function bindRuntimeCalls(
  nodes: DataflowNode[],
  edges: DataflowEdge[],
  returns: ReturnEntry[],
  collapsedRuntime: CodemodeCall[],
  normToolName: (name: string) => string,
  nextId: (prefix: string) => string,
  startOrderGroup: number,
): { finalNodes: DataflowNode[]; finalEdges: DataflowEdge[]; batchMembers: Map<string, CodemodeCall[]> } {
  const claimed = new Set<number>()
  const astToolNodes = nodes.filter((n) => n.kind === "tool")

  // Pass 0: Explicit runtime sourceLine attribution (exact 1:1 when present)
  for (const tn of astToolNodes) {
    const wantNorm = normToolName(tn.toolName || tn.opLabel)
    const idx = collapsedRuntime.findIndex((rc, i) => !claimed.has(i) && rc.sourceLine === tn.line && normToolName(rc.name) === wantNorm)
    if (idx >= 0) {
      claimed.add(idx)
      tn.call = collapsedRuntime[idx]
    }
  }

  // Pass 1: Literal hint matching (path/query/command-head tokens inside AST call vs runtime args/subject)
  for (const tn of astToolNodes) {
    if (tn.call) continue
    const wantNorm = normToolName(tn.toolName || tn.opLabel)
    const hints = extractArgHints(tn.source)
    if (!hints.length) continue
    let bestIdx = -1
    let bestScore = 0
    collapsedRuntime.forEach((rc, idx) => {
      if (claimed.has(idx)) return
      if (normToolName(rc.name) !== wantNorm) return
      const haystack = `${rc.args} ${JSON.stringify(rc.subject ?? {})}`.toLowerCase()
      let score = 0
      for (const h of hints) {
        if (haystack.includes(h)) score += h.length
      }
      if (score > bestScore) {
        bestScore = score
        bestIdx = idx
      }
    })
    if (bestIdx >= 0 && bestScore > 0) {
      claimed.add(bestIdx)
      tn.call = collapsedRuntime[bestIdx]
    }
  }

  const sites = new Map<string, number>()
  for (const tn of astToolNodes) {
    const name = normToolName(tn.toolName || tn.opLabel)
    sites.set(name, (sites.get(name) ?? 0) + 1)
  }

  // Pass 2: Unambiguous single-site match
  for (const tn of astToolNodes) {
    if (tn.call) continue
    const wantNorm = normToolName(tn.toolName || tn.opLabel)
    if (sites.get(wantNorm) !== 1) continue
    const idx = collapsedRuntime.findIndex((rc, i) => !claimed.has(i) && normToolName(rc.name) === wantNorm)
    if (idx >= 0) {
      claimed.add(idx)
      tn.call = collapsedRuntime[idx]
    }
  }

  // Pass 2b: Positional in-order matching for remaining unclaimed AST tool sites of the same toolName.
  const unclaimedByTool = new Map<string, DataflowNode[]>()
  for (const tn of astToolNodes) {
    if (tn.call) continue
    const wantNorm = normToolName(tn.toolName || tn.opLabel)
    const list = unclaimedByTool.get(wantNorm) ?? []
    list.push(tn)
    unclaimedByTool.set(wantNorm, list)
  }
  for (const [wantNorm, tns] of unclaimedByTool) {
    const remRt: number[] = []
    collapsedRuntime.forEach((rc, idx) => {
      if (!claimed.has(idx) && normToolName(rc.name) === wantNorm) remRt.push(idx)
    })
    if (!remRt.length) continue
    const pairCount = Math.min(tns.length, remRt.length)
    for (let k = 0; k < pairCount; k++) {
      claimed.add(remRt[k])
      tns[k].call = collapsedRuntime[remRt[k]]
    }
  }

  // Pass 3: Absorb repeated runtime calls into loop / scatter AST tool nodes as a depth-stacked batch.
  // Fixed-array `Promise.all([a, b, c])` items are 1-shot siblings, NOT repeatable loop/scatter sites.
  // Walk `control`/`data` ancestors (stopping at `gather` joins, never post-loop `effect` spines) so
  // multi-stage `Promise.all(arr.map(...))` chains (e.g. scatter -> read -> complete -> write -> bash) all batch cleanly.
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const inNonEffect = new Map<string, string[]>()
  for (const e of edges) {
    if (e.kind === "effect") continue
    const list = inNonEffect.get(e.to) ?? []
    list.push(e.from)
    inNonEffect.set(e.to, list)
  }
  const isRepeatableSite = (tn: DataflowNode): boolean => {
    const seen = new Set<string>([tn.id])
    const queue = [...(inNonEffect.get(tn.id) ?? [])]
    while (queue.length) {
      const pid = queue.pop()!
      if (seen.has(pid)) continue
      seen.add(pid)
      const p = byId.get(pid)
      if (!p) continue
      if (p.kind === "loop" || p.opClass === "scatter") return true
      if (p.opClass === "gather") continue
      for (const gp of inNonEffect.get(pid) ?? []) {
        if (!seen.has(gp)) queue.push(gp)
      }
    }
    return false
  }

  const batchMembers = new Map<string, CodemodeCall[]>()
  const loopSitesByTool = new Map<string, DataflowNode[]>()
  for (const tn of astToolNodes) {
    if (!tn.call || tn.call.sys1Fanout) continue
    if (!isRepeatableSite(tn)) continue
    const wantNorm = normToolName(tn.toolName || tn.opLabel)
    const list = loopSitesByTool.get(wantNorm) ?? []
    list.push(tn)
    loopSitesByTool.set(wantNorm, list)
  }

  // Assign each remaining unclaimed runtime call to its matching repeatable loop/scatter site
  const extrasByNode = new Map<string, number[]>()
  for (const [wantNorm, sitesForTool] of loopSitesByTool) {
    const siteHints = sitesForTool.map((tn) => extractArgHints(tn.source))
    let rr = 0
    collapsedRuntime.forEach((rc, idx) => {
      if (claimed.has(idx) || normToolName(rc.name) !== wantNorm) return
      let target: DataflowNode | undefined
      if (rc.sourceLine !== undefined) {
        target = sitesForTool.find((tn) => tn.line === rc.sourceLine)
      }
      if (!target && sitesForTool.length === 1) {
        target = sitesForTool[0]
      }
      if (!target && sitesForTool.length > 1) {
        const haystack = `${rc.args} ${JSON.stringify(rc.subject ?? {})}`.toLowerCase()
        let bestScore = 0
        sitesForTool.forEach((tn, si) => {
          let score = 0
          for (const h of siteHints[si]) if (haystack.includes(h)) score += h.length
          if (score > bestScore) {
            bestScore = score
            target = tn
          }
        })
        if (!target) target = sitesForTool[rr++ % sitesForTool.length]
      }
      if (target) {
        const arr = extrasByNode.get(target.id) ?? []
        arr.push(idx)
        extrasByNode.set(target.id, arr)
      }
    })
  }

  for (const [tnId, extras] of extrasByNode) {
    const tn = byId.get(tnId)
    if (!tn || !tn.call || !extras.length) continue
    let bytes = tn.call.outputBytes ?? 0
    let minS = tn.call.start ?? Infinity
    let maxE = tn.call.end ?? -Infinity
    const group: CodemodeCall[] = [tn.call]
    for (const idx of extras) {
      claimed.add(idx)
      const rc = collapsedRuntime[idx]
      group.push(rc)
      bytes += rc.outputBytes ?? 0
      if (rc.start !== undefined && rc.start < minS) minS = rc.start
      if (rc.end !== undefined && rc.end > maxE) maxE = rc.end
    }
    batchMembers.set(tn.id, group)
    tn.batchCount = 1 + extras.length
    tn.batchBytes = bytes
    tn.batchMs = Number.isFinite(minS) && Number.isFinite(maxE) ? Math.max(0, maxE - minS) : tn.call.durationMs
  }

  // Drop unmatched non-tool runtime helper calls like `models.getAvailableOfType` ONLY if they have no downstream consumers
  const unusedHelpers = new Set<string>()
  for (const n of nodes) {
    if (n.kind === "tool" && !n.call && n.toolName?.startsWith("models.get")) {
      const hasOut = edges.some((e) => e.from === n.id) || returns.some((r) => r.from === n.id)
      if (!hasOut) unusedHelpers.add(n.id)
    }
  }
  const finalNodes = unusedHelpers.size ? nodes.filter((n) => !unusedHelpers.has(n.id)) : nodes
  const finalNodeIds = new Set(finalNodes.map((n) => n.id))
  const finalEdges = unusedHelpers.size ? edges.filter((e) => finalNodeIds.has(e.from) && finalNodeIds.has(e.to)) : edges

  // Represent any remaining unclaimed dynamic runtime call (wired sequentially onto the effect spine so it's never orphaned)
  let orderGroup = startOrderGroup
  let prevRtId: string | undefined = finalNodes.length ? finalNodes[finalNodes.length - 1].id : undefined
  collapsedRuntime.forEach((rc, idx) => {
    if (claimed.has(idx)) return
    const id = nextId("rt")
    finalNodes.push({
      id,
      kind: "tool",
      opClass: "expr",
      sym: "○",
      opLabel: rc.name,
      source: rc.args,
      line: 1,
      toolName: rc.name,
      call: rc,
      orderGroup: ++orderGroup,
    })
    if (prevRtId) {
      finalEdges.push({ id: `e_${finalEdges.length + 1}`, from: prevRtId, to: id, kind: "effect" })
    }
    prevRtId = id
  })

  return { finalNodes, finalEdges, batchMembers }
}

/** Expand structured `tools.bash` calls (for-loops, pipelines, && chains, python heredocs) into nested stages. */
export function expandBashSubcircuits(
  finalNodes: DataflowNode[],
  finalEdges: DataflowEdge[],
  returns: ReturnEntry[],
  normToolName: (name: string) => string,
  nextId: (prefix: string) => string,
  constStrings?: Map<string, string>,
) {
  const bashToExpand = finalNodes.filter((n) => n.kind === "tool" && normToolName(n.toolName || n.opLabel) === "bash")
  for (const bn of bashToExpand) {
    // Prefer full untruncated AST source over runtime `call.args` (which is truncated at ~200 chars in logs)
    const srcCmd = extractBashCommand(bn.source, constStrings)
    const callCmd = bn.call?.args ? extractBashCommand(bn.call.args) : null
    const cmd = srcCmd || callCmd
    if (!cmd) continue
    const stages = parseBashSubcircuit(cmd)
    if (!stages || (stages.length < 2 && !stages.some((st) => !!st.sqlPlan))) continue
    const ids = stages.map(() => nextId("sh"))
    const outId = ids[Math.max(0, stages.findIndex((st) => st.isOut))]
    for (const e of finalEdges) if (e.from === bn.id) e.from = outId
    for (const r of returns) if (r.from === bn.id) r.from = outId
    stages.forEach((st, i) => {
      finalNodes.push({
        id: ids[i],
        kind: st.kind,
        opClass: st.opClass,
        sym: st.sym,
        varName: ids[i] === outId ? bn.varName : st.varName,
        opLabel: st.opLabel,
        detail: st.detail,
        source: st.source,
        line: bn.line,
        staticIterations: st.staticIterations,
        iterLabels: st.iterLabels,
        explicitLoopBodyIds: st.loopBodyIdxs?.map((bi) => ids[bi]).filter(Boolean),
        sqlPlan: st.sqlPlan,
        orderGroup: bn.orderGroup,
      })
      for (const from of st.from.length ? st.from.map((f) => ids[f]) : [bn.id]) {
        finalEdges.push({ id: `e_${finalEdges.length + 1}`, from, to: ids[i], kind: st.edgeKind ?? "data", label: st.edgeLabel })
      }
    })
  }
}

/**
 * Fallback SQL AST unpacking for non-bash nodes that contain embedded SQL (e.g. `tools.sql` before a DuckDB profile
 * arrives, or JS expressions calling `db.prepare("SELECT ...")` / holding a SQL query string).
 */
export function attachEmbeddedSql(finalNodes: DataflowNode[], constStrings?: Map<string, string>) {
  for (const n of finalNodes) {
    if (n.call?.sqlPlan || n.sqlPlan) continue
    if (n.id.startsWith("sh_")) continue
    if (n.kind === "loop" || n.kind === "gate" || n.opClass === "gather") continue
    const tool = n.call?.name ?? n.toolName
    if (tool === "bash") continue
    const engine: "duckdb" | "sqlite" = tool === "sql" ? "duckdb" : "sqlite"
    // Prefer full AST `n.source` before potentially truncated `n.call?.args`
    for (const src of [n.source, n.call?.args]) {
      if (!src || src.length < 16) continue
      if (tool === "sql" || /\b(?:select|with|insert\s+into|update\s+\w+\s+set|delete\s+from|copy\s*\()\b/i.test(src)) {
        const plan = extractFirstSqlPlan(src, engine, constStrings)
        if (plan) {
          n.sqlPlan = plan
          break
        }
      }
    }
  }
}
