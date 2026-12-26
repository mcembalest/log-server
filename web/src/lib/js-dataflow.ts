// Zero-dependency JavaScript AST parser & dataflow circuit extractor for Codemode wiring diagrams.
// Parses an async codemode script body into a symmetric monoidal dataflow graph:
//   - effectful tool / SQL / Sys1 nodes (matched 1-to-1 with runtime CodemodeCall telemetry)
//   - pure JS transform nodes (matchAll, map, flatMap, filter, reduce, slice, split, sort, parse, fn)
//   - multi-input join / set-diff gates (in-degree >= 2: set diff \, intersect ∩, combine ⋈)
//   - conditional / Chow gates (if / ternary ◇) and loop scopes (for / while ↻)
//   - monoidal copy spiders (out-degree >= 2: Δ ×k) and return collector bundles.
import { collapseSys1Calls } from "@/components/Sys1Wiring"
import type { CodemodeCall } from "@/components/CodemodeBox"
import {
  attachEmbeddedSql,
  attachLoopProgress,
  bindRuntimeCalls,
  expandBashSubcircuits,
  inferStaticLoopCount,
} from "@/lib/js-dataflow-runtime"
import { parseScript, type Expr, type Pattern, type Stmt } from "@/lib/js-ast"
import {
  classifyPureExpr,
  cleanSnippet,
  collectFreeVars,
  collectHelpersAndConsts,
  detectCatalogLookup,
  detectPromiseAll,
  detectWrappedToolCall,
  findNestedToolCalls,
  scanLoopBodyVars,
  trivialPassThrough,
} from "@/lib/js-dataflow-classify"
import type {
  DataflowEdge,
  DataflowNode,
  DataflowNodeKind,
  JsDataflowGraph,
  LoopProgress,
  PureOpClass,
  ReturnEntry,
} from "@/lib/js-dataflow-types"

export type { DataflowEdge, DataflowNode, DataflowNodeKind, JsDataflowGraph, LoopProgress, PureOpClass, ReturnEntry }

// ============================================================================
// 4. Dataflow Graph Construction + Runtime Call Telemetry Binding
// ============================================================================

const normToolName = (name: string): string => {
  const low = name.toLowerCase()
  if (low.includes("classify") || low === "sys1") return "sys1"
  if (low.includes("llm_query") || low.includes("complete")) return "sys2"
  if (low.includes("generateimage")) return "generateimages"
  return low.replace(/^tools\.|^models\./, "")
}

export function buildJsDataflow(code: string, runtimeCalls: CodemodeCall[] = []): JsDataflowGraph {
  const collapsedRuntime = collapseSys1Calls(runtimeCalls)
  const { stmts, ok } = parseScript(code)

  const nodes: DataflowNode[] = []
  const edges: DataflowEdge[] = []
  const returns: ReturnEntry[] = []
  const returnKeys: string[] = []
  const pushReturn = (entry: ReturnEntry) => {
    if (entry.key) {
      if (returns.some((r) => r.key === entry.key && r.from === entry.from)) return
      let key = entry.key
      if (returns.some((r) => r.key === key)) {
        // Early + final return with same key: keep unique key label so wire labels never collide
        let n = 2
        while (returns.some((r) => r.key === `${key}#${n}`)) n++
        key = `${key}#${n}`
      }
      if (!returnKeys.includes(entry.key)) returnKeys.push(entry.key)
      returns.push({ ...entry, key })
    } else {
      if (returns.some((r) => !r.key && r.from === entry.from)) return
      returns.push(entry)
    }
  }

  // varName -> producing node id
  const env = new Map<string, string>()
  const { helperFns, helperTools, constStrings } = collectHelpersAndConsts(stmts, code)
  // Track static/config objects, literal array lengths, and mutated object properties
  const staticConsts = new Set<string>()
  const constArrayLens = new Map<string, number>()
  const objProps = new Map<string, Array<{ key: string; from: string }>>()

  let seq = 0
  let pGroup = 0
  let orderGroup = 0
  const nextId = (prefix: string) => `${prefix}_${++seq}`

  const addEdge = (from: string, to: string, kind: DataflowEdge["kind"], label?: string, portIndex?: number) => {
    if (from === to) return
    if (edges.some((e) => e.from === from && e.to === to && e.kind === kind)) return
    edges.push({ id: `e_${edges.length + 1}`, from, to, kind, label, portIndex })
  }

  const wireInputs = (targetId: string, varNames: string[], kind: DataflowEdge["kind"] = "data") => {
    const seen = new Set<string>()
    let port = 0
    for (const v of varNames) {
      const fromId = env.get(v)
      if (!fromId || seen.has(fromId)) continue
      seen.add(fromId)
      addEdge(fromId, targetId, kind, v, port++)
    }
  }

  // Track last effectful node(s) so side-effect statements without JS var wires keep causal order
  let lastEffectIds: string[] = []

  const bindPatternToNode = (pat: Pattern, nodeId: string) => {
    if (pat.type === "Id") {
      env.set(pat.name, nodeId)
    } else if (pat.type === "Arr") {
      for (const el of pat.elems) if (el) bindPatternToNode(el, nodeId)
    } else {
      for (const pr of pat.props) bindPatternToNode(pr.target, nodeId)
    }
  }

  /** Expand simple `${constVar}` interpolations in helper bash/SQL calls so subcircuit unpackers see concrete values. */
  const resolveConstInterpolations = (srcSlice: string): string => {
    if (!constStrings.size || !srcSlice.includes("${")) return srcSlice
    return srcSlice.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (m, k) => (constStrings.has(k) ? constStrings.get(k)! : m))
  }

  const createToolNode = (
    tc: { toolName: string; callExpr: Expr; viaHelper?: string },
    varName: string | undefined,
    parallelGroup?: number,
    extraInputVars?: string[],
    controlFrom?: { id: string; label?: string },
  ): DataflowNode => {
    const id = nextId("tool")
    const rawSlice = code.slice(tc.callExpr.start, tc.callExpr.end)
    const srcSlice = tc.viaHelper ? resolveConstInterpolations(rawSlice) : rawSlice
    const inputs = extraInputVars ?? collectFreeVars(tc.callExpr, env)
    const node: DataflowNode = {
      id,
      kind: "tool",
      opClass: "expr",
      sym: "○",
      varName,
      opLabel: tc.toolName,
      source: srcSlice,
      line: tc.callExpr.line,
      toolName: tc.toolName,
      parallelGroup,
      orderGroup,
    }
    nodes.push(node)
    if (controlFrom) addEdge(controlFrom.id, id, "control", controlFrom.label)
    if (inputs.length > 0) {
      wireInputs(id, inputs)
    } else if (lastEffectIds.length > 0 && !controlFrom) {
      for (const prev of lastEffectIds) addEdge(prev, id, "effect")
    }
    if (varName) env.set(varName, id)
    return node
  }

  /** Emit a tool node plus optional outer pure transform when a tool call is wrapped (e.g. `JSON.parse(await tools.read(...))`). */
  const emitWrappedTool = (
    wrapped: { tool: { toolName: string; callExpr: Expr; viaHelper?: string }; hasOuterTransform: boolean },
    outerExpr: Expr,
    varName: string | undefined,
    parallelGroup?: number,
    controlFrom?: { id: string; label?: string },
  ): DataflowNode => {
    const toolNode = createToolNode(wrapped.tool, wrapped.hasOuterTransform ? undefined : varName, parallelGroup, undefined, controlFrom)
    if (!wrapped.hasOuterTransform) return toolNode
    const cl = classifyPureExpr(outerExpr, code, [toolNode.opLabel], helperFns)
    const id = nextId(cl.kind === "join" ? "join" : cl.kind === "gate" ? "gate" : "op")
    const opNode: DataflowNode = {
      id,
      kind: cl.kind,
      opClass: cl.opClass,
      sym: cl.sym,
      varName,
      opLabel: cl.opLabel,
      detail: cl.detail,
      source: code.slice(outerExpr.start, outerExpr.end),
      line: outerExpr.line,
      parallelGroup,
      orderGroup,
    }
    nodes.push(opNode)
    addEdge(toolNode.id, id, "data", toolNode.varName || toolNode.opLabel)
    if (varName) env.set(varName, id)
    return opNode
  }

  /** Emit a `Promise.all(arr.map(...))` scatter -> tool chain -> gather subgraph, returning its output node. */
  const emitPromiseAllMap = (
    paMap: { target: Expr; arrow: Extract<Expr, { type: "Arrow" }> },
    vName: string | undefined,
    pg: number,
    srcSlice: string,
    line: number,
    controlFrom?: { id: string; label?: string },
  ): DataflowNode => {
    const arrVars = collectFreeVars(paMap.target, env)
    const arrLabel = cleanSnippet(code.slice(paMap.target.start, paMap.target.end), 20)
    const nestedTools = findNestedToolCalls(paMap.arrow.body, helperTools)
    if (nestedTools.length > 0) {
      const scId = nextId("op")
      nodes.push({
        id: scId,
        kind: "transform",
        opClass: "scatter",
        sym: "⊗",
        opLabel: "scatter",
        detail: `${arrLabel}.map`,
        source: srcSlice,
        line,
        parallelGroup: pg,
        orderGroup,
      })
      if (controlFrom) addEdge(controlFrom.id, scId, "control", controlFrom.label)
      wireInputs(scId, arrVars)
      orderGroup++
      let prevId: string = scId
      for (let k = 0; k < nestedTools.length; k++) {
        const nt = nestedTools[k]
        const ownVars = collectFreeVars(nt.callExpr, env)
        const node = createToolNode(nt, undefined, pg, ownVars, undefined)
        addEdge(prevId, node.id, k === 0 ? "control" : "data", k === 0 ? "⊗" : undefined)
        prevId = node.id
      }
      orderGroup++
      const gaId = nextId("join")
      const gaNode: DataflowNode = {
        id: gaId,
        kind: "join",
        opClass: "gather",
        sym: "⊕",
        varName: vName,
        opLabel: "gather",
        detail: `Promise.all(${arrLabel})`,
        source: srcSlice,
        line,
        orderGroup,
      }
      nodes.push(gaNode)
      addEdge(prevId, gaId, "data", "collect")
      if (vName) env.set(vName, gaId)
      return gaNode
    }
    const bodyVars = collectFreeVars(paMap.arrow, env)
    const allVars = Array.from(new Set([...arrVars, ...bodyVars]))
    const id = nextId("op")
    const node: DataflowNode = {
      id,
      kind: "transform",
      opClass: "map",
      sym: "↦",
      varName: vName,
      opLabel: "Promise.all(map)",
      detail: arrVars[0],
      source: srcSlice,
      line,
      parallelGroup: pg,
      orderGroup,
    }
    nodes.push(node)
    if (controlFrom) addEdge(controlFrom.id, id, "control", controlFrom.label)
    wireInputs(id, allVars)
    if (vName) env.set(vName, id)
    return node
  }

  /** Record a property mutation (`obj.prop = node`) so later `return obj` or reads wire cleanly. */
  const recordObjProp = (objName: string, propKey: string, nodeId: string) => {
    const list = objProps.get(objName) ?? []
    list.push({ key: propKey, from: nodeId })
    objProps.set(objName, list)
  }

  const processStmts = (list: Stmt[], controlFrom?: { id: string; label?: string }) => {
    for (const s of list) {
      if (s.type === "FuncDecl") continue

      if (s.type === "VarDecl") {
        for (const d of s.decls) {
          if (!d.init) continue
          const init = d.init
          // Skip pure helper arrow definitions
          if (d.pat.type === "Id" && init.type === "Arrow") continue

          // Case 1: Promise.all([...]) or Promise.all(arr.map(...))
          const pa = detectPromiseAll(init)
          if (pa) {
            orderGroup++
            const pg = ++pGroup
            if (pa.kind === "array") {
              const patNames: (string | undefined)[] =
                d.pat.type === "Arr"
                  ? d.pat.elems.map((el) => (el && el.type === "Id" ? el.name : undefined))
                  : []
              const created: DataflowNode[] = []
              pa.items.forEach((item, idx) => {
                const vName = patNames[idx]
                const innerPa = detectPromiseAll(item)
                if (innerPa && innerPa.kind === "map") {
                  const subPg = ++pGroup
                  created.push(
                    emitPromiseAllMap(innerPa, vName, subPg, code.slice(item.start, Math.min(item.end, item.start + 180)), item.line, controlFrom),
                  )
                  return
                }
                const wrapped = detectWrappedToolCall(item, helperTools)
                const cat = !wrapped ? detectCatalogLookup(item) : null
                if (wrapped) {
                  created.push(emitWrappedTool(wrapped, item, vName, pg, controlFrom))
                } else if (cat) {
                  const id = nextId("op")
                  const node: DataflowNode = {
                    id,
                    kind: "transform",
                    opClass: "fn",
                    sym: "◆",
                    varName: vName,
                    opLabel: "models",
                    detail: cat.arg || cat.fn,
                    source: code.slice(item.start, item.end),
                    line: item.line,
                    parallelGroup: pg,
                    orderGroup,
                  }
                  nodes.push(node)
                  if (vName) env.set(vName, id)
                  created.push(node)
                } else {
                  const inputs = collectFreeVars(item, env)
                  const cl = classifyPureExpr(item, code, inputs, helperFns)
                  const id = nextId("op")
                  const node: DataflowNode = {
                    id,
                    kind: cl.kind,
                    opClass: cl.opClass,
                    sym: cl.sym,
                    varName: vName,
                    opLabel: cl.opLabel,
                    detail: cl.detail,
                    source: code.slice(item.start, item.end),
                    line: item.line,
                    parallelGroup: pg,
                    orderGroup,
                  }
                  nodes.push(node)
                  if (controlFrom) addEdge(controlFrom.id, id, "control", controlFrom.label)
                  wireInputs(id, inputs)
                  if (vName) env.set(vName, id)
                  created.push(node)
                }
              })
              // If bound to a single variable (not array-destructured), bind a gather node or first
              if (d.pat.type === "Id" && created.length > 0) {
                if (created.length === 1) {
                  env.set(d.pat.name, created[0].id)
                } else {
                  const gid = nextId("gather")
                  nodes.push({
                    id: gid,
                    kind: "bundle",
                    opClass: "bundle",
                    sym: "⊗",
                    varName: d.pat.name,
                    opLabel: `all ×${created.length}`,
                    source: code.slice(s.start, s.end),
                    line: s.line,
                    orderGroup,
                  })
                  created.forEach((c, idx) => addEdge(c.id, gid, "data", c.varName, idx))
                  env.set(d.pat.name, gid)
                }
              }
              const toolCreated = created.filter((c) => c.kind === "tool" || c.opClass === "gather").map((c) => c.id)
              if (toolCreated.length) lastEffectIds = toolCreated
            } else {
              // Promise.all(arr.map(async (it) => ...)): explicit Scatter (⊗) -> parallel Sys1/Sys2/tool kernel -> Gather (⊕)
              const vName = d.pat.type === "Id" ? d.pat.name : undefined
              const outNode = emitPromiseAllMap(pa, vName, pg, code.slice(s.start, Math.min(s.end, s.start + 180)), s.line, controlFrom)
              if (!vName) bindPatternToNode(d.pat, outNode.id)
              if (outNode.opClass === "gather") lastEffectIds = [outNode.id]
            }
            continue
          }

          // Case 2: Direct or wrapped tool / model call or local model catalog lookup
          const wrapped = detectWrappedToolCall(init, helperTools)
          if (wrapped) {
            orderGroup++
            const vName = d.pat.type === "Id" ? d.pat.name : undefined
            const node = emitWrappedTool(wrapped, init, vName, undefined, controlFrom)
            if (d.pat.type !== "Id") bindPatternToNode(d.pat, node.id)
            lastEffectIds = [node.id]
            continue
          }
          const cat = detectCatalogLookup(init)
          if (cat) {
            const vName = d.pat.type === "Id" ? d.pat.name : undefined
            const id = nextId("op")
            nodes.push({
              id,
              kind: "transform",
              opClass: "fn",
              sym: "◆",
              varName: vName,
              opLabel: "models",
              detail: cat.arg || cat.fn,
              source: code.slice(s.start, s.end),
              line: s.line,
              orderGroup,
            })
            bindPatternToNode(d.pat, id)
            continue
          }

          // Case 2b: Conditional ternary with a tool call in either branch (`cond ? await tools.foo(...) : null`)
          if (init.type === "Cond") {
            const cw = detectWrappedToolCall(init.cons, helperTools)
            const aw = detectWrappedToolCall(init.alt, helperTools)
            if (cw || aw) {
              orderGroup++
              const testVars = collectFreeVars(init.test, env)
              const testSrc = cleanSnippet(code.slice(init.test.start, init.test.end), 26)
              const isChow = /\b(conf|prob|score|uncertain|threshold)\b|\bp\s*[<>]=?\s*0?\.\d/i.test(testSrc)
              const gid = nextId("gate")
              nodes.push({
                id: gid,
                kind: "gate",
                opClass: isChow ? "chow" : "branch",
                sym: "◇",
                opLabel: isChow ? "Chow" : "branch",
                detail: testSrc,
                source: code.slice(s.start, Math.min(s.end, s.start + 180)),
                line: s.line,
                orderGroup,
              })
              if (controlFrom) addEdge(controlFrom.id, gid, "control", controlFrom.label)
              wireInputs(gid, testVars)
              const vName = d.pat.type === "Id" ? d.pat.name : undefined
              const created: DataflowNode[] = []
              if (cw) created.push(emitWrappedTool(cw, init.cons, aw ? undefined : vName, undefined, { id: gid, label: "T" }))
              if (aw) created.push(emitWrappedTool(aw, init.alt, cw ? undefined : vName, undefined, { id: gid, label: "F" }))
              if (created.length === 2) {
                const mid = nextId("join")
                nodes.push({
                  id: mid,
                  kind: "join",
                  opClass: "gather",
                  sym: "⊕",
                  varName: vName,
                  opLabel: "merge",
                  source: code.slice(s.start, Math.min(s.end, s.start + 180)),
                  line: s.line,
                  orderGroup,
                })
                created.forEach((c) => addEdge(c.id, mid, "data"))
                bindPatternToNode(d.pat, mid)
                lastEffectIds = [mid]
              } else if (created.length === 1) {
                bindPatternToNode(d.pat, created[0].id)
                lastEffectIds = [created[0].id]
              }
              continue
            }
          }

          // Case 2c: Compound expression containing inline tool call(s) (e.g. `{ ...JSON.parse(await tools.read(...)), ... }`)
          const inlineTools = init.type !== "Cond" ? findNestedToolCalls(init, helperTools) : []
          if (inlineTools.length > 0) {
            orderGroup++
            const vName = d.pat.type === "Id" ? d.pat.name : undefined
            const created = inlineTools.map((nt) => createToolNode(nt, undefined, undefined, undefined, controlFrom))
            const cid = nextId("join")
            nodes.push({
              id: cid,
              kind: created.length > 1 ? "join" : "transform",
              opClass: created.length > 1 ? "join" : "parse",
              sym: created.length > 1 ? "⋈" : "{}",
              varName: vName,
              opLabel: created.length > 1 ? "merge" : classifyPureExpr(init, code, [created[0].opLabel], helperFns).opLabel,
              detail: vName,
              source: code.slice(s.start, Math.min(s.end, s.start + 180)),
              line: s.line,
              orderGroup,
            })
            created.forEach((c, idx) => addEdge(c.id, cid, "data", c.varName || c.opLabel, idx))
            bindPatternToNode(d.pat, cid)
            lastEffectIds = [cid]
            continue
          }

          // Case 3: Pure JS expression referencing upstream dataflow variables
          const inputs = collectFreeVars(init, env)
          if (inputs.length > 0) {
            // If it's a trivial alias `const b = a`, just alias without cluttering!
            if (init.type === "Id" && env.has(init.name) && d.pat.type === "Id") {
              env.set(d.pat.name, env.get(init.name)!)
              continue
            }
            const cl = classifyPureExpr(init, code, inputs, helperFns)
            const vName = d.pat.type === "Id" ? d.pat.name : undefined
            const id = nextId(cl.kind === "join" ? "join" : cl.kind === "gate" ? "gate" : "op")
            const node: DataflowNode = {
              id,
              kind: cl.kind,
              opClass: cl.opClass,
              sym: cl.sym,
              varName: vName,
              opLabel: cl.opLabel,
              detail: cl.detail,
              source: code.slice(s.start, s.end),
              line: s.line,
              orderGroup,
            }
            nodes.push(node)
            if (controlFrom) addEdge(controlFrom.id, id, "control", controlFrom.label)
            wireInputs(id, inputs)
            bindPatternToNode(d.pat, id)
          } else if (d.pat.type === "Id") {
            staticConsts.add(d.pat.name)
            if (init.type === "Arr" && init.elems.length > 0) constArrayLens.set(d.pat.name, init.elems.length)
          }
        }
        continue
      }

      if (s.type === "If") {
        const testVars = collectFreeVars(s.test, env)
        const thenTools = findNestedToolCalls(s.cons, helperTools)
        const altTools = s.alt ? findNestedToolCalls(s.alt, helperTools) : []
        if (testVars.length > 0 || thenTools.length > 0 || altTools.length > 0) {
          const testSrc = cleanSnippet(code.slice(s.test.start, s.test.end), 28)
          const isChow = /\b(conf|prob|score|uncertain|threshold)\b|\bp\s*[<>]=?\s*0?\.\d/i.test(testSrc)
          const gid = nextId("gate")
          nodes.push({
            id: gid,
            kind: "gate",
            opClass: isChow ? "chow" : "branch",
            sym: "◇",
            opLabel: isChow ? "Chow gate" : "if",
            detail: testSrc,
            source: code.slice(s.start, Math.min(s.end, s.start + 220)),
            line: s.line,
            orderGroup,
          })
          if (controlFrom) addEdge(controlFrom.id, gid, "control", controlFrom.label)
          wireInputs(gid, testVars)
          if (!testVars.length && lastEffectIds.length && !controlFrom) {
            for (const prev of lastEffectIds) addEdge(prev, gid, "effect")
          }
          const hasAlt = !!(s.alt && s.alt.length > 0)
          processStmts(s.cons, { id: gid, label: hasAlt ? "T" : undefined })
          if (s.alt) processStmts(s.alt, { id: gid, label: "F" })
        }
        continue
      }

      if (s.type === "ForOf" || s.type === "For" || s.type === "While") {
        // Collect upstream variables read inside loop header + body (recursing into nested loops & gates), and outer arrays/vars gathered into
        const loopVars = new Set<string>()
        const mutatedOuter = new Set<string>()
        const headerExpr = s.type === "ForOf" ? s.right : s.test
        if (headerExpr) collectFreeVars(headerExpr, env).forEach((v) => loopVars.add(v))
        scanLoopBodyVars(s.body, env, staticConsts, loopVars, mutatedOuter)
        const nestedTools = findNestedToolCalls(s.body, helperTools)
        if (loopVars.size > 0 || nestedTools.length > 0 || mutatedOuter.size > 0) {
          const lid = nextId("loop")
          const targetVar = Array.from(mutatedOuter)[0]
          const hdr =
            s.type === "ForOf"
              ? `for (${s.leftName} of ${cleanSnippet(code.slice(s.right.start, s.right.end), 18)})`
              : s.type === "While"
                ? `while (${cleanSnippet(code.slice(s.test.start, s.test.end), 20)})`
                : s.test
                  ? `for (${cleanSnippet(code.slice(s.test.start, s.test.end), 20)})`
                  : "for loop"
          nodes.push({
            id: lid,
            kind: "loop",
            opClass: "loop",
            sym: "↻",
            varName: targetVar,
            opLabel: "loop",
            detail: hdr,
            source: code.slice(s.start, Math.min(s.end, s.start + 220)),
            line: s.line,
            staticIterations: inferStaticLoopCount(s, code, constArrayLens),
            orderGroup,
          })
          if (controlFrom) addEdge(controlFrom.id, lid, "control", controlFrom.label)
          wireInputs(lid, Array.from(loopVars))
          if (loopVars.size === 0 && lastEffectIds.length > 0 && !controlFrom) {
            for (const prev of lastEffectIds) addEdge(prev, lid, "effect")
          }
          // Bind loop iteration variable(s) into scoped `env` so pure transforms inside the body wire to the loop!
          const savedEnv = new Map<string, string | undefined>()
          const loopBindings: string[] = []
          if (s.type === "ForOf") {
            for (const tok of s.leftName.replace(/[[\]{}]/g, "").split(",")) {
              const nm = tok.split(":").pop()?.trim()
              if (nm && /^[A-Za-z_$][\w$]*$/.test(nm)) loopBindings.push(nm)
            }
          } else if (s.type === "For" && s.init?.type === "VarDecl") {
            for (const d of s.init.decls) {
              if (d.pat.type === "Id") loopBindings.push(d.pat.name)
            }
          }
          for (const b of loopBindings) {
            savedEnv.set(b, env.get(b))
            env.set(b, lid)
          }
          // Recursively process loop body so nested loops, Promise.all scatter/gather, Chow gates, and Sys1/Sys2 harmony all appear!
          orderGroup++
          const beforeCount = nodes.length
          processStmts(s.body, { id: lid, label: "↻" })
          // Restore loop-scoped bindings
          for (const [b, prev] of savedEnv) {
            if (prev === undefined) env.delete(b)
            else env.set(b, prev)
          }
          let bodyAdded = nodes.slice(beforeCount)
          // Ensure non-empty pure JS loops (e.g. only `.push(...)` or assignments) always show a body step
          if (bodyAdded.length === 0 && s.body.length > 0) {
            const firstStmt = s.body[0]
            const bid = nextId("op")
            const bodyNode: DataflowNode = {
              id: bid,
              kind: "transform",
              opClass: mutatedOuter.size ? "gather" : "expr",
              sym: mutatedOuter.size ? "⊕" : "↦",
              varName: targetVar,
              opLabel: mutatedOuter.size ? `${targetVar}.push` : "step",
              detail: cleanSnippet(code.slice(firstStmt.start, Math.min(firstStmt.end, firstStmt.start + 60)), 26),
              source: code.slice(firstStmt.start, Math.min(firstStmt.end, firstStmt.start + 160)),
              line: firstStmt.line,
              orderGroup,
            }
            nodes.push(bodyNode)
            addEdge(lid, bid, "control", "↻")
            bodyAdded = [bodyNode]
          }
          const lastBodyId = bodyAdded.length ? bodyAdded[bodyAdded.length - 1].id : lid
          if (mutatedOuter.size > 0 && bodyAdded.length > 0) {
            orderGroup++
            for (const mv of mutatedOuter) {
              const gid = nextId("join")
              nodes.push({
                id: gid,
                kind: "join",
                opClass: "gather",
                sym: "⊕",
                varName: mv,
                opLabel: "gather",
                detail: `${mv}.push(…)`,
                source: code.slice(s.start, Math.min(s.end, s.start + 180)),
                line: s.line,
                orderGroup,
              })
              addEdge(lastBodyId, gid, "data", "collect")
              env.set(mv, gid)
            }
          } else {
            for (const mv of mutatedOuter) env.set(mv, lastBodyId)
          }
          lastEffectIds = [lastBodyId]
        }
        continue
      }

      if (s.type === "Try") {
        processStmts(s.block, controlFrom)
        if (s.handler) processStmts(s.handler, controlFrom)
        if (s.finalizer) processStmts(s.finalizer, controlFrom)
        continue
      }

      if (s.type === "Block") {
        processStmts(s.body, controlFrom)
        continue
      }

      if (s.type === "ExprStmt") {
        const e = s.expr
        // Direct or wrapped top-level `await tools.bash(...)` / `await tools.write(...)` / `await run(...)`
        const wrapped = detectWrappedToolCall(e, helperTools)
        if (wrapped) {
          orderGroup++
          const node = emitWrappedTool(wrapped, e, undefined, undefined, controlFrom)
          lastEffectIds = [node.id]
          continue
        }
        // `await Promise.all([...])` or `await Promise.all(arr.map(...))` as bare statement
        const pa = detectPromiseAll(e)
        if (pa) {
          orderGroup++
          const pg = ++pGroup
          if (pa.kind === "array") {
            const created: string[] = []
            for (const item of pa.items) {
              const iw = detectWrappedToolCall(item, helperTools)
              if (iw) created.push(emitWrappedTool(iw, item, undefined, pg, controlFrom).id)
            }
            if (created.length) lastEffectIds = created
          } else {
            const outNode = emitPromiseAllMap(pa, undefined, pg, code.slice(s.start, Math.min(s.end, s.start + 180)), s.line, controlFrom)
            lastEffectIds = [outNode.id]
          }
          continue
        }
        // Array accumulation `arr.push(await tools.X(...))` or `arr.push(expr)`
        if (e.type === "Call" && e.callee.type === "Member" && e.callee.prop === "push" && e.callee.obj.type === "Id") {
          const arrName = e.callee.obj.name
          const firstArg = e.args[0]
          if (firstArg) {
            const pw = detectWrappedToolCall(firstArg, helperTools)
            if (pw) {
              orderGroup++
              const node = emitWrappedTool(pw, firstArg, undefined, undefined, controlFrom)
              recordObjProp(arrName, "push", node.id)
              lastEffectIds = [node.id]
              continue
            }
          }
        }
        // Reassignment `x = expr` OR nested property mutation `out.k1 = expr` / `out.hits[f] = expr`
        if (e.type === "Assign") {
          let rootLeft: Expr = e.left
          while (rootLeft.type === "Member") rootLeft = rootLeft.obj
          if (rootLeft.type === "Id") {
            const isMember = e.left.type === "Member"
            const objName = rootLeft.name
            const propKey =
              e.left.type === "Member"
                ? e.left.computed
                  ? cleanSnippet(code.slice(e.left.propExpr?.start ?? e.left.start, e.left.propExpr?.end ?? e.left.end), 16)
                  : e.left.prop
                : undefined
            const labelVar = isMember ? propKey : objName
            const aw = detectWrappedToolCall(e.right, helperTools)
            if (aw) {
              orderGroup++
              const node = emitWrappedTool(aw, e.right, isMember ? undefined : labelVar, undefined, controlFrom)
              if (isMember && propKey) {
                node.varName = propKey
                recordObjProp(objName, propKey, node.id)
              }
              lastEffectIds = [node.id]
            } else {
              const pt = trivialPassThrough(e.right, env)
              if (isMember && propKey && pt) {
                recordObjProp(objName, propKey, env.get(pt.varName)!)
              } else {
                const inputs = collectFreeVars(e.right, env)
                if (inputs.length > 0) {
                  const cl = classifyPureExpr(e.right, code, inputs, helperFns)
                  const id = nextId("op")
                  nodes.push({
                    id,
                    kind: cl.kind,
                    opClass: cl.opClass,
                    sym: cl.sym,
                    varName: labelVar,
                    opLabel: cl.opLabel,
                    detail: cl.detail,
                    source: code.slice(s.start, s.end),
                    line: s.line,
                    orderGroup,
                  })
                  if (controlFrom) addEdge(controlFrom.id, id, "control", controlFrom.label)
                  wireInputs(id, inputs)
                  if (isMember && propKey) recordObjProp(objName, propKey, id)
                  else env.set(objName, id)
                }
              }
            }
          }
        }
        continue
      }

      if (s.type === "Return" && s.arg) {
        const arg = s.arg
        const beforeReturns = returns.length
        // Direct or wrapped `return await tools.foo(...)`
        const rw = detectWrappedToolCall(arg, helperTools)
        if (rw) {
          orderGroup++
          const node = emitWrappedTool(rw, arg, undefined, undefined, controlFrom)
          pushReturn({ from: node.id })
          lastEffectIds = [node.id]
          continue
        }
        // Returning an object built via property mutations (`const out = {}; out.a = ...; return out;`)
        if (arg.type === "Id" && objProps.has(arg.name)) {
          const props = objProps.get(arg.name)!
          for (const pr of props) {
            pushReturn({ key: pr.key === "push" ? undefined : pr.key, from: pr.from })
          }
          const bound = env.get(arg.name)
          if (bound && !props.some((p) => p.from === bound)) {
            pushReturn({ from: bound })
          }
          continue
        }
        // Object literal return `{ verifyHead: ver.slice(0, 3200), unusedBibs, ... }`
        if (arg.type === "Obj") {
          for (const pr of arg.props) {
            if (pr.spread) {
              const sv = collectFreeVars(pr.value, env)
              for (const v of sv) {
                const nid = env.get(v)
                if (nid) pushReturn({ from: nid })
              }
              continue
            }
            if (!returnKeys.includes(pr.key)) returnKeys.push(pr.key)
            // Direct or wrapped tool call inside return object (`return { a: await tools.read(...), b: await run(...) }`)
            const propTool = detectWrappedToolCall(pr.value, helperTools)
            if (propTool) {
              orderGroup++
              const node = emitWrappedTool(propTool, pr.value, pr.key, undefined, controlFrom)
              pushReturn({ key: pr.key, from: node.id })
              lastEffectIds = [node.id]
              continue
            }
            if (pr.value.type === "Id" && !env.has(pr.value.name) && objProps.has(pr.value.name)) {
              for (const op of objProps.get(pr.value.name)!) {
                pushReturn({ key: `${pr.key}.${op.key}`, from: op.from })
              }
              continue
            }
            const pt = trivialPassThrough(pr.value, env)
            if (pt) {
              const nid = env.get(pt.varName)!
              pushReturn({ key: pr.key, from: nid, prop: pt.prop })
              continue
            }
            // Nested object bundle (e.g. `proseStats: { totalMainWords, aiGlueWords, ... }`)
            if (pr.value.type === "Obj") {
              const inputs = collectFreeVars(pr.value, env)
              if (inputs.length > 0) {
                const bid = nextId("bundle")
                nodes.push({
                  id: bid,
                  kind: "bundle",
                  opClass: "bundle",
                  sym: "{}",
                  varName: pr.key,
                  opLabel: `{${pr.value.props.length} keys}`,
                  detail: pr.value.props
                    .slice(0, 3)
                    .map((p) => p.key)
                    .join(", "),
                  source: code.slice(pr.value.start, pr.value.end),
                  line: pr.value.line,
                  isReturnProj: true,
                  orderGroup,
                })
                if (controlFrom) addEdge(controlFrom.id, bid, "control", controlFrom.label)
                wireInputs(bid, inputs)
                pushReturn({ key: pr.key, from: bid })
              }
              continue
            }
            // Projection / transform inline inside return object!
            const inputs = collectFreeVars(pr.value, env)
            if (inputs.length > 0) {
              const cl = classifyPureExpr(pr.value, code, inputs, helperFns)
              const pid = nextId("proj")
              nodes.push({
                id: pid,
                kind: cl.kind,
                opClass: cl.opClass,
                sym: cl.sym,
                varName: pr.key,
                opLabel: cl.opLabel,
                detail: cl.detail,
                source: `${pr.key}: ${code.slice(pr.value.start, pr.value.end)}`,
                line: pr.value.line,
                isReturnProj: true,
                orderGroup,
              })
              if (controlFrom) addEdge(controlFrom.id, pid, "control", controlFrom.label)
              wireInputs(pid, inputs)
              pushReturn({ key: pr.key, from: pid })
            }
          }
          if (returns.length === beforeReturns && lastEffectIds.length > 0) {
            for (const effId of lastEffectIds) pushReturn({ from: effId })
          }
          continue
        }
        // Single expression return (e.g. `return rows.rows.map(...)`)
        const pt = trivialPassThrough(arg, env)
        if (pt) {
          pushReturn({ from: env.get(pt.varName)!, prop: pt.prop })
        } else {
          const inputs = collectFreeVars(arg, env)
          if (inputs.length > 0) {
            const cl = classifyPureExpr(arg, code, inputs, helperFns)
            const pid = nextId("proj")
            nodes.push({
              id: pid,
              kind: cl.kind,
              opClass: cl.opClass,
              sym: cl.sym,
              opLabel: cl.opLabel,
              detail: cl.detail,
              source: code.slice(arg.start, arg.end),
              line: arg.line,
              isReturnProj: true,
              orderGroup,
            })
            wireInputs(pid, inputs)
            pushReturn({ from: pid })
          } else if (lastEffectIds.length > 0) {
            // Literal return (`return "ok"`) after side-effect calls: wire the final effect wave to RETURN
            for (const effId of lastEffectIds) pushReturn({ from: effId })
          }
        }
      }
    }
  }

  processStmts(stmts)

  // Match AST tool nodes to runtime CodemodeCall telemetry
  const { finalNodes, finalEdges, batchMembers } = bindRuntimeCalls(
    nodes,
    edges,
    returns,
    collapsedRuntime,
    normToolName,
    nextId,
    orderGroup,
  )

  // Expand structured `tools.bash` calls (for-loops, pipelines, && chains, python heredocs, sqlite3/duckdb SQL) into nested stages
  expandBashSubcircuits(finalNodes, finalEdges, returns, normToolName, nextId, constStrings)
  // Fallback SQL AST unpacking for non-bash nodes (e.g. static `tools.sql` or JS embedded SQL)
  attachEmbeddedSql(finalNodes, constStrings)

  // Pass 4: Compute live iteration, depth-stack & progress metrics across ALL loops (JS + bash/python sub-circuits)
  attachLoopProgress(finalNodes, finalEdges, batchMembers)

  // Compute outgoing data/return degree per node (for monoidal copy spiders Δ ×k)
  const outDegree: Record<string, number> = {}
  for (const e of finalEdges) {
    if (e.kind === "data") outDegree[e.from] = (outDegree[e.from] ?? 0) + 1
  }
  for (const r of returns) {
    outDegree[r.from] = (outDegree[r.from] ?? 0) + 1
  }

  const pureNodeCount = finalNodes.filter((n) => n.kind !== "tool").length
  const joinCount = finalNodes.filter((n) => n.kind === "join").length
  const spiderCount = Object.values(outDegree).filter((d) => d >= 2).length

  // Progressive discovery: switch to the full ASIC circuit when the script has genuine JS/polyglot dataflow
  // (pure transforms, multi-input joins, copy spiders, gates, loops, unpacked SQL plans, or return projections).
  const rich = ok && (pureNodeCount >= 1 || spiderCount >= 1 || finalNodes.some((n) => !!n.sqlPlan))

  return {
    nodes: finalNodes,
    edges: finalEdges,
    returns,
    returnKeys,
    pureNodeCount,
    joinCount,
    spiderCount,
    rich,
    outDegree,
    parsed: ok,
  }
}

