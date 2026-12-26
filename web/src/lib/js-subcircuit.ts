// AST-backed JavaScript / TypeScript subcircuit decomposer for Codemode wiring diagrams.
// Unpacks `bun -e`, `node -e`, `tsx -e`, `deno eval`, and JS/TS heredocs inside `tools.bash`
// into nested control/dataflow stages (loops with static iteration counts & loopBodyIdxs,
// conditionals, recursive/helper function expansion, FS/network/process I/O, pure transforms,
// embedded SQL plans for SqlCompoundBox, and stdout collection).
import { parseScript, type Expr, type Pattern, type Stmt } from "./js-ast.ts"
import type { PyStage, SubStageKind, SubStageOpClass } from "./python-subcircuit.ts"
import { extractFirstSqlPlan, looksLikeSql, parseSqlToPlan, type SqlPlan } from "./sql-plan.ts"

const trunc = (s: string, max = 26) => {
  const clean = s.replace(/\s+/g, " ").trim()
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean
}

const unquote = (raw: string) => raw.replace(/^['"`]|['"`]$/g, "")

function patNames(pat: Pattern, out: string[] = []): string[] {
  if (pat.type === "Id") out.push(pat.name)
  else if (pat.type === "Arr") {
    for (const el of pat.elems) if (el) patNames(el, out)
  } else if (pat.type === "Obj") {
    for (const pr of pat.props) patNames(pr.target, out)
  }
  return out
}

function collectIds(expr: Expr | undefined, out = new Set<string>()): Set<string> {
  if (!expr) return out
  switch (expr.type) {
    case "Id":
      out.add(expr.name)
      break
    case "Tpl":
      for (const e of expr.exprs) collectIds(e, out)
      break
    case "Arr":
      for (const e of expr.elems) collectIds(e, out)
      break
    case "Obj":
      for (const p of expr.props) collectIds(p.value, out)
      break
    case "Member":
      collectIds(expr.obj, out)
      if (expr.computed) collectIds(expr.propExpr, out)
      break
    case "Call":
    case "New":
      collectIds(expr.callee, out)
      for (const a of expr.args) collectIds(a, out)
      break
    case "Await":
    case "Unary":
    case "Spread":
      collectIds(expr.arg, out)
      break
    case "Binary":
      collectIds(expr.left, out)
      collectIds(expr.right, out)
      break
    case "Cond":
      collectIds(expr.test, out)
      collectIds(expr.cons, out)
      collectIds(expr.alt, out)
      break
    case "Assign":
      collectIds(expr.left, out)
      collectIds(expr.right, out)
      break
    case "Arrow":
      if (Array.isArray(expr.body)) {
        for (const s of expr.body) collectStmtIds(s, out)
      } else {
        collectIds(expr.body, out)
      }
      break
  }
  return out
}

function collectStmtIds(stmt: Stmt, out: Set<string>): void {
  switch (stmt.type) {
    case "VarDecl":
      for (const d of stmt.decls) collectIds(d.init, out)
      break
    case "Return":
      collectIds(stmt.arg, out)
      break
    case "ExprStmt":
      collectIds(stmt.expr, out)
      break
    case "If":
      collectIds(stmt.test, out)
      for (const s of stmt.cons) collectStmtIds(s, out)
      for (const s of stmt.alt ?? []) collectStmtIds(s, out)
      break
    case "ForOf":
      collectIds(stmt.right, out)
      for (const s of stmt.body) collectStmtIds(s, out)
      break
    case "For":
      collectIds(stmt.test, out)
      collectIds(stmt.update, out)
      for (const s of stmt.body) collectStmtIds(s, out)
      break
    case "While":
      collectIds(stmt.test, out)
      for (const s of stmt.body) collectStmtIds(s, out)
      break
    case "Try":
      for (const s of stmt.block) collectStmtIds(s, out)
      for (const s of stmt.handler ?? []) collectStmtIds(s, out)
      for (const s of stmt.finalizer ?? []) collectStmtIds(s, out)
      break
    case "Block":
      for (const s of stmt.body) collectStmtIds(s, out)
      break
  }
}

function calleePath(expr: Expr): string {
  if (expr.type === "Id") return expr.name
  if (expr.type === "Member" && !expr.computed) {
    const base = calleePath(expr.obj)
    return base ? `${base}.${expr.prop}` : expr.prop
  }
  return ""
}

const ENCODING_ARGS = new Set(["utf8", "utf-8", "ascii", "latin1", "base64", "hex", "binary"])

function firstStringArg(args: Expr[], constStrings: Map<string, string>): string | undefined {
  for (const a of args) {
    if (a.type === "Lit" && a.kind === "str") {
      const val = unquote(a.raw)
      if (!ENCODING_ARGS.has(val.toLowerCase())) return val
      continue
    }
    if (a.type === "Id" && constStrings.has(a.name)) return constStrings.get(a.name)
    if (a.type === "Call" && calleePath(a.callee) === "join") {
      const parts = a.args
        .map((p) => (p.type === "Lit" && p.kind === "str" ? unquote(p.raw) : p.type === "Id" ? constStrings.get(p.name) ?? p.name : ""))
        .filter(Boolean)
      if (parts.length) return parts[parts.length - 1]
    }
  }
  return undefined
}

function shortTarget(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const tail = raw.includes("/") ? raw.split("/").filter(Boolean).pop() || raw : raw
  return trunc(tail, 22)
}

type OpInfo = {
  kind: SubStageKind
  opClass: SubStageOpClass
  sym: string
  opLabel: string
  detail?: string
  sqlPlan?: SqlPlan
  isOutput?: boolean
}

const FS_READ = new Set([
  "readFileSync", "readFile", "readdirSync", "readdir", "statSync", "lstatSync", "existsSync", "Bun.file",
])
const FS_WRITE = new Set([
  "writeFileSync", "writeFile", "appendFileSync", "mkdirSync", "rmSync", "unlinkSync", "cpSync", "renameSync", "Bun.write",
])
const EXEC_CALLS = new Set([
  "execSync", "execFileSync", "spawnSync", "execFile", "spawn", "Bun.spawn", "Bun.spawnSync", "Bun.$",
])
const SQL_METHODS = new Set(["prepare", "query", "exec", "run", "all", "get"])

function findCallsInExpr(expr: Expr | undefined, out: Extract<Expr, { type: "Call" }>[] = []): Extract<Expr, { type: "Call" }>[] {
  if (!expr) return out
  switch (expr.type) {
    case "Call":
      // Visit receiver / args first so inner ops appear before outer wrappers
      findCallsInExpr(expr.callee, out)
      for (const a of expr.args) findCallsInExpr(a, out)
      out.push(expr)
      break
    case "New":
      for (const a of expr.args) findCallsInExpr(a, out)
      break
    case "Member":
      findCallsInExpr(expr.obj, out)
      if (expr.computed) findCallsInExpr(expr.propExpr, out)
      break
    case "Await":
    case "Unary":
    case "Spread":
      findCallsInExpr(expr.arg, out)
      break
    case "Binary":
      findCallsInExpr(expr.left, out)
      findCallsInExpr(expr.right, out)
      break
    case "Cond":
      findCallsInExpr(expr.test, out)
      findCallsInExpr(expr.cons, out)
      findCallsInExpr(expr.alt, out)
      break
    case "Assign":
      findCallsInExpr(expr.right, out)
      break
    case "Arr":
      for (const e of expr.elems) findCallsInExpr(e, out)
      break
    case "Obj":
      for (const p of expr.props) findCallsInExpr(p.value, out)
      break
    case "Tpl":
      for (const e of expr.exprs) findCallsInExpr(e, out)
      break
  }
  return out
}

function classifyCall(
  call: Extract<Expr, { type: "Call" }>,
  src: string,
  constStrings: Map<string, string>,
  sqlEngine: "duckdb" | "sqlite",
): OpInfo | null {
  const path = calleePath(call.callee)
  const method = call.callee.type === "Member" && !call.callee.computed ? call.callee.prop : ""
  const baseName = path || method

  // 1. Embedded SQL (db.prepare("SELECT ..."), db.query("..."), etc.)
  if (SQL_METHODS.has(method) || /\bsql\b/i.test(baseName)) {
    const rawArg = firstStringArg(call.args, constStrings)
    if (rawArg && looksLikeSql(rawArg)) {
      const plan = parseSqlToPlan(rawArg, sqlEngine)
      if (plan) {
        return {
          kind: "transform",
          opClass: "parse",
          sym: "⋈",
          opLabel: plan.engine,
          detail: trunc(plan.root.label, 24),
          sqlPlan: plan,
        }
      }
    }
  }

  // 2. Output (console.log / stdout)
  if (path === "console.log" || path === "console.error" || path === "process.stdout.write") {
    const argPreview = call.args.length ? trunc(src.slice(call.args[0].start, call.args[call.args.length - 1].end), 24) : "stdout"
    return { kind: "transform", opClass: "gather", sym: "⊕", opLabel: "stdout", detail: argPreview, isOutput: true }
  }

  // 3. Filesystem reads
  if (FS_READ.has(path) || FS_READ.has(method)) {
    const fn = FS_READ.has(path) ? path : method
    const label = fn === "Bun.file" ? "readFile" : fn.replace(/Sync$/, "")
    const target = shortTarget(firstStringArg(call.args, constStrings))
    return { kind: "transform", opClass: "parse", sym: "{}", opLabel: label, detail: target ?? "fs" }
  }

  // 4. Filesystem writes
  if (FS_WRITE.has(path) || FS_WRITE.has(method)) {
    const fn = FS_WRITE.has(path) ? path : method
    const label = fn === "Bun.write" ? "writeFile" : fn.replace(/Sync$/, "")
    const target = shortTarget(firstStringArg(call.args, constStrings))
    return { kind: "transform", opClass: "fn", sym: "✎", opLabel: label, detail: target ?? "fs" }
  }

  // 5. Network / subprocess
  if (path === "fetch") {
    const target = shortTarget(firstStringArg(call.args, constStrings))
    return { kind: "transform", opClass: "fn", sym: "◆", opLabel: "fetch", detail: target ?? "http" }
  }
  const isSubprocExec =
    (call.callee.type === "Id" && call.callee.name === "exec") ||
    path.endsWith("child_process.exec") ||
    EXEC_CALLS.has(path) ||
    EXEC_CALLS.has(method)
  if (isSubprocExec) {
    const fn = EXEC_CALLS.has(path) ? path : method || path
    const target = firstStringArg(call.args, constStrings)
    return { kind: "transform", opClass: "fn", sym: "◆", opLabel: fn.replace(/Sync$/, ""), detail: target ? trunc(target, 22) : "proc" }
  }

  // 6. JSON & structured parsing/serialization
  if (path === "JSON.parse" || path === "JSON.stringify") {
    return { kind: "transform", opClass: "parse", sym: "{}", opLabel: path }
  }
  if (path === "Object.fromEntries" || path === "Object.entries" || path === "Object.keys" || path === "Object.values") {
    return { kind: "transform", opClass: "map", sym: "ƒ", opLabel: path }
  }

  // 7. Regex / text matching
  if (method === "match" || method === "matchAll" || method === "exec" || method === "replace") {
    const preview = call.args[0] ? trunc(src.slice(call.args[0].start, call.args[0].end), 22) : method
    return { kind: "transform", opClass: "regex", sym: "/…/", opLabel: method, detail: preview }
  }

  // 8. Collection transforms
  if (method === "map" || method === "flatMap") return { kind: "transform", opClass: "map", sym: "ƒ", opLabel: method }
  if (method === "filter") return { kind: "transform", opClass: "filter", sym: "σ", opLabel: "filter" }
  if (method === "reduce") return { kind: "transform", opClass: "reduce", sym: "Σ", opLabel: "reduce" }
  if (method === "sort") return { kind: "transform", opClass: "sort", sym: "↕", opLabel: "sort" }
  if (method === "slice") return { kind: "transform", opClass: "slice", sym: "✂", opLabel: "slice" }

  return null
}

/**
 * Parse a JS/TS snippet (`bun -e`, `node -e`, `tsx -e`, `deno eval`, heredoc) via `js-ast.ts`
 * into nested subcircuit stages with explicit variable-wired `from` edges, loop depth stacks,
 * and embedded SQL plans.
 */
export function parseJsSubcircuit(body: string, maxStages = 40): PyStage[] {
  if (!body.trim() || maxStages <= 0) return []
  const { stmts } = parseScript(body)
  if (!stmts.length) return []

  const stages: PyStage[] = []
  const env = new Map<string, number>() // variable -> producing stage index
  const constStrings = new Map<string, string>()
  const constArrays = new Map<string, string[]>()
  const helperFns = new Map<string, { params: string[]; body: Stmt[]; source: string }>()
  const visitingFns = new Set<string>()
  const sqlEngine: "duckdb" | "sqlite" = /\bduckdb\b/i.test(body) ? "duckdb" : "sqlite"

  const pushStage = (stage: Omit<PyStage, "from">, from: number[]): number | null => {
    if (stages.length >= maxStages) return null
    const idx = stages.length
    const cleanFrom = [...new Set(from.filter((f) => f >= 0 && f < idx))]
    stages.push({ ...stage, from: cleanFrom })
    return idx
  }

  const resolveFrom = (expr: Expr | undefined, fallback: number[]): number[] => {
    const ids = collectIds(expr)
    const found: number[] = []
    for (const id of ids) {
      const idx = env.get(id)
      if (idx !== undefined) found.push(idx)
    }
    return found.length ? [...new Set(found)] : fallback
  }

  const emitExprOps = (
    expr: Expr | undefined,
    fallback: number[],
    varName?: string,
    edgeLabel?: string,
  ): number[] => {
    if (!expr) return fallback
    const calls = findCallsInExpr(expr)
    let cur = fallback
    let emitted = false

    for (const call of calls) {
      const path = calleePath(call.callee)
      // Inline-expand user-defined helper functions (e.g. `walk(join(ROOT, d))`)
      const helper = helperFns.get(path)
      if (helper) {
        const argFrom = resolveFrom(call, cur)
        if (visitingFns.has(path)) {
          // Recursive self-call marker
          const recIdx = pushStage(
            {
              kind: "loop",
              opClass: "loop",
              sym: "↻",
              opLabel: `${path}()`,
              detail: "recursive",
              source: body.slice(call.start, call.end),
              edgeKind: "control",
              edgeLabel: edgeLabel ?? "recurse",
            },
            argFrom,
          )
          if (recIdx !== null) {
            cur = [recIdx]
            emitted = true
          }
        } else {
          visitingFns.add(path)
          const fnHead = pushStage(
            {
              kind: "transform",
              opClass: "fn",
              sym: "λ",
              opLabel: path,
              detail: call.args.length ? trunc(body.slice(call.args[0].start, call.args[call.args.length - 1].end), 22) : undefined,
              source: helper.source,
              varName,
              edgeKind: "data",
              edgeLabel,
            },
            argFrom,
          )
          if (fnHead !== null) {
            const bodyStart = stages.length
            const savedParams = new Map<string, number | undefined>()
            for (const p of helper.params) {
              savedParams.set(p, env.get(p))
              env.set(p, fnHead)
            }
            const end = walkStmts(helper.body, [fnHead])
            for (const [p, old] of savedParams) {
              if (old === undefined) env.delete(p)
              else env.set(p, old)
            }
            if (stages.length > bodyStart) {
              const bodyIdxs: number[] = []
              for (let k = bodyStart; k < stages.length; k++) bodyIdxs.push(k)
              stages[fnHead].loopBodyIdxs = bodyIdxs
            }
            cur = end.length ? end : [fnHead]
            emitted = true
          }
          visitingFns.delete(path)
        }
        continue
      }

      const info = classifyCall(call, body, constStrings, sqlEngine)
      if (!info) continue
      const callFrom = emitted ? [...new Set([...cur, ...resolveFrom(call, [])])] : resolveFrom(call, cur)
      const idx = pushStage(
        {
          kind: info.kind,
          opClass: info.opClass,
          sym: info.sym,
          opLabel: info.opLabel,
          detail: info.detail,
          source: body.slice(call.start, call.end),
          varName: info.isOutput ? undefined : varName,
          edgeKind: info.isOutput ? "data" : "data",
          edgeLabel: emitted ? undefined : edgeLabel,
          sqlPlan: info.sqlPlan,
        },
        callFrom,
      )
      if (idx !== null) {
        cur = [idx]
        emitted = true
      }
    }

    // Track `.push()` / `.set()` / `.add()` mutations into an existing collection variable
    if (!emitted && expr.type === "Call" && expr.callee.type === "Member" && !expr.callee.computed) {
      const m = expr.callee.prop
      if ((m === "push" || m === "set" || m === "add") && expr.callee.obj.type === "Id") {
        const targetVar = expr.callee.obj.name
        const valFrom = resolveFrom(expr, cur)
        const producer = cur.length ? cur[cur.length - 1] : valFrom[valFrom.length - 1]
        if (producer !== undefined) env.set(targetVar, producer)
      }
    }

    return cur
  }

  const walkStmts = (list: Stmt[], entry: number[]): number[] => {
    let cur = entry
    for (const st of list) {
      if (stages.length >= maxStages) break
      switch (st.type) {
        case "Import":
          // Track silently (module context)
          break

        case "FuncDecl":
          helperFns.set(st.name, { params: st.params, body: st.body, source: body.slice(st.start, st.end) })
          break

        case "VarDecl":
          for (const d of st.decls) {
            const names = patNames(d.pat)
            const primary = names[0]
            if (!d.init) continue
            // Record static strings / arrays for downstream detail & static loop counts
            if (primary && d.init.type === "Lit" && d.init.kind === "str") {
              constStrings.set(primary, unquote(d.init.raw))
              continue
            }
            if (primary && d.init.type === "Arr" && d.init.elems.length > 0 && d.init.elems.every((e) => e.type === "Lit")) {
              constArrays.set(primary, d.init.elems.map((e) => unquote((e as Extract<Expr, { type: "Lit" }>).raw)))
              continue
            }
            // Record arrow helper function declarations (`const walk = (d) => { ... }`)
            if (primary && d.init.type === "Arrow" && Array.isArray(d.init.body)) {
              helperFns.set(primary, { params: d.init.params, body: d.init.body, source: body.slice(st.start, st.end) })
              continue
            }
            const before = stages.length
            const out = emitExprOps(d.init, cur, primary)
            if (stages.length > before && out.length) {
              for (const n of names) env.set(n, out[out.length - 1])
              cur = out
            }
          }
          break

        case "ForOf": {
          const iterSrc = body.slice(st.right.start, st.right.end)
          let staticIterations: number | undefined
          let iterLabels: string[] | undefined
          if (st.right.type === "Id" && constArrays.has(st.right.name)) {
            const items = constArrays.get(st.right.name)!
            staticIterations = items.length
            iterLabels = items.slice(0, 40).map((v) => `${st.leftName}=${v}`)
          } else if (st.right.type === "Arr" && st.right.elems.length > 0) {
            staticIterations = st.right.elems.length
            iterLabels = st.right.elems.slice(0, 40).map((e) => `${st.leftName}=${unquote(body.slice(e.start, e.end))}`)
          }
          const beforeIter = stages.length
          const iterOut = emitExprOps(st.right, cur)
          const from = stages.length > beforeIter ? iterOut : resolveFrom(st.right, cur)
          const head = pushStage(
            {
              kind: "loop",
              opClass: "loop",
              sym: "↻",
              opLabel: `for ${st.leftName}${staticIterations ? ` ×${staticIterations}` : ""}`,
              detail: trunc(`of ${iterSrc}`, 24),
              source: body.slice(st.start, st.end),
              edgeKind: "control",
              staticIterations,
              iterLabels,
            },
            from,
          )
          if (head !== null) {
            const prevBind = env.get(st.leftName)
            env.set(st.leftName, head)
            const bodyStart = stages.length
            const end = walkStmts(st.body, [head])
            if (prevBind === undefined) env.delete(st.leftName)
            else env.set(st.leftName, prevBind)
            if (stages.length > bodyStart) {
              const bodyIdxs: number[] = []
              for (let k = bodyStart; k < stages.length; k++) bodyIdxs.push(k)
              stages[head].loopBodyIdxs = bodyIdxs
            }
            cur = end.length ? end : [head]
          }
          break
        }

        case "For":
        case "While": {
          const condSrc = st.test ? body.slice(st.test.start, st.test.end) : st.type.toLowerCase()
          const from = resolveFrom(st.test, cur)
          const head = pushStage(
            {
              kind: "loop",
              opClass: "loop",
              sym: "↻",
              opLabel: st.type === "For" ? "for" : "while",
              detail: trunc(condSrc, 24),
              source: body.slice(st.start, st.end),
              edgeKind: "control",
            },
            from,
          )
          if (head !== null) {
            const bodyStart = stages.length
            const end = walkStmts(st.body, [head])
            if (stages.length > bodyStart) {
              const bodyIdxs: number[] = []
              for (let k = bodyStart; k < stages.length; k++) bodyIdxs.push(k)
              stages[head].loopBodyIdxs = bodyIdxs
            }
            cur = end.length ? end : [head]
          }
          break
        }

        case "If": {
          // Only emit a gate if the conditional contains substantive ops (skip trivial guard `if (!m) continue`)
          const snapshotLen = stages.length
          const testFrom = resolveFrom(st.test, cur)
          const gate = pushStage(
            {
              kind: "gate",
              opClass: "branch",
              sym: "◇",
              opLabel: "if",
              detail: trunc(body.slice(st.test.start, st.test.end), 24),
              source: body.slice(st.start, st.end),
              edgeKind: "control",
            },
            testFrom,
          )
          if (gate !== null) {
            const beforeBranches = stages.length
            const consOut = walkStmts(st.cons, [gate])
            const altOut = st.alt ? walkStmts(st.alt, [gate]) : []
            if (stages.length === beforeBranches) {
              // Prune empty guard gate (e.g. `if (x) continue`)
              stages.length = snapshotLen
            } else {
              cur = [...new Set([...(consOut.length ? consOut : [gate]), ...altOut])]
            }
          }
          break
        }

        case "Try": {
          const out = walkStmts(st.block, cur)
          if (st.handler?.length) walkStmts(st.handler, out)
          if (st.finalizer?.length) cur = walkStmts(st.finalizer, out)
          else cur = out
          break
        }

        case "Block":
          cur = walkStmts(st.body, cur)
          break

        case "Return":
          if (st.arg) cur = emitExprOps(st.arg, cur)
          break

        case "ExprStmt":
          cur = emitExprOps(st.expr, cur)
          break
      }
    }
    return cur
  }

  walkStmts(stmts, [])

  // If the script had embedded SQL not attached via db.prepare/query (e.g. standalone SQL string), surface it
  if (!stages.some((s) => !!s.sqlPlan)) {
    const fallbackSql = extractFirstSqlPlan(body, sqlEngine)
    if (fallbackSql && stages.length < maxStages) {
      stages.unshift({
        kind: "transform",
        opClass: "parse",
        sym: "⋈",
        opLabel: fallbackSql.engine,
        detail: trunc(fallbackSql.root.label, 24),
        source: body,
        from: [],
        sqlPlan: fallbackSql,
      })
      for (let i = 1; i < stages.length; i++) {
        stages[i].from = stages[i].from.map((f) => f + 1)
        if (stages[i].loopBodyIdxs) stages[i].loopBodyIdxs = stages[i].loopBodyIdxs!.map((b) => b + 1)
      }
    }
  }

  return stages
}
