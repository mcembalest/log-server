// Indentation-aware Python block parser & polyglot SQL extractor for Codemode wiring diagrams.
// Replaces flat regex matching with a logical-statement tokenizer + indentation block tree so nested
// for/while/if/elif/else/with/def blocks and embedded SQL (`con.execute`, `cur.execute`, `duckdb.sql`,
// `pd.read_sql`, triple-quoted SQL strings, or SQL variables) unpack in true control/dataflow order.
import { extractFirstSqlPlan, extractStringLiterals, looksLikeSql, type SqlPlan } from "./sql-plan.ts"

export type SubStageKind = "tool" | "transform" | "join" | "gate" | "loop"
export type SubStageOpClass =
  | "map"
  | "filter"
  | "reduce"
  | "slice"
  | "sort"
  | "regex"
  | "parse"
  | "join"
  | "fn"
  | "gather"
  | "branch"
  | "loop"
  | "expr"

export type PyStage = {
  kind: SubStageKind
  opClass: SubStageOpClass
  sym: string
  opLabel: string
  detail?: string
  source: string
  varName?: string
  edgeKind?: "data" | "control" | "effect"
  edgeLabel?: string
  /** Local indices into the returned PyStage[] (empty = wired from the enclosing bash/python entry) */
  from: number[]
  staticIterations?: number
  iterLabels?: string[]
  loopBodyIdxs?: number[]
  sqlPlan?: SqlPlan
}

type LogicalLine = {
  indent: number
  text: string
}

type PyBlock = {
  header: LogicalLine
  body: PyBlock[]
}

const trunc = (s: string, max = 26) => {
  const clean = s.replace(/\s+/g, " ").trim()
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean
}

/** Split a single logical Python line on top-level `;` outside quotes and `()[]{}` (for `python3 -c 'a; b; c'`). */
function splitTopLevelSemicolons(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) {
        i++
        continue
      }
      if (quote.length === 3 && text.slice(i, i + 3) === quote) {
        quote = null
        i += 2
        continue
      }
      if (quote.length === 1 && ch === quote) quote = null
      continue
    }
    const tri = text.slice(i, i + 3)
    if (tri === '"""' || tri === "'''") {
      quote = tri
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if ("([{".includes(ch)) depth++
    else if (")]}".includes(ch) && depth > 0) depth--
    else if (ch === ";" && depth === 0) {
      const piece = text.slice(start, i).trim()
      if (piece) parts.push(piece)
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

/** Join multiline Python statements across (), [], {}, triple quotes, and trailing backslashes while preserving indent. */
function tokenizeLogicalLines(src: string): LogicalLine[] {
  const rawLines = src.replace(/\r\n/g, "\n").split("\n")
  const out: LogicalLine[] = []

  let buf = ""
  let startIndent = 0
  let parenDepth = 0
  let quote: string | null = null // "'", '"', "'''", '"""'

  const flush = () => {
    const trimmed = buf.trim()
    if (trimmed && !trimmed.startsWith("#")) {
      // Do not split compound headers (`if x: a(); b()`) here — `splitInlineBody` handles the `:` suite first
      if (/^(?:async\s+)?(?:for|while|if|elif|else|with|def|try|except|finally)\b/.test(trimmed)) {
        out.push({ indent: startIndent, text: trimmed })
      } else {
        for (const piece of splitTopLevelSemicolons(trimmed)) {
          out.push({ indent: startIndent, text: piece })
        }
      }
    }
    buf = ""
    parenDepth = 0
    quote = null
  }

  for (const raw of rawLines) {
    if (!buf) {
      const stripped = raw.trim()
      if (!stripped || stripped.startsWith("#")) continue
      const m = raw.match(/^([ \t]*)/)
      startIndent = (m?.[1] ?? "").replace(/\t/g, "    ").length
    }

    // Scan characters to track parens, quotes, and strip trailing inline comments outside strings
    let linePart = ""
    for (let i = 0; i < raw.length; ) {
      const ch = raw[i]
      if (quote) {
        if (quote.length === 3) {
          if (raw.slice(i, i + 3) === quote) {
            linePart += quote
            quote = null
            i += 3
            continue
          }
          if (ch === "\\" && i + 1 < raw.length) {
            linePart += raw.slice(i, i + 2)
            i += 2
            continue
          }
          linePart += ch
          i++
          continue
        }
        if (ch === "\\" && i + 1 < raw.length) {
          linePart += raw.slice(i, i + 2)
          i += 2
          continue
        }
        if (ch === quote) quote = null
        linePart += ch
        i++
        continue
      }

      if (ch === "#") break // inline comment outside string
      const tri = raw.slice(i, i + 3)
      if (tri === '"""' || tri === "'''") {
        quote = tri
        linePart += tri
        i += 3
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        linePart += ch
        i++
        continue
      }
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++
      else if ((ch === ")" || ch === "]" || ch === "}") && parenDepth > 0) parenDepth--
      linePart += ch
      i++
    }

    const lineCont = !quote && /\\\s*$/.test(linePart)
    const piece = lineCont ? linePart.replace(/\\\s*$/, "") : linePart
    buf = buf ? `${buf}\n${piece}` : piece

    if (!quote && parenDepth === 0 && !lineCont) {
      flush()
    }
  }
  if (buf) flush()
  return out
}

/** Build an indentation-nested block tree from logical Python lines. */
function buildBlockTree(lines: LogicalLine[]): PyBlock[] {
  const root: PyBlock[] = []
  const stack: Array<{ indent: number; list: PyBlock[] }> = [{ indent: -1, list: root }]

  for (const line of lines) {
    while (stack.length > 1 && line.indent <= stack[stack.length - 1].indent) {
      stack.pop()
    }
    const node: PyBlock = { header: line, body: [] }
    stack[stack.length - 1].list.push(node)
    if (line.text.endsWith(":")) {
      stack.push({ indent: line.indent, list: node.body })
    }
  }
  return root
}

/** Infer exact static iteration count & labels for a Python `for var in <iter>:` header. */
export function parsePythonIterCount(varName: string, iterRaw: string): { count: number; labels?: string[] } | null {
  const s = iterRaw.trim()
  const rangeM = s.match(/^range\(\s*(-?\d+)(?:\s*,\s*(-?\d+))?(?:\s*,\s*(-?\d+))?\s*\)$/)
  if (rangeM) {
    const a = Number(rangeM[1])
    const b = rangeM[2] !== undefined ? Number(rangeM[2]) : undefined
    const c = rangeM[3] !== undefined ? Number(rangeM[3]) : undefined
    const start = b === undefined ? 0 : a
    const end = b === undefined ? a : b
    const step = c ?? 1
    if (step !== 0) {
      const count = Math.max(0, Math.ceil((end - start) / step))
      if (count >= 1 && count <= 10000) {
        const labels: string[] = []
        for (let i = 0; i < Math.min(count, 40); i++) labels.push(`${varName}=${start + i * step}`)
        return { count, labels }
      }
    }
  }
  if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("(") && s.endsWith(")"))) {
    const inner = s.slice(1, -1).trim()
    if (inner && !/[[\](){}]/.test(inner)) {
      const items = inner.split(",").map((x) => x.trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean)
      if (items.length >= 1) {
        return { count: items.length, labels: items.slice(0, 40).map((x) => `${varName}=${x}`) }
      }
    }
  }
  return null
}

/** Split `for <vars> in <iter>:` cleanly even when `<iter>` contains colons inside strings/slices. */
function splitForHeader(text: string): { vars: string; iter: string } | null {
  const m = text.match(/^(?:async\s+)?for\s+([\w,\s()*]+?)\s+in\s+([\s\S]+):$/)
  if (!m) return null
  return { vars: m[1].trim(), iter: m[2].trim() }
}

function sqlTargetLabel(plan: SqlPlan): string {
  const findScan = (n: SqlPlan["root"]): string | undefined => {
    if (n.op === "scan") return n.label
    for (const c of n.children) {
      const hit = findScan(c)
      if (hit) return hit
    }
    return undefined
  }
  return findScan(plan.root) ?? plan.engine
}

/** Split inline single-line suites like `if cond: print(x)` or `for x in y: do(x)`. */
function splitInlineBody(text: string): { head: string; inline?: string } {
  if (!/^(?:async\s+)?(?:for|while|if|elif|else|with|def|try|except|finally)\b/.test(text)) {
    return { head: text }
  }
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) {
        i++
        continue
      }
      if (quote.length === 3 && text.slice(i, i + 3) === quote) {
        quote = null
        i += 2
        continue
      }
      if (quote.length === 1 && ch === quote) quote = null
      continue
    }
    const tri = text.slice(i, i + 3)
    if (tri === '"""' || tri === "'''") {
      quote = tri
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if ("([{".includes(ch)) depth++
    else if (")]}".includes(ch) && depth > 0) depth--
    else if (ch === ":" && depth === 0) {
      const after = text.slice(i + 1).trim()
      if (after) return { head: text.slice(0, i + 1), inline: after }
      return { head: text }
    }
  }
  return { head: text }
}

/**
 * Parse Python source into ordered sub-stages with explicit local `from` indices, loop bodies, and embedded SqlPlans.
 */
export function parsePythonSubcircuit(body: string, maxStages = 40): PyStage[] {
  const defaultEngine: "duckdb" | "sqlite" = /\bduckdb\b/i.test(body) && !/\bsqlite3\b/i.test(body) ? "duckdb" : "sqlite"
  const lines = tokenizeLogicalLines(body)
  if (!lines.length) return []
  const tree = buildBlockTree(lines)

  const stages: PyStage[] = []
  const varSql = new Map<string, string>()

  const push = (st: Omit<PyStage, "from">, from: number[]): number => {
    if (stages.length >= maxStages) return from[from.length - 1] ?? -1
    const cleanFrom = [...new Set(from.filter((i) => i >= 0 && i < stages.length))]
    stages.push({ ...st, from: cleanFrom })
    return stages.length - 1
  }

  const emitSql = (plan: SqlPlan, source: string, from: number[], opts?: { varName?: string; edgeLabel?: string }): number =>
    push(
      {
        kind: "transform",
        opClass: "parse",
        sym: "⋈",
        opLabel: plan.engine === "duckdb" ? "duckdb" : "sqlite",
        detail: trunc(sqlTargetLabel(plan), 24),
        source,
        varName: opts?.varName,
        edgeKind: "data",
        edgeLabel: opts?.edgeLabel,
        sqlPlan: plan,
      },
      from,
    )

  /** Emit stages for one simple (non-compound) Python statement. Returns output stage index(es). */
  const handleSimple = (text: string, prev: number[], edgeLabel?: string): number[] => {
    // Boilerplate imports / control jumps / connection setup without query
    if (/^(?:import|from\s+\S+\s+import|pass|break|continue|global|nonlocal|del)\b/.test(text)) return prev
    if (/^[\w.]+\s*=\s*(?:sqlite3|duckdb)\.connect\([^)]*\)\s*$/.test(text)) return prev
    if (/^[\w.]+\.(?:close|commit)\(\)\s*$/.test(text)) return prev

    // Variable assignment?
    const assignM = text.match(/^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=\s*([\s\S]+)$/)
    const lhs = assignM ? assignM[1].trim() : undefined
    const rhs = assignM ? assignM[2].trim() : text

    // Track SQL string variable assignments (e.g. `q = """SELECT ..."""` or parenthesized concat) so later `con.execute(q)` unpacks cleanly.
    if (lhs && !lhs.includes(",")) {
      const lits = extractStringLiterals(rhs)
      if (lits.length >= 1 && looksLikeSql(lits[0]) && !/\b(?:execute|sql|read_sql|query)\s*\(/i.test(rhs)) {
        varSql.set(lhs, lits[0])
        return prev
      }
    }

    // 0. Assertions (`assert cond, msg`)
    const assertM = text.match(/^assert\s+([\s\S]+)$/)
    if (assertM) {
      const idx = push(
        { kind: "gate", opClass: "branch", sym: "✓", opLabel: "assert", detail: trunc(assertM[1], 24), source: text, edgeKind: "control", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 1. Embedded SQL call (con.execute, cur.execute, duckdb.sql, pd.read_sql, sqlite3.connect().execute, etc.)
    const sqlPlan = extractFirstSqlPlan(rhs, defaultEngine, varSql)
    if (sqlPlan) {
      const idx = emitSql(sqlPlan, text, prev, { varName: lhs && !lhs.includes(",") ? lhs : undefined, edgeLabel })
      return idx >= 0 ? [idx] : prev
    }

    // 2. HTTP calls
    if (/\b(?:urllib\.request\.\w+|requests\.\w+|httpx\.\w+|urlopen)\s*\(/.test(rhs)) {
      const idx = push(
        { kind: "transform", opClass: "fn", sym: "◆", opLabel: "http", detail: trunc(rhs, 24), source: text, varName: lhs, edgeKind: "data", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 3. Parse / file read ops (json.loads, csv.reader, open, read_text)
    const parseM = rhs.match(/\b(json\.loads?|csv\.\w*reader|open|yaml\.safe_load|tomllib\.loads)\s*\(|\.(read_text|read_bytes|readlines)\s*\(/)
    if (parseM) {
      const opName = (parseM[1] || parseM[2] || "parse").replace(/^\./, "")
      const idx = push(
        { kind: "transform", opClass: "parse", sym: "{}", opLabel: opName, detail: lhs ? `${lhs} ←` : "python", source: text, varName: lhs, edgeKind: "data", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 4. Regex ops
    const reM = rhs.match(/\bre\.(findall|finditer|search|match|sub|split)\s*\(/)
    if (reM) {
      const idx = push(
        { kind: "transform", opClass: "regex", sym: "~", opLabel: `re.${reM[1]}`, detail: trunc(rhs, 24), source: text, varName: lhs, edgeKind: "data", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 5. Python comprehension `[... for x in ... if ...]`
    const compM = rhs.match(/^[[{(][\s\S]*\bfor\s+([\w,\s]+?)\s+in\s+([\s\S]+?)[\]})]$/)
    if (compM) {
      const hasFilter = /\bif\b/.test(compM[2])
      const idx = push(
        {
          kind: "transform",
          opClass: hasFilter ? "filter" : "map",
          sym: hasFilter ? "∇" : "↦",
          opLabel: hasFilter ? "comprehension·if" : "comprehension",
          detail: trunc(rhs, 24),
          source: text,
          varName: lhs,
          edgeKind: "data",
          edgeLabel,
        },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 6. Aggregations / sorting
    const aggM = rhs.match(/\b(sorted|sum|Counter|defaultdict|groupby|mean|min|max)\s*\(/)
    if (aggM) {
      const isSort = aggM[1] === "sorted"
      const idx = push(
        {
          kind: "transform",
          opClass: isSort ? "sort" : "reduce",
          sym: isSort ? "⇅" : "Σ",
          opLabel: aggM[1],
          detail: trunc(rhs, 24),
          source: text,
          varName: lhs,
          edgeKind: "data",
          edgeLabel,
        },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 6b. File writes / artifact export / subprocess
    const writeM = rhs.match(/\b(json\.dumps?|yaml\.safe_dump|shutil\.copy\w*|os\.makedirs)\s*\(|\.(write_text|write_bytes|savefig|to_csv|to_json|to_parquet)\s*\(/)
    if (writeM) {
      const opName = (writeM[1] || writeM[2] || "write").replace(/^\./, "")
      if (opName !== "json.dumps" || lhs) {
        const idx = push(
          { kind: "transform", opClass: "fn", sym: "✎", opLabel: opName, detail: lhs ? `${lhs} ←` : trunc(rhs, 24), source: text, varName: lhs, edgeKind: "data", edgeLabel },
          prev,
        )
        return idx >= 0 ? [idx] : prev
      }
    }

    if (/\b(?:subprocess\.(?:run|Popen|check_output|check_call)|os\.system)\s*\(/.test(rhs)) {
      const idx = push(
        { kind: "transform", opClass: "fn", sym: "◆", opLabel: "subprocess", detail: trunc(rhs, 24), source: text, varName: lhs, edgeKind: "effect", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 7. Output / print
    const printM = text.match(/^(?:print|sys\.stdout\.write)\s*\(([\s\S]*)\)$/)
    if (printM) {
      // Avoid emitting 10 separate banner prints in a row: merge consecutive banner-only prints
      const arg = printM[1].trim()
      if (/^[fFrR]?['"]={2,}.*={2,}['"]$/.test(arg)) return prev
      const last = prev.length === 1 ? stages[prev[0]] : undefined
      if (last && last.opLabel === "print" && !edgeLabel) {
        last.detail = trunc(`${last.detail ?? ""}, ${arg}`, 26)
        last.source = `${last.source}\n${text}`
        return prev
      }
      const idx = push(
        { kind: "transform", opClass: "fn", sym: "◆", opLabel: "print", detail: trunc(arg, 24), source: text, edgeKind: "data", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    // 8. Collection mutation (`arr.append(...)`, `items.extend(...)`, `seen.add(...)`)
    const mutM = text.match(/^([A-Za-z_][\w.]*)\.(append|extend|add|update)\s*\(([\s\S]*)\)$/)
    if (mutM) {
      const idx = push(
        { kind: "transform", opClass: "gather", sym: "⊕", opLabel: `${mutM[1]}.${mutM[2]}`, detail: trunc(mutM[3], 22), source: text, varName: mutM[1], edgeKind: "data", edgeLabel },
        prev,
      )
      return idx >= 0 ? [idx] : prev
    }

    return prev
  }

  /** Walk a sequence of sibling Python blocks, wiring control & dataflow in order. */
  const walkList = (blocks: PyBlock[], incoming: number[], firstEdgeLabel?: string): number[] => {
    let cur = incoming
    let pendingLabel = firstEdgeLabel

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i]
      const { head, inline } = splitInlineBody(blk.header.text)
      const inlineBlocks: PyBlock[] = inline
        ? splitTopLevelSemicolons(inline).map((piece) => ({ header: { indent: blk.header.indent + 2, text: piece }, body: [] }))
        : []
      const bodyBlocks: PyBlock[] = [...inlineBlocks, ...blk.body]

      // `for ... in ...:`
      const forH = splitForHeader(head)
      if (forH) {
        let loopIn = cur
        let loopEdgeLabel = pendingLabel
        let loopDetail = `in ${trunc(forH.iter, 22)}`

        // CRITICAL FIX: if the loop iterates directly over an embedded SQL query (`for eid, raw in con.execute("SELECT ...")`),
        // unpack the SQL query into its own relational-algebra SqlPlan node feeding the loop!
        const iterSql = extractFirstSqlPlan(forH.iter, defaultEngine, varSql)
        if (iterSql) {
          const sqlIdx = emitSql(iterSql, forH.iter, cur, { edgeLabel: pendingLabel })
          if (sqlIdx >= 0) {
            loopIn = [sqlIdx]
            loopEdgeLabel = "rows"
            loopDetail = `rows → ${trunc(forH.vars, 18)}`
          }
        }

        const pyIter = iterSql ? null : parsePythonIterCount(forH.vars, forH.iter)
        const loopIdx = push(
          {
            kind: "loop",
            opClass: "loop",
            sym: "↻",
            opLabel: `for ${trunc(forH.vars, 14)}${pyIter ? ` ×${pyIter.count}` : ""}`,
            detail: loopDetail,
            source: head,
            edgeKind: iterSql ? "data" : "control",
            edgeLabel: loopEdgeLabel,
            staticIterations: pyIter?.count,
            iterLabels: pyIter?.labels,
          },
          loopIn,
        )
        pendingLabel = undefined

        if (loopIdx >= 0) {
          const bodyStart = stages.length
          let bodyOut = walkList(bodyBlocks, [loopIdx])
          if (stages.length === bodyStart && bodyBlocks.length > 0) {
            const firstMeaningful = bodyBlocks.find((b) => !/^(?:pass|continue|break|import\b|from\b)/.test(b.header.text))
            if (firstMeaningful) {
              const fbIdx = push(
                {
                  kind: "transform",
                  opClass: "expr",
                  sym: "↦",
                  opLabel: trunc(firstMeaningful.header.text.split(/[=(]/)[0].trim() || "step", 18),
                  detail: trunc(firstMeaningful.header.text, 24),
                  source: firstMeaningful.header.text,
                  edgeKind: "control",
                },
                [loopIdx],
              )
              if (fbIdx >= 0) bodyOut = [fbIdx]
            }
          }
          if (stages.length > bodyStart) {
            const bodyIdxs: number[] = []
            for (let bi = bodyStart; bi < stages.length; bi++) bodyIdxs.push(bi)
            stages[loopIdx].loopBodyIdxs = bodyIdxs
          }
          cur = bodyOut.length ? bodyOut : [loopIdx]
        }
        continue
      }

      // `while <cond>:`
      const whileM = head.match(/^while\s+([\s\S]+):$/)
      if (whileM) {
        const loopIdx = push(
          {
            kind: "loop",
            opClass: "loop",
            sym: "↻",
            opLabel: "while",
            detail: trunc(whileM[1], 24),
            source: head,
            edgeKind: "control",
            edgeLabel: pendingLabel,
          },
          cur,
        )
        pendingLabel = undefined
        if (loopIdx >= 0) {
          const bodyStart = stages.length
          let bodyOut = walkList(bodyBlocks, [loopIdx])
          if (stages.length === bodyStart && bodyBlocks.length > 0) {
            const firstMeaningful = bodyBlocks.find((b) => !/^(?:pass|continue|break|import\b|from\b)/.test(b.header.text))
            if (firstMeaningful) {
              const fbIdx = push(
                {
                  kind: "transform",
                  opClass: "expr",
                  sym: "↦",
                  opLabel: trunc(firstMeaningful.header.text.split(/[=(]/)[0].trim() || "step", 18),
                  detail: trunc(firstMeaningful.header.text, 24),
                  source: firstMeaningful.header.text,
                  edgeKind: "control",
                },
                [loopIdx],
              )
              if (fbIdx >= 0) bodyOut = [fbIdx]
            }
          }
          if (stages.length > bodyStart) {
            const bodyIdxs: number[] = []
            for (let bi = bodyStart; bi < stages.length; bi++) bodyIdxs.push(bi)
            stages[loopIdx].loopBodyIdxs = bodyIdxs
          }
          cur = bodyOut.length ? bodyOut : [loopIdx]
        }
        continue
      }

      // `if <cond>:` (consume trailing sibling `elif` / `else` blocks as branches of one conditional fan-out)
      const ifM = head.match(/^if\s+([\s\S]+):$/)
      if (ifM) {
        const gateIdx = push(
          {
            kind: "gate",
            opClass: "branch",
            sym: "◇",
            opLabel: "if",
            detail: trunc(ifM[1], 24),
            source: head,
            edgeKind: "control",
            edgeLabel: pendingLabel,
          },
          cur,
        )
        pendingLabel = undefined
        if (gateIdx < 0) continue

        const branchOuts: number[] = []
        const thenOut = walkList(bodyBlocks, [gateIdx], "T")
        branchOuts.push(...thenOut)

        // Attach following elif / else siblings cleanly
        let prevGate = gateIdx
        while (i + 1 < blocks.length && /^(?:elif\b|else\s*:)/.test(blocks[i + 1].header.text)) {
          i++
          const nextBlk = blocks[i]
          const { head: nHead, inline: nInline } = splitInlineBody(nextBlk.header.text)
          const nBody: PyBlock[] = nInline
            ? [{ header: { indent: nextBlk.header.indent + 2, text: nInline }, body: [] }, ...nextBlk.body]
            : nextBlk.body
          const elifM = nHead.match(/^elif\s+([\s\S]+):$/)
          if (elifM) {
            const elifIdx = push(
              {
                kind: "gate",
                opClass: "branch",
                sym: "◇",
                opLabel: "elif",
                detail: trunc(elifM[1], 24),
                source: nHead,
                edgeKind: "control",
                edgeLabel: "F",
              },
              [prevGate],
            )
            if (elifIdx >= 0) {
              prevGate = elifIdx
              branchOuts.push(...walkList(nBody, [elifIdx], "T"))
            }
          } else {
            branchOuts.push(...walkList(nBody, [prevGate], "F"))
          }
        }
        const uniqueOuts = [...new Set(branchOuts.filter((x) => x >= 0))]
        cur = uniqueOuts.length ? uniqueOuts : [gateIdx]
        continue
      }

      // `with <expr> [as <var>]:` -> unpack any SQL/file open in header, then walk body
      const withM = head.match(/^with\s+([\s\S]+?)(?:\s+as\s+([\w,\s]+))?:$/)
      if (withM) {
        const expr = withM[1].trim()
        const varName = withM[2]?.trim()
        const withSql = extractFirstSqlPlan(expr, defaultEngine, varSql)
        if (withSql) {
          const sqlIdx = emitSql(withSql, head, cur, { varName, edgeLabel: pendingLabel })
          cur = sqlIdx >= 0 ? [sqlIdx] : cur
          pendingLabel = undefined
        } else if (/\bopen\s*\(/.test(expr)) {
          const idx = push(
            { kind: "transform", opClass: "parse", sym: "{}", opLabel: "open", detail: trunc(expr, 24), source: head, varName, edgeKind: "data", edgeLabel: pendingLabel },
            cur,
          )
          cur = idx >= 0 ? [idx] : cur
          pendingLabel = undefined
        }
        cur = walkList(bodyBlocks, cur, pendingLabel)
        pendingLabel = undefined
        continue
      }

      // `def name(...):` / `try:` / `except:` / `finally:` -> walk inner body so SQL/loops inside helpers aren't invisible
      if (/^(?:async\s+)?def\s+|^try\s*:|^except\b|^finally\s*:/.test(head)) {
        cur = walkList(bodyBlocks, cur, pendingLabel)
        pendingLabel = undefined
        continue
      }

      // Simple statement
      const next = handleSimple(head, cur, pendingLabel)
      if (next !== cur) pendingLabel = undefined
      cur = next
    }

    return cur
  }

  walkList(tree, [])
  return stages
}
