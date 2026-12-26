// Recursive polyglot shell decomposer for Codemode wiring diagrams: turns `tools.bash({ command })` into nested stages
// across language boundaries (bash -> subshells/pipelines/loops/conditionals -> python/node/bun/sqlite3/duckdb/jq -> SQL).
//   - statements (newline, `;`) each get a branch, in order, and their printed output meets at ⊕ stdout
//   - silent/barrier statements (sleep, > file, git commit, X=...) sit on the trunk: what follows hangs below them
//   - `a | b` and `a && b` chain; for / while / if / bash -c nest recursively up to MAX_DEPTH = 6
//   - python (-c or heredoc) delegates to the indentation-aware block parser (`python-subcircuit.ts`)
//   - sqlite3 / duckdb CLI invocations & embedded Python/JS SQL attach `sqlPlan` for nested SqlCompoundBox rendering
import { parseJsSubcircuit } from "./js-subcircuit.ts"
import { parsePythonSubcircuit, type PyStage, type SubStageKind, type SubStageOpClass } from "./python-subcircuit.ts"
import { extractFirstSqlPlan, extractStringLiterals, looksLikeSql, parseSqlToPlan, type SqlPlan } from "./sql-plan.ts"

export type SubStage = {
  kind: SubStageKind
  opClass: SubStageOpClass
  sym: string
  opLabel: string
  detail?: string
  source: string
  /** Shell variable this stage fills (X=$(...)) */
  varName?: string
  edgeKind?: "data" | "control" | "effect"
  edgeLabel?: string
  /** Stages feeding this one, by index; [] = the bash call itself */
  from: number[]
  /** The stage whose output is the call's result */
  isOut?: boolean
  /** Exact static iteration count for shell / python loops when statically known */
  staticIterations?: number
  /** Per-iteration binding labels (e.g. "$id=15", "$id=23", …) for hover/drill-in */
  iterLabels?: string[]
  /** Stage indices belonging directly to this loop's body */
  loopBodyIdxs?: number[]
  /** Parsed relational-algebra SQL plan for sqlite3 / duckdb / Python con.execute / JS embedded SQL */
  sqlPlan?: SqlPlan
}

/** Scan a JS string or template literal starting at index `start` (the opening quote/backtick), honoring escapes & `${...}`. */
function readJsStringLiteral(src: string, start: number): { raw: string; quote: string } | null {
  const q = src[start]
  if (q !== "`" && q !== '"' && q !== "'") return null
  let i = start + 1
  let buf = ""
  while (i < src.length) {
    const ch = src[i]
    if (ch === "\\" && i + 1 < src.length) {
      const nxt = src[i + 1]
      if (nxt === "\n") {
        // JS string/template line continuation removes backslash + newline
        i += 2
        continue
      }
      if (nxt === "\r" && src[i + 2] === "\n") {
        i += 3
        continue
      }
      if (nxt === "n") buf += "\n"
      else if (nxt === "t") buf += "\t"
      else if (nxt === "r") buf += "\r"
      else if (nxt === "\\" || nxt === '"' || nxt === "'" || nxt === "`" || nxt === "$") buf += nxt
      else buf += "\\" + nxt
      i += 2
      continue
    }
    if (q === "`" && ch === "$" && src[i + 1] === "{") {
      // Preserve template interpolation verbatim while balancing nested braces & strings inside `${...}`
      let j = i + 2
      let depth = 1
      let innerQ = ""
      while (j < src.length && depth > 0) {
        const c = src[j]
        if (innerQ) {
          if (c === "\\" && j + 1 < src.length) {
            j += 2
            continue
          }
          if (c === innerQ) innerQ = ""
          j++
          continue
        }
        if (c === '"' || c === "'" || c === "`") innerQ = c
        else if (c === "{") depth++
        else if (c === "}") depth--
        j++
      }
      buf += src.slice(i, j)
      i = j
      continue
    }
    if (ch === q) {
      return { raw: buf, quote: q }
    }
    buf += ch
    i++
  }
  return null
}

/** Extract the raw command string from a runtime `call.args` or JS AST `tools.bash({ command: ... })` slice. */
export function extractBashCommand(argsOrSource: string, constStrings?: Map<string, string>): string | null {
  const s = argsOrSource.trim()
  if (!s) return null
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s) as { command?: unknown }
      if (typeof parsed.command === "string" && parsed.command.trim()) return parsed.command.trim()
    } catch {
      // Truncated JSON from runtime call.args (ends with `...`): fall through or let AST source win
    }
  }
  // Match `{ command: <literal> }` or `{ command: <ident> }`
  const keyM = /\bcommand\s*:\s*/.exec(s)
  if (keyM) {
    const valStart = keyM.index + keyM[0].length
    const lit = readJsStringLiteral(s, valStart)
    if (lit && lit.raw.trim()) return lit.raw.trim()
    if (constStrings) {
      const idM = /^([A-Za-z_$][\w$]*)/.exec(s.slice(valStart))
      if (idM && constStrings.has(idM[1])) {
        const resolved = constStrings.get(idM[1])!.trim()
        if (resolved) return resolved
      }
    }
  }
  // Support helper wrapper invocations like `run('git log ...')` or `run(\`...\`)`
  const callStart = s.indexOf("(")
  if (callStart >= 0 && !s.startsWith("{")) {
    let p = callStart + 1
    while (p < s.length && /\s/.test(s[p])) p++
    const lit = readJsStringLiteral(s, p)
    if (lit && lit.raw.trim()) return lit.raw.trim()
    if (constStrings) {
      const idM = /^([A-Za-z_$][\w$]*)/.exec(s.slice(p))
      if (idM && constStrings.has(idM[1])) {
        const resolved = constStrings.get(idM[1])!.trim()
        if (resolved) return resolved
      }
    }
  }
  return null
}

const REDIRECT = /\s*(?:\d?>&\d|&?\d?>{1,2}\s*\/dev\/null)/g
const ENV_PREFIX = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'$]*)\s+)+(?=\S)/

type Part = { text: string; op: string }

/** Split at top level only: quotes, $(...), heredocs and for/while/if/case blocks stay whole. op is what came before the part. */
function splitShell(src: string, mode: "stmt" | "pipe"): Part[] {
  const out: Part[] = []
  let cur = ""
  let op = ""
  let quote = ""
  let parens = 0
  let blocks = 0
  let cmdPos = true
  let tags: string[] = []
  const cut = (next: string) => {
    if (cur.trim()) out.push({ text: cur.trim(), op })
    cur = ""
    op = next
    cmdPos = true
  }
  for (let i = 0; i < src.length; ) {
    const ch = src[i]
    if (ch === "\\" && quote !== "'") {
      // Shell line continuation `\<newline>` joins physical lines cleanly instead of leaking `\` into the next token
      if (src[i + 1] === "\n") {
        i += 2
        continue
      }
      if (src[i + 1] === "\r" && src[i + 2] === "\n") {
        i += 3
        continue
      }
      cur += src.slice(i, i + 2)
      i += 2
      continue
    }
    if (quote) {
      if (ch === quote) quote = ""
      cur += ch
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === "\x60") {
      quote = ch
      cur += ch
      cmdPos = false
      i++
      continue
    }
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    const here = ch === "<" && src[i - 1] !== "<" ? src.slice(i).match(/^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/) : null
    if (here) {
      tags.push(here[2])
      cur += here[0]
      i += here[0].length
      continue
    }
    if (ch === "\n" && tags.length) {
      cur += ch
      i++
      while (tags.length && i < src.length) {
        const nl = src.indexOf("\n", i)
        const line = src.slice(i, nl < 0 ? src.length : nl)
        cur += line
        i += line.length
        if (line.trim() === tags[0]) tags.shift()
        if (tags.length && i < src.length) {
          cur += "\n"
          i++
        }
      }
      tags = []
      continue
    }
    if (ch === "(") parens++
    else if (ch === ")" && parens > 0) parens--
    const word = /[a-z]/.test(ch) && !/[\w$./-]/.test(src[i - 1] ?? " ") ? src.slice(i).match(/^[a-z]+(?![\w./=-])/)?.[0] : undefined
    if (word && cmdPos && !parens) {
      if (/^(for|while|until|if|case)$/.test(word)) blocks++
      else if (/^(done|fi|esac)$/.test(word)) blocks = Math.max(0, blocks - 1)
      cur += word
      i += word.length
      cmdPos = /^(do|then|else|elif|while|until|if)$/.test(word)
      continue
    }
    const two = src.slice(i, i + 2)
    const top = !parens && !blocks
    if (two === "&&" || two === "||") {
      if (top && mode === "stmt") cut(two)
      else {
        cur += two
        cmdPos = true
      }
      i += 2
      continue
    }
    if (ch === "|" || ch === ";" || ch === "\n" || (ch === "&" && src[i - 1] !== ">" && src[i + 1] !== ">")) {
      if (top && (ch === "|") === (mode === "pipe")) cut(ch)
      else {
        cur += ch
        cmdPos = true
      }
      i++
      continue
    }
    if (!/\s/.test(ch)) cmdPos = false
    cur += ch
    i++
  }
  cut("")
  return out
}

const trunc = (s: string, max = 26) => {
  const clean = s.replace(/\s+/g, " ").trim()
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean
}

type Op = Omit<SubStage, "edgeKind" | "edgeLabel" | "from" | "isOut">

function classifyShellCmd(cmd: string): Op {
  const c = cmd.replace(REDIRECT, "").replace(ENV_PREFIX, "").trim() || cmd.trim()
  const tokens = c.split(/\s+/)
  const bin = (tokens[0] || "").replace(/^['"]|['"]$/g, "").replace(/^.*\//, "")
  const rest = tokens.slice(1).join(" ")

  if (/^(grep|egrep|fgrep|rg|ag)$/.test(bin)) {
    const neg = /\s-v\b/.test(c)
    const patMatch = c.match(/['"]([^'"]{1,32})['"]/) || c.match(/(?:^|\s)([^-'"\s][^\s]{1,24})\s*$/)
    return {
      kind: "transform",
      opClass: "filter",
      sym: "∇",
      opLabel: neg ? `${bin} -v` : bin,
      detail: patMatch ? trunc(patMatch[1], 22) : trunc(rest, 22),
      source: c,
    }
  }
  if (/^(head|tail|sed|cut)$/.test(bin)) {
    const nMatch = c.match(/-n\s+(\d+)/)
    if (bin === "head" || bin === "tail") {
      return {
        kind: "transform",
        opClass: "slice",
        sym: "✂",
        opLabel: nMatch ? `${bin} -n ${nMatch[1]}` : bin,
        detail: undefined,
        source: c,
      }
    }
    return { kind: "transform", opClass: "map", sym: "↦", opLabel: bin, detail: trunc(rest, 22), source: c }
  }
  if (/^(awk|jq|tr|xargs)$/.test(bin)) {
    return {
      kind: "transform",
      opClass: bin === "jq" ? "parse" : "map",
      sym: bin === "jq" ? "{}" : "↦",
      opLabel: bin,
      detail: trunc(rest, 24),
      source: c,
    }
  }
  if (/^(sort|uniq)$/.test(bin)) {
    return { kind: "transform", opClass: "sort", sym: "⇅", opLabel: bin, detail: rest ? trunc(rest, 18) : undefined, source: c }
  }
  if (/^(wc)$/.test(bin)) {
    return { kind: "transform", opClass: "reduce", sym: "Σ", opLabel: "wc", detail: rest ? trunc(rest, 16) : undefined, source: c }
  }
  const sub = tokens[1] && !tokens[1].startsWith("-") ? `${bin} ${tokens[1]}` : bin
  const detailTokens = tokens[1] && !tokens[1].startsWith("-") ? tokens.slice(2).join(" ") : rest
  return {
    kind: "transform",
    opClass: "fn",
    sym: "◆",
    opLabel: trunc(sub, 20),
    detail: detailTokens ? trunc(detailTokens, 24) : undefined,
    source: c,
  }
}

const MAX_STAGES = 48
const MAX_DEPTH = 6

/** Infer exact static iteration count & labels for a shell `for var in <rhs>` header. */
function parseShellForItems(varName: string, rhsRaw: string): { count: number; labels: string[]; preview: string } | null {
  const rhs = rhsRaw.trim()
  if (!rhs) return null
  const braceRange = rhs.match(/^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/)
  if (braceRange) {
    const start = Number(braceRange[1])
    const end = Number(braceRange[2])
    const stepRaw = braceRange[3] !== undefined ? Number(braceRange[3]) : start <= end ? 1 : -1
    const step = stepRaw === 0 ? 1 : start <= end ? Math.abs(stepRaw) : -Math.abs(stepRaw)
    const count = Math.floor((end - start) / step) + 1
    if (count >= 1 && count <= 10000) {
      const sample: string[] = []
      for (let i = 0; i < Math.min(count, 40); i++) sample.push(`$${varName}=${start + i * step}`)
      return { count, labels: sample, preview: `${start}..${end}` }
    }
  }
  const braceList = rhs.match(/^\{([^${}*?\x60\s]+)\}$/)
  if (braceList && braceList[1].includes(",")) {
    const items = braceList[1].split(",").filter(Boolean)
    if (items.length >= 1) {
      return { count: items.length, labels: items.slice(0, 40).map((x) => `$${varName}=${x}`), preview: items.join(", ") }
    }
  }
  const seqMatch = rhs.match(/^\$\(\s*seq\s+(-?\d+)(?:\s+(-?\d+))?(?:\s+(-?\d+))?\s*\)$/)
  if (seqMatch) {
    const a = Number(seqMatch[1])
    const b = seqMatch[2] !== undefined ? Number(seqMatch[2]) : undefined
    const c = seqMatch[3] !== undefined ? Number(seqMatch[3]) : undefined
    const start = b === undefined ? 1 : a
    const step = c === undefined ? 1 : b!
    const end = c === undefined ? (b === undefined ? a : b) : c
    if (step !== 0) {
      const count = Math.floor((end - start) / step) + 1
      if (count >= 1 && count <= 10000) {
        const sample: string[] = []
        for (let i = 0; i < Math.min(count, 40); i++) sample.push(`$${varName}=${start + i * step}`)
        return { count, labels: sample, preview: `seq ${start}..${end}` }
      }
    }
  }
  if (!/[$*?\x60{]/.test(rhs)) {
    const items = rhs.split(/\s+/).filter(Boolean).map((x) => x.replace(/^(['"])(.*)\1$/, "$2"))
    if (items.length >= 1) {
      return { count: items.length, labels: items.slice(0, 40).map((x) => `$${varName}=${x}`), preview: items.join(", ") }
    }
  }
  return null
}

function extractHeredocBody(cmd: string): string | null {
  const here = cmd.match(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?:\n\s*)*$/)
  return here ? here[3] : null
}

function extractFlagCode(cmd: string, flag: string): string | null {
  const re = new RegExp(`(?:^|\\s)${flag}\\s+`)
  const m = re.exec(cmd)
  if (!m) return null
  let i = m.index + m[0].length
  const q = cmd[i]
  if (q !== "'" && q !== '"') return null
  i++
  let buf = ""
  while (i < cmd.length) {
    const ch = cmd[i]
    if (q === "'") {
      // Handle shell single-quote escape pattern '\''
      if (ch === "'" && cmd.slice(i, i + 4) === "'\\''") {
        buf += "'"
        i += 4
        continue
      }
      if (ch === "'") return buf
      buf += ch
      i++
      continue
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      const nxt = cmd[i + 1]
      buf += nxt === '"' || nxt === "\\" || nxt === "$" || nxt === "`" ? nxt : "\\" + nxt
      i += 2
      continue
    }
    if (ch === '"') return buf
    buf += ch
    i++
  }
  return null
}

function pythonBody(cmd: string): string | null {
  const clean = cmd.replace(ENV_PREFIX, "").trim()
  if (!/^(?:\S*\/)?(?:uv\s+run\b[^;\n]*?\s+)?python[\d.]*\s/.test(clean)) return null
  return extractHeredocBody(clean) ?? extractFlagCode(clean, "-c")
}

function nestedShellBody(cmd: string): string | null {
  const clean = cmd.replace(ENV_PREFIX, "").trim()
  if (!/^(?:\S*\/)?(?:bash|sh|zsh)\s/.test(clean)) return null
  return extractFlagCode(clean, "-c") ?? extractHeredocBody(clean)
}

function nodeOrBunBody(cmd: string): string | null {
  const clean = cmd.replace(ENV_PREFIX, "").trim()
  if (!/^(?:\S*\/)?(?:node|bun|tsx|deno)\s/.test(clean)) return null
  return extractFlagCode(clean, "-e") ?? extractFlagCode(clean, "--eval") ?? extractFlagCode(clean, "eval") ?? extractHeredocBody(clean)
}

/** Extract a SqlPlan from `sqlite3 <db> "SELECT ..."` / `duckdb -c "SELECT ..."` / heredoc SQL CLI invocations. */
function extractSqlCliOp(cmd: string): Op | null {
  const clean = cmd.replace(ENV_PREFIX, "").trim()
  const cliM = clean.match(/^(?:\S*\/)?(sqlite3|duckdb)\b/)
  if (!cliM) return null
  const engine: "duckdb" | "sqlite" = cliM[1] === "duckdb" ? "duckdb" : "sqlite"

  // Check heredoc body first (`sqlite3 db.sqlite <<'EOF' ... EOF`), then `-c "..."`, then any quoted SQL arg
  const here = extractHeredocBody(clean)
  let plan: SqlPlan | undefined
  if (here) {
    // Heredoc may hold multiple statements (PRAGMA / SELECT); pick the richest queryable statement
    const stmts = here
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
    for (let i = stmts.length - 1; i >= 0; i--) {
      if (looksLikeSql(stmts[i])) {
        plan = parseSqlToPlan(stmts[i], engine)
        if (plan) break
      }
    }
    if (!plan) plan = parseSqlToPlan(here, engine)
  }
  if (!plan) {
    for (const lit of extractStringLiterals(clean)) {
      const stmts = lit
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
      for (let i = stmts.length - 1; i >= 0; i--) {
        if (looksLikeSql(stmts[i])) {
          plan = parseSqlToPlan(stmts[i], engine)
          if (plan) break
        }
      }
      if (plan) break
    }
  }
  if (!plan) return null

  const dbArg = clean.match(/\b[\w./~-]+\.(?:sqlite3?|db|duckdb)\b/i)?.[0]
  const dbShort = dbArg ? dbArg.split("/").pop() : undefined
  return {
    kind: "transform",
    opClass: "parse",
    sym: "⋈",
    opLabel: engine,
    detail: dbShort ?? engine,
    source: clean,
    sqlPlan: plan,
  }
}

/** Unpack inline `node -e` / `bun -e` snippets (embedded SQL, file I/O, JSON.parse, fetch, console.log). */
function nodeOps(body: string): Op[] {
  const ops: Op[] = []
  const sqlPlan = extractFirstSqlPlan(body, /\bduckdb\b/i.test(body) ? "duckdb" : "sqlite")
  if (sqlPlan) {
    ops.push({
      kind: "transform",
      opClass: "parse",
      sym: "⋈",
      opLabel: sqlPlan.engine,
      detail: trunc(sqlPlan.root.label, 24),
      source: body,
      sqlPlan,
    })
  }
  if (/\b(?:Bun\.file|readFileSync|readFile)\s*\(/.test(body)) {
    const fileM = /\b(?:Bun\.file|readFileSync|readFile)\s*\(\s*(['"`])([^'"`]+)\1/.exec(body)
    ops.push({ kind: "transform", opClass: "parse", sym: "{}", opLabel: "readFile", detail: fileM ? trunc(fileM[2].split("/").pop() || fileM[2], 22) : "js", source: body })
  }
  if (/\bfetch\s*\(/.test(body)) {
    ops.push({ kind: "transform", opClass: "fn", sym: "◆", opLabel: "fetch", detail: "js", source: body })
  }
  if (/\bJSON\.parse\s*\(/.test(body)) {
    ops.push({ kind: "transform", opClass: "parse", sym: "{}", opLabel: "JSON.parse", detail: "js", source: body })
  }
  const importM = /\bimport\s+\{\s*([A-Za-z_]\w*)/.exec(body)
  if (importM && !ops.length) {
    ops.push({ kind: "transform", opClass: "fn", sym: "λ", opLabel: importM[1], detail: "bun/node", source: body })
  }
  if (/\b(?:Bun\.write|writeFileSync|writeFile)\s*\(/.test(body)) {
    const outM = /\b(?:Bun\.write|writeFileSync|writeFile)\s*\(\s*(['"`])([^'"`]+)\1/.exec(body)
    ops.push({ kind: "transform", opClass: "fn", sym: "✎", opLabel: "writeFile", detail: outM ? trunc(outM[2].split("/").pop() || outM[2], 22) : "js", source: body })
  }
  if (/\bconsole\.log\s*\(/.test(body) && ops.length === 0) {
    ops.push({ kind: "transform", opClass: "fn", sym: "◆", opLabel: "console.log", detail: trunc(body, 22), source: body })
  }
  return ops
}

/** Commands that only set the scene and print nothing worth a node */
const SCENERY = /^(cd|export|set|true|:|unset|source|\.)(\s|$)/
const ASSIGN = /^([A-Za-z_]\w*)=(?:"?\$\(([\s\S]*)\)"?|\S*|"[^"]*"|'[^']*')$/
const SILENT = /^(sleep|mkdir|touch|rm|cp|mv|kill|wait)\b|(^|\s)(?:1|&)?>{1,2}\s*[^&\s]/
/** Stateful/mutating/build-test-deploy commands form strict sequential barriers — never parallel fan-out branches. */
const SEQUENTIAL_EFFECT =
  /^(?:git\s+(?:add|commit|push|pull|fetch|checkout|switch|merge|rebase|reset|stash|tag|rm|mv|cherry-pick|revert)\b|(?:\S*\/)?(?:python[\d.]*\s+\S+\.py|bash\s+\S+\.sh|sh\s+\S+\.sh|swift|tectonic)\b|bun\s+(?:test|run|install|add|remove|build|scripts\/)\b|(?:npm|pnpm|yarn|uv|pip|brew|cargo|make|launchctl)\b|rexcel\s+(?:set|rm|stop|land|revert)\b|rex\s+(?:block|send|new|kill|cp|do)\b|(?:rm|mv|cp|mkdir|chmod|chown|ln|touch|kill|pkill|tee)\b|sed\s+-i\b)/

/**
 * Recursively decompose a bash script across language boundaries into stages with explicit inputs (`from`) and `sqlPlan`.
 * Returns null for a single plain non-SQL command so trivial flat calls stay compact.
 */
export function parseBashSubcircuit(cmd: string): SubStage[] | null {
  if (!cmd.trim()) return null
  const stages: SubStage[] = []
  const visited = new Set<string>()
  let dropped = 0

  const push = (op: Op, from: number[], edgeKind: SubStage["edgeKind"], edgeLabel?: string): number[] => {
    if (stages.length >= MAX_STAGES) {
      dropped++
      return from
    }
    stages.push({ ...op, from, edgeKind, edgeLabel })
    return [stages.length - 1]
  }

  /** Splice nested Python or JS/TS subcircuit stages into `stages`, remapping `from` and `loopBodyIdxs`. */
  const spliceSubStages = (
    subStages: PyStage[],
    from: number[],
    kind: SubStage["edgeKind"],
    label: string | undefined,
  ): number[] => {
    const base = stages.length
    const idxMap = new Map<number, number>()
    const leaves = new Set<number>()
    for (let i = 0; i < subStages.length; i++) {
      const ps = subStages[i]
      const mappedFrom = ps.from.length
        ? ps.from.map((f) => idxMap.get(f)).filter((x): x is number => x !== undefined)
        : from
      const gIdx = stages.length
      idxMap.set(i, gIdx)
      for (const f of mappedFrom) leaves.delete(f)
      leaves.add(gIdx)
      stages.push({
        kind: ps.kind,
        opClass: ps.opClass,
        sym: ps.sym,
        opLabel: ps.opLabel,
        detail: ps.detail,
        source: ps.source,
        varName: ps.varName,
        edgeKind: ps.from.length ? (ps.edgeKind ?? "data") : (ps.edgeKind ?? kind),
        edgeLabel: ps.from.length ? ps.edgeLabel : (ps.edgeLabel ?? label),
        from: mappedFrom,
        staticIterations: ps.staticIterations,
        iterLabels: ps.iterLabels,
        sqlPlan: ps.sqlPlan,
      })
    }
    for (let i = 0; i < subStages.length; i++) {
      const body = subStages[i].loopBodyIdxs
      const gIdx = idxMap.get(i)
      if (body?.length && gIdx !== undefined) {
        stages[gIdx].loopBodyIdxs = body.map((bi) => idxMap.get(bi)).filter((x): x is number => x !== undefined)
      }
    }
    const outLeaves = [...leaves].filter((x) => x >= base)
    return outLeaves.length ? outLeaves : [stages.length - 1]
  }

  /** One command (possibly compound or polyglot). Recurses up to MAX_DEPTH across bash/python/node/SQL boundaries. */
  const command = (src: string, from: number[], kind: SubStage["edgeKind"], label: string | undefined, depth: number): number[] => {
    const trimmed = src.trim()
    if (!trimmed) return from

    if (depth < MAX_DEPTH && !visited.has(trimmed)) {
      visited.add(trimmed)

      // 1. Shell loop: for / while / until
      const loop = trimmed.match(/^(for|while|until)\s+([\s\S]*?)(?:;|\n)\s*do\b([\s\S]*)\bdone\b[^\n]*$/)
      if (loop) {
        const it = loop[1] === "for" ? loop[2].match(/^(\w+)\s+in\s+([\s\S]*)$/) : null
        const parsed = it ? parseShellForItems(it[1], it[2]) : null
        const head = push(
          {
            kind: "loop",
            opClass: "loop",
            sym: "↻",
            opLabel: it ? "for " + it[1] + (parsed ? " ×" + parsed.count : "") : loop[1],
            detail: trunc(parsed ? parsed.preview : it ? "in " + it[2] : loop[2], 26),
            source: trimmed,
            staticIterations: parsed?.count,
            iterLabels: parsed?.labels,
          },
          from,
          kind,
          label,
        )
        const bodyStart = stages.length
        const r = block(loop[3], head, it ? "$" + it[1] : undefined, depth + 1)
        if (head.length === 1 && stages.length > bodyStart) {
          const bodyIdxs: number[] = []
          for (let idx = bodyStart; idx < stages.length; idx++) bodyIdxs.push(idx)
          stages[head[0]].loopBodyIdxs = bodyIdxs
        }
        return r.outs.length ? r.outs : r.trunk
      }

      // 2. Shell conditional: if ... then ... [elif/else] ... fi
      const cond = trimmed.match(/^if\s+([\s\S]*?)(?:;|\n)\s*then\b([\s\S]*)\bfi\b[^\n]*$/)
      if (cond) {
        const head = push({ kind: "gate", opClass: "branch", sym: "◇", opLabel: "if", detail: trunc(cond[1], 24), source: trimmed }, from, kind, label)
        const arms = /\b(if|elif)\b/.test(cond[2]) ? [cond[2]] : cond[2].split(/(?:^|[;\n])\s*else\b/)
        const outs = arms.slice(0, 2).flatMap((arm, i) => {
          const r = block(arm, head, i ? "F" : "T", depth + 1)
          return r.outs.length ? r.outs : r.trunk
        })
        return [...new Set(outs)]
      }

      // 3. Subshell (...) or brace group {...}
      const group = trimmed.match(/^[({]([\s\S]*)[)}]\s*(?:\d?>&?\s*\S+\s*)*$/)
      if (group) {
        const r = block(group[1], from, label, depth + 1)
        return r.outs.length ? r.outs : r.trunk
      }

      // 4. Nested bash -c / sh -c / zsh -c
      const innerSh = nestedShellBody(trimmed)
      if (innerSh && innerSh.trim() && innerSh.trim() !== trimmed) {
        const r = block(innerSh, from, label, depth + 1)
        return r.outs.length ? r.outs : r.trunk
      }

      // 5. Python (-c or heredoc) -> full indentation-aware block & embedded SQL unpacker
      const py = pythonBody(trimmed)
      if (py) {
        const budget = Math.max(0, MAX_STAGES - stages.length)
        const pyStages = budget > 0 ? parsePythonSubcircuit(py, budget) : []
        if (pyStages.length) return spliceSubStages(pyStages, from, kind, label)
      }

      // 6. Direct sqlite3 / duckdb CLI query -> nested SqlCompoundBox stage
      const sqlCli = extractSqlCliOp(trimmed)
      if (sqlCli) {
        return push(sqlCli, from, kind, label)
      }

      // 7. Inline bun -e / node -e / tsx -e / deno eval / heredoc -> full JS/TS AST subcircuit unpacker
      const jsBody = nodeOrBunBody(trimmed)
      if (jsBody) {
        const budget = Math.max(0, MAX_STAGES - stages.length)
        const jsStages = budget > 0 ? parseJsSubcircuit(jsBody, budget) : []
        if (jsStages.length) return spliceSubStages(jsStages, from, kind, label)
        const jOps = nodeOps(jsBody)
        if (jOps.length) {
          return jOps.reduce((prev, op, i) => push(op, prev, i ? "data" : kind, i ? undefined : label), from)
        }
      }
    }

    return push({ ...classifyShellCmd(trimmed), source: trimmed }, from, kind, label)
  }

  const pipeline = (src: string, from: number[], kind: SubStage["edgeKind"], label: string | undefined, depth: number): number[] =>
    splitShell(src, "pipe").reduce((prev, p, i) => command(p.text, prev, i ? "data" : kind, i ? "|" : label, depth), from)

  /** A run of statements: silent & mutating/barrier commands (or `set -e` fail-fast mode) extend the sequential trunk; independent probes branch off it. */
  const block = (src: string, from: number[], firstLabel: string | undefined, depth: number): { outs: number[]; trunk: number[] } => {
    let trunk = from
    let last = from
    let outs: number[] = []
    let label = firstLabel
    let lastPrinted: number[] = []
    let strictSeq = false
    for (const { text, op } of splitShell(src, "stmt")) {
      // Honor shell fail-fast mode (`set -e`, `set -euo pipefail`, `set -o errexit`) as strict sequential barriers
      if (/^set\s+/.test(text)) {
        if (/\s-[a-z]*e|\s-o\s+errexit\b/.test(text)) strictSeq = true
        else if (/\s\+[a-z]*e|\s\+o\s+errexit\b/.test(text)) strictSeq = false
        continue
      }
      if (SCENERY.test(text) || (op === "||" && /^(true|:|echo\b)/.test(text))) continue
      const banner = text.match(/^echo\s+["']?[=\-# ]*(.*?)[=\-# ]*["']?$/)
      if (banner) {
        if (!label && !/^\$|^$/.test(banner[1])) label = trunc(banner[1], 16)
        continue
      }
      const chained = (op === "&&" || op === "||") && last !== from
      const assign = text.match(ASSIGN)
      if (assign && !assign[2]) continue
      const clean = text.replace(ENV_PREFIX, "").replace(/'[^']*'|"[^"]*"/g, "''")
      const silent = !!assign || (SILENT.test(clean) && !/<</.test(text))
      const barrier = !assign && (strictSeq || SEQUENTIAL_EFFECT.test(clean))
      const seq = chained || silent || barrier
      const before = stages.length
      const srcFrom = seq && last !== from ? last : trunk
      const end = pipeline(assign ? assign[2] : text, srcFrom, seq ? "effect" : "control", chained ? op : label, depth)
      if (assign && end[0] !== undefined && end[0] >= before) stages[end[0]].varName = assign[1]
      label = undefined
      if (chained || barrier) outs = outs.filter((o) => !lastPrinted.includes(o))
      last = end
      if (silent || barrier) {
        trunk = end
        lastPrinted = barrier ? end : []
        if (barrier) outs = [...new Set([...outs.filter((o) => !srcFrom.includes(o)), ...end])]
      } else {
        outs = [...new Set([...outs.filter((o) => !srcFrom.includes(o)), ...end])]
        lastPrinted = end
      }
    }
    return { outs, trunk }
  }

  const { outs, trunk } = block(cmd, [], undefined, 0)
  const hasSql = stages.some((st) => !!st.sqlPlan)
  if (stages.length < 2 && !hasSql) return null
  let result = outs.length ? outs : trunk
  if (result.length > 1 || dropped) {
    stages.push({
      kind: "transform",
      opClass: "gather",
      sym: "⊕",
      opLabel: "stdout",
      detail: dropped ? "+" + dropped + " more steps" : result.length + " outputs, in order",
      source: cmd,
      from: result,
      edgeKind: "data",
    })
    result = [stages.length - 1]
  }
  if (result.length) stages[result[0]].isOut = true
  return stages
}
