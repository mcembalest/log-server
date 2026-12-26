// Semantic AST classification helpers for Codemode JS dataflow extraction.
import type { Expr, Pattern, Stmt } from "@/lib/js-ast"
import type { DataflowNodeKind, PureOpClass } from "@/lib/js-dataflow-types"
import { extractStringLiterals } from "@/lib/sql-plan"

// ============================================================================
// 3. AST Inspection Helpers & Semantic Classification
// ============================================================================

const BUILTIN_GLOBALS = new Set([
  "tools",
  "models",
  "api",
  "Promise",
  "Array",
  "Object",
  "Math",
  "JSON",
  "String",
  "Number",
  "Boolean",
  "Set",
  "Map",
  "Date",
  "RegExp",
  "Error",
  "console",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "undefined",
  "null",
  "true",
  "false",
  "store",
  "load",
  "text",
  "image",
  "exit",
  "encodeURIComponent",
  "decodeURIComponent",
])

function calleePath(e: Expr): string {
  if (e.type === "Id") return e.name
  if (e.type === "Member" && !e.computed) return `${calleePath(e.obj)}.${e.prop}`
  return ""
}

function unwrapAwait(e: Expr): Expr {
  return e.type === "Await" ? unwrapAwait(e.arg) : e
}

/** Detect if an expression is a direct tool / model / api invocation (or local helper wrapper around one). */
export function detectToolCall(
  expr: Expr,
  helperTools?: Map<string, string>,
): { toolName: string; callExpr: Expr; viaHelper?: string } | null {
  const e = unwrapAwait(expr)
  if (e.type !== "Call") return null
  const p = calleePath(e.callee)
  if (p.startsWith("tools.")) return { toolName: p.slice(6), callExpr: e }
  if (p === "models.classify" || p === "models.generateImages" || p === "models.complete") return { toolName: p, callExpr: e }
  if (p === "api" || p === "load" || p === "store") return { toolName: p, callExpr: e }
  if (helperTools && e.callee.type === "Id" && helperTools.has(e.callee.name)) {
    return { toolName: helperTools.get(e.callee.name)!, callExpr: e, viaHelper: e.callee.name }
  }
  return null
}

/**
 * Detect tool calls wrapped in transparent envelopes (`.catch(...)`, `.output`, `.trim()`, `JSON.parse(await tools.read(...))`)
 * so the inner tool node still binds telemetry & unpacks sub-circuits, and meaningful outer transforms chain off it.
 */
export function detectWrappedToolCall(
  expr: Expr,
  helperTools?: Map<string, string>,
): { tool: { toolName: string; callExpr: Expr; viaHelper?: string }; hasOuterTransform: boolean } | null {
  const direct = detectToolCall(expr, helperTools)
  if (direct) return { tool: direct, hasOuterTransform: false }

  const e = unwrapAwait(expr)
  // Transparent suffix: `tools.read(...).catch(...)`, `(await tools.bash(...)).output`, `(...).trim()`
  if (e.type === "Member" && !e.computed) {
    const inner = detectWrappedToolCall(e.obj, helperTools)
    if (inner) return { tool: inner.tool, hasOuterTransform: inner.hasOuterTransform }
  }
  if (e.type === "Call" && e.callee.type === "Member" && !e.callee.computed) {
    const prop = e.callee.prop
    const inner = detectWrappedToolCall(e.callee.obj, helperTools)
    if (inner) {
      const transparent = prop === "catch" || prop === "finally" || prop === "trim"
      return { tool: inner.tool, hasOuterTransform: inner.hasOuterTransform || !transparent }
    }
  }
  // Outer wrapper call: `JSON.parse(await tools.read(...))`, `String(await tools.read(...))`
  if (e.type === "Call" && e.args.length >= 1) {
    const inner = detectWrappedToolCall(e.args[0], helperTools)
    if (inner) return { tool: inner.tool, hasOuterTransform: true }
  }
  // Fallback default: `(await tools.read(...).catch(() => "")) || ""`
  if (e.type === "Binary" && (e.op === "||" || e.op === "??")) {
    const inner = detectWrappedToolCall(e.left, helperTools)
    if (inner) return inner
  }
  return null
}

/** Detect synchronous local catalog lookups like models.getAvailableOfType("classifier") */
export function detectCatalogLookup(expr: Expr): { fn: string; arg?: string } | null {
  const e = unwrapAwait(expr)
  if (e.type !== "Call") return null
  const p = calleePath(e.callee)
  if (p === "models.getAvailableOfType" || p === "models.getModelsOfType" || p === "models.getModelOfType") {
    const a0 = e.args[0]
    const arg = a0?.type === "Lit" ? a0.raw.replace(/^["']|["']$/g, "") : undefined
    return { fn: p.slice(7), arg }
  }
  return null
}

/** Collect all free variable names referenced in an expression (excluding arrow parameters & globals) */
export function collectFreeVars(expr: Expr, env: Map<string, string>, bound: Set<string> = new Set(), out: string[] = []): string[] {
  const add = (name: string) => {
    if (!bound.has(name) && !BUILTIN_GLOBALS.has(name) && env.has(name) && !out.includes(name)) {
      out.push(name)
    }
  }
  const walkExpr = (e: Expr, b: Set<string>) => {
    switch (e.type) {
      case "Id":
        add(e.name)
        break
      case "Tpl":
        e.exprs.forEach((x) => walkExpr(x, b))
        break
      case "Arr":
        e.elems.forEach((x) => walkExpr(x, b))
        break
      case "Obj":
        e.props.forEach((p) => walkExpr(p.value, b))
        break
      case "Member":
        walkExpr(e.obj, b)
        if (e.computed && e.propExpr) walkExpr(e.propExpr, b)
        break
      case "Call":
        walkExpr(e.callee, b)
        e.args.forEach((a) => walkExpr(a, b))
        break
      case "New":
        walkExpr(e.callee, b)
        e.args.forEach((a) => walkExpr(a, b))
        break
      case "Await":
      case "Unary":
      case "Spread":
        walkExpr(e.arg, b)
        break
      case "Binary":
      case "Assign":
        walkExpr(e.left, b)
        walkExpr(e.right, b)
        break
      case "Cond":
        walkExpr(e.test, b)
        walkExpr(e.cons, b)
        walkExpr(e.alt, b)
        break
      case "Arrow": {
        const next = new Set(b)
        e.params.forEach((p) => next.add(p))
        if (Array.isArray(e.body)) walkStmts(e.body, next)
        else walkExpr(e.body, next)
        break
      }
    }
  }
  const walkStmts = (ss: Stmt[], b: Set<string>) => {
    const local = new Set(b)
    for (const s of ss) {
      if (s.type === "VarDecl") {
        for (const d of s.decls) {
          if (d.init) walkExpr(d.init, local)
          addPatToSet(d.pat, local)
        }
      } else if (s.type === "ExprStmt") walkExpr(s.expr, local)
      else if (s.type === "Return" && s.arg) walkExpr(s.arg, local)
      else if (s.type === "If") {
        walkExpr(s.test, local)
        walkStmts(s.cons, local)
        if (s.alt) walkStmts(s.alt, local)
      } else if (s.type === "ForOf") {
        walkExpr(s.right, local)
        const f = new Set(local)
        s.leftName.split(/,\s*/).forEach((x) => f.add(x))
        walkStmts(s.body, f)
      } else if (s.type === "For") {
        if (s.init) walkStmts([s.init], local)
        if (s.test) walkExpr(s.test, local)
        if (s.update) walkExpr(s.update, local)
        walkStmts(s.body, local)
      } else if (s.type === "While") {
        walkExpr(s.test, local)
        walkStmts(s.body, local)
      } else if (s.type === "Try") {
        walkStmts(s.block, local)
        if (s.handler) walkStmts(s.handler, local)
        if (s.finalizer) walkStmts(s.finalizer, local)
      } else if (s.type === "Block") {
        walkStmts(s.body, local)
      }
    }
  }
  walkExpr(expr, bound)
  return out
}

function addPatToSet(p: Pattern | null, s: Set<string>) {
  if (!p) return
  if (p.type === "Id") s.add(p.name)
  else if (p.type === "Arr") p.elems.forEach((e) => addPatToSet(e, s))
  else p.props.forEach((pr) => addPatToSet(pr.target, s))
}

/** Collect method chain steps inside an expression (innermost -> outermost) */
function extractMethodChain(expr: Expr): { methods: string[]; regexes: string[]; sliceArgs?: string } {
  const methods: string[] = []
  const regexes: string[] = []
  let sliceArgs: string | undefined

  const walk = (e: Expr) => {
    if (e.type === "Call") {
      if (e.callee.type === "Member" && !e.callee.computed) {
        walk(e.callee.obj)
        const m = e.callee.prop
        if (m !== "trim" || methods.length === 0) methods.push(m)
        if (m === "slice" && e.args.length) {
          sliceArgs = e.args
            .slice(0, 2)
            .map((a) => (a.type === "Lit" ? a.raw : "…"))
            .join(",")
        }
      } else {
        walk(e.callee)
      }
      for (const a of e.args) {
        if (a.type === "Lit" && a.kind === "regex") regexes.push(a.raw)
      }
    } else if (e.type === "Arr") {
      for (const el of e.elems) {
        if (el.type === "Spread") walk(el.arg)
        else walk(el)
      }
    } else if (e.type === "Member") {
      walk(e.obj)
    } else if (e.type === "Await" || e.type === "Spread") {
      walk(e.arg)
    } else if (e.type === "Binary" && (e.op === "||" || e.op === "??")) {
      walk(e.left)
    }
  }
  walk(expr)
  return { methods, regexes, sliceArgs }
}

const shortRegex = (re: string): string => {
  const clean = re.replace(/^\/|\/[a-z]*$/g, "").replace(/\\\\/g, "\\")
  return clean.length > 20 ? `/${clean.slice(0, 19)}…/` : `/${clean}/`
}

export const cleanSnippet = (s: string, max = 32): string => {
  const one = s.replace(/\s+/g, " ").trim()
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`
}

/** Classify a pure JS expression into a crisp algebraic opClass, symbol, label, and detail */
export function classifyPureExpr(
  expr: Expr,
  src: string,
  inputVars: string[],
  helperFns: Set<string>,
): { kind: DataflowNodeKind; opClass: PureOpClass; sym: string; opLabel: string; detail?: string } {
  const snippet = src.slice(expr.start, expr.end)
  const { methods, regexes, sliceArgs } = extractMethodChain(expr)

  // Check multi-input join / set-diff / intersection patterns first (2+ distinct upstream vars)
  if (inputVars.length >= 2) {
    const primary = inputVars[0]
    const secondary = inputVars[1]
    if (methods.includes("filter")) {
      const negInclude = new RegExp(`!\\s*${secondary}\\s*(?:\\?\\.)?\\s*\\.(?:includes|has)\\s*\\(`)
      const posInclude = new RegExp(`(?<!!)\\b${secondary}\\s*(?:\\?\\.)?\\s*\\.(?:includes|has)\\s*\\(`)
      const extraPrefix = /\.startsWith\(\s*["']([^"']+)["']\s*\)/.exec(snippet)?.[1]
      const lhs = extraPrefix ? `${primary}[${extraPrefix}]` : primary
      if (negInclude.test(snippet)) {
        return { kind: "join", opClass: "diff", sym: "∖", opLabel: "diff", detail: `${lhs} \\ ${secondary}` }
      }
      if (posInclude.test(snippet)) {
        return { kind: "join", opClass: "intersect", sym: "∩", opLabel: "intersect", detail: `${lhs} ∩ ${secondary}` }
      }
      return { kind: "join", opClass: "join", sym: "⋈", opLabel: "filter ⋈", detail: `${primary} ⋈ ${secondary}` }
    }
    if (expr.type === "Cond") {
      return { kind: "gate", opClass: "branch", sym: "◇", opLabel: "branch", detail: cleanSnippet(src.slice(expr.test.start, expr.test.end), 26) }
    }
    return {
      kind: "join",
      opClass: "join",
      sym: "⋈",
      opLabel: methods.length ? methods.slice(-2).join("→") : "combine",
      detail: inputVars.slice(0, 3).join(" ⋈ "),
    }
  }

  // Single-input ternary branch
  if (expr.type === "Cond") {
    const testStr = cleanSnippet(src.slice(expr.test.start, expr.test.end), 26)
    const isChow = /\b(conf|prob|score|uncertain|p\b|threshold)\b/i.test(testStr)
    return { kind: "gate", opClass: isChow ? "chow" : "branch", sym: "◇", opLabel: isChow ? "Chow" : "branch", detail: testStr }
  }

  // Helper function call: e.g. parseRows(qDeliverables), countWords(mainBodyOnly)
  if (expr.type === "Call" && expr.callee.type === "Id" && helperFns.has(expr.callee.name)) {
    return {
      kind: "transform",
      opClass: "fn",
      sym: "λ",
      opLabel: expr.callee.name,
      detail: inputVars[0] ? `${expr.callee.name}(${inputVars[0]})` : undefined,
    }
  }

  // JSON.parse / JSON.stringify / Object.entries / Array.from
  if (expr.type === "Call") {
    const cp = calleePath(expr.callee)
    if (cp === "JSON.parse" || cp === "JSON.stringify") {
      return { kind: "transform", opClass: "parse", sym: "{}", opLabel: cp.slice(5), detail: inputVars[0] }
    }
    if (cp.startsWith("Object.") || cp === "Array.from") {
      return { kind: "transform", opClass: "map", sym: "↦", opLabel: cp, detail: inputVars[0] }
    }
  }

  // Regex extraction pipelines: matchAll / match / replace
  if (methods.includes("matchAll") || methods.includes("match")) {
    const chain = methods.filter((m) => ["matchAll", "match", "map", "flatMap", "filter"].includes(m)).slice(0, 2)
    return {
      kind: "transform",
      opClass: "regex",
      sym: "/·/",
      opLabel: chain.join("→") || "match",
      detail: regexes[0] ? shortRegex(regexes[0]) : inputVars[0],
    }
  }
  if (methods.includes("reduce")) {
    return { kind: "transform", opClass: "reduce", sym: "Σ", opLabel: "reduce", detail: inputVars[0] }
  }
  if (methods.includes("filter")) {
    return { kind: "transform", opClass: "filter", sym: "σ", opLabel: methods.slice(-2).join("→"), detail: inputVars[0] }
  }
  if (methods.includes("sort") || methods.includes("reverse")) {
    return { kind: "transform", opClass: "sort", sym: "τ", opLabel: methods.slice(-2).join("→"), detail: inputVars[0] }
  }
  if (methods.includes("flatMap") || methods.includes("map")) {
    const chain = methods.slice(-2).join("→")
    return { kind: "transform", opClass: "map", sym: "↦", opLabel: chain, detail: inputVars[0] }
  }
  if (methods.includes("find")) {
    const firstArg =
      expr.type === "Call" && expr.args[0]
        ? expr.args[0]
        : expr.type === "Binary" && expr.left.type === "Call" && expr.left.args[0]
          ? expr.left.args[0]
          : undefined
    const argStr = firstArg ? cleanSnippet(src.slice(firstArg.start, firstArg.end), 24) : inputVars[0]
    return { kind: "transform", opClass: "filter", sym: "σ", opLabel: "find", detail: argStr }
  }
  if (methods.includes("slice") || methods.includes("split") || methods.includes("indexOf") || methods.includes("replace")) {
    const chain = methods.slice(-2)
    const label = chain.length === 1 && chain[0] === "slice" && sliceArgs ? `slice(${sliceArgs})` : chain.join("→")
    const det = regexes[0]
      ? shortRegex(regexes[0])
      : sliceArgs && chain.length > 1
        ? [inputVars[0], `slice(${sliceArgs})`].filter(Boolean).join(" · ")
        : inputVars[0]
    return {
      kind: "transform",
      opClass: "slice",
      sym: "π",
      opLabel: label,
      detail: det,
    }
  }
  if (methods.length > 0) {
    return { kind: "transform", opClass: "expr", sym: "↦", opLabel: methods.slice(-2).join("→"), detail: inputVars[0] }
  }
  return { kind: "transform", opClass: "expr", sym: "≡", opLabel: "expr", detail: cleanSnippet(snippet, 26) }
}

/** Check if an expression is a trivial pass-through (bare identifier or simple 1-hop property like `r.output` or `arr.length`) */
export function trivialPassThrough(expr: Expr, env: Map<string, string>): { varName: string; prop?: string } | null {
  if (expr.type === "Id" && env.has(expr.name)) return { varName: expr.name }
  if (expr.type === "Member" && !expr.computed && expr.obj.type === "Id" && env.has(expr.obj.name)) {
    return { varName: expr.obj.name, prop: expr.prop }
  }
  if (expr.type === "Call" && expr.callee.type === "Member" && expr.callee.prop === "trim" && expr.args.length === 0) {
    return trivialPassThrough(expr.callee.obj, env)
  }
  return null
}

/** Detect `Promise.all(arr.map(async (p) => ...))` or `Promise.all([...])` */
export function detectPromiseAll(expr: Expr): { kind: "array"; items: Expr[] } | { kind: "map"; target: Expr; arrow: Extract<Expr, { type: "Arrow" }> } | null {
  const e = unwrapAwait(expr)
  if (e.type !== "Call") return null
  const cp = calleePath(e.callee)
  if (cp !== "Promise.all" && cp !== "Promise.allSettled" && cp !== "Promise.race") return null
  const first = e.args[0]
  if (!first) return null
  if (first.type === "Arr") return { kind: "array", items: first.elems }
  if (
    first.type === "Call" &&
    first.callee.type === "Member" &&
    first.callee.prop === "map" &&
    first.args[0]?.type === "Arrow"
  ) {
    return { kind: "map", target: first.callee.obj, arrow: first.args[0] }
  }
  return null
}

/** Find tool calls nested inside an arrow body or statement block */
/** Find tool calls nested inside an arrow body or statement block (resolving helper wrappers too). */
export function findNestedToolCalls(
  body: Expr | Stmt[],
  helperTools?: Map<string, string>,
): { toolName: string; callExpr: Expr; viaHelper?: string }[] {
  const found: { toolName: string; callExpr: Expr; viaHelper?: string }[] = []
  const walkExpr = (e: Expr) => {
    const tc = detectToolCall(e, helperTools)
    if (tc) {
      found.push(tc)
      return
    }
    switch (e.type) {
      case "Await":
      case "Unary":
      case "Spread":
        walkExpr(e.arg)
        break
      case "Call":
        walkExpr(e.callee)
        e.args.forEach(walkExpr)
        break
      case "Member":
        walkExpr(e.obj)
        if (e.computed && e.propExpr) walkExpr(e.propExpr)
        break
      case "Arr":
        e.elems.forEach(walkExpr)
        break
      case "Obj":
        e.props.forEach((p) => walkExpr(p.value))
        break
      case "Binary":
      case "Assign":
        walkExpr(e.left)
        walkExpr(e.right)
        break
      case "Cond":
        walkExpr(e.test)
        walkExpr(e.cons)
        walkExpr(e.alt)
        break
      case "Arrow":
        if (Array.isArray(e.body)) walkStmts(e.body)
        else walkExpr(e.body)
        break
    }
  }
  const walkStmts = (ss: Stmt[]) => {
    for (const s of ss) {
      if (s.type === "VarDecl") s.decls.forEach((d) => d.init && walkExpr(d.init))
      else if (s.type === "ExprStmt") walkExpr(s.expr)
      else if (s.type === "Return" && s.arg) walkExpr(s.arg)
      else if (s.type === "If") {
        walkExpr(s.test)
        walkStmts(s.cons)
        if (s.alt) walkStmts(s.alt)
      } else if (s.type === "ForOf" || s.type === "For" || s.type === "While") {
        walkStmts(s.body)
      } else if (s.type === "Block") walkStmts(s.body)
      else if (s.type === "Try") {
        walkStmts(s.block)
        if (s.handler) walkStmts(s.handler)
        if (s.finalizer) walkStmts(s.finalizer)
      }
    }
  }
  if (Array.isArray(body)) walkStmts(body)
  else walkExpr(body)
  return found
}

/** Collect top-level helper function names, tool-wrapping helpers (up to 2 hops), and literal string constants. */
export function collectHelpersAndConsts(stmts: Stmt[], code: string) {
  const helperFns = new Set<string>()
  const helperTools = new Map<string, string>()
  const constStrings = new Map<string, string>()
  const helperDefs: Array<{ name: string; body: Expr | Stmt[] }> = []

  for (const s of stmts) {
    if (s.type === "FuncDecl") {
      helperFns.add(s.name)
      helperDefs.push({ name: s.name, body: s.body })
    } else if (s.type === "VarDecl") {
      for (const d of s.decls) {
        if (d.pat.type === "Id" && d.init?.type === "Arrow") {
          helperFns.add(d.pat.name)
          helperDefs.push({ name: d.pat.name, body: d.init.body })
        } else if (d.pat.type === "Id" && d.init && (d.init.type === "Lit" || d.init.type === "Tpl")) {
          const lits = extractStringLiterals(code.slice(d.init.start, d.init.end))
          if (lits.length === 1 && lits[0].length > 0) constStrings.set(d.pat.name, lits[0])
        }
      }
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const def of helperDefs) {
      if (helperTools.has(def.name)) continue
      const nested = findNestedToolCalls(def.body, helperTools)
      if (nested.length > 0) helperTools.set(def.name, nested[0].toolName)
    }
  }
  return { helperFns, helperTools, constStrings }
}

/** Scan a loop body recursively to collect upstream read vars and outer mutated arrays/objects. */
export function scanLoopBodyVars(
  body: Stmt[],
  env: Map<string, string>,
  staticConsts: Set<string>,
  loopVars: Set<string>,
  mutatedOuter: Set<string>,
) {
  for (const st of body) {
    if (st.type === "ExprStmt") {
      const e = st.expr
      if (e.type === "Assign") {
        let root: Expr = e.left
        while (root.type === "Member") root = root.obj
        if (root.type === "Id" && (env.has(root.name) || staticConsts.has(root.name))) mutatedOuter.add(root.name)
        collectFreeVars(e.right, env).forEach((v) => loopVars.add(v))
      } else if (e.type === "Call" && e.callee.type === "Member" && e.callee.prop === "push" && e.callee.obj.type === "Id") {
        mutatedOuter.add(e.callee.obj.name)
        e.args.forEach((a) => collectFreeVars(a, env).forEach((v) => loopVars.add(v)))
      } else {
        collectFreeVars(e, env).forEach((v) => loopVars.add(v))
      }
    } else if (st.type === "VarDecl") {
      st.decls.forEach((d) => d.init && collectFreeVars(d.init, env).forEach((v) => loopVars.add(v)))
    } else if (st.type === "If") {
      collectFreeVars(st.test, env).forEach((v) => loopVars.add(v))
      scanLoopBodyVars(st.cons, env, staticConsts, loopVars, mutatedOuter)
      if (st.alt) scanLoopBodyVars(st.alt, env, staticConsts, loopVars, mutatedOuter)
    } else if (st.type === "ForOf" || st.type === "For" || st.type === "While") {
      if (st.type === "ForOf") collectFreeVars(st.right, env).forEach((v) => loopVars.add(v))
      else if (st.test) collectFreeVars(st.test, env).forEach((v) => loopVars.add(v))
      scanLoopBodyVars(st.body, env, staticConsts, loopVars, mutatedOuter)
    } else if (st.type === "Try") {
      scanLoopBodyVars(st.block, env, staticConsts, loopVars, mutatedOuter)
      if (st.handler) scanLoopBodyVars(st.handler, env, staticConsts, loopVars, mutatedOuter)
    } else if (st.type === "Block") {
      scanLoopBodyVars(st.body, env, staticConsts, loopVars, mutatedOuter)
    }
  }
}

