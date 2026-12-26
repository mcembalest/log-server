// Zero-dependency JS lexer & lightweight recursive-descent AST parser for Codemode scripts.
// ============================================================================
// 1. Lexer (handles comments, strings, nested template literals, regex vs div)
// ============================================================================

type TokKind = "id" | "num" | "str" | "tpl" | "regex" | "punc" | "eof"

type Tok = {
  kind: TokKind
  val: string
  start: number
  end: number
  line: number
  /** For template literals with ${...}, inner expression source slices */
  tplExprs?: { src: string; start: number; line: number }[]
}

const REGEX_PREV_KEYWORDS = new Set(["return","typeof","void","delete","in","of","instanceof","new","await","throw","case","yield","else","do"])

const REGEX_PREV_PUNC = new Set(["(","[","{",",",";",":","?","!","~","+","-","*","/","%","=","<",">","&","|","^","=>","...","==","!=","===","!==","<=",">=","&&","||","??","+=","-=","*=","/=","%=","**","<<",">>",">>>"])

const isIdStart = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127
const isIdCont = (c: number) => isIdStart(c) || (c >= 48 && c <= 57)
const isDigit = (c: number) => c >= 48 && c <= 57

function tokenize(src: string): Tok[] {
  const toks: Tok[] = []
  const n = src.length
  let i = 0
  let line = 1

  const canStartRegex = () => {
    if (!toks.length) return true
    const prev = toks[toks.length - 1]
    if (prev.kind === "punc") return REGEX_PREV_PUNC.has(prev.val)
    if (prev.kind === "id") return REGEX_PREV_KEYWORDS.has(prev.val)
    return false
  }

  const readTemplate = (): Tok => {
    const start = i
    const startLine = line
    const tplExprs: { src: string; start: number; line: number }[] = []
    i++ // skip `
    while (i < n) {
      const ch = src[i]
      if (ch === "\\") {
        if (src[i + 1] === "\n") line++
        i += 2
        continue
      }
      if (ch === "`") {
        i++
        break
      }
      if (ch === "$" && src[i + 1] === "{") {
        i += 2
        const eStart = i
        const eLine = line
        let depth = 1
        while (i < n && depth > 0) {
          const c = src[i]
          if (c === "\n") {
            line++
            i++
          } else if (c === "'" || c === '"') {
            const q = c
            i++
            while (i < n && src[i] !== q) {
              if (src[i] === "\\") i++
              if (src[i] === "\n") line++
              i++
            }
            i++
          } else if (c === "`") {
            readTemplate()
          } else if (c === "/" && src[i + 1] === "/") {
            while (i < n && src[i] !== "\n") i++
          } else if (c === "/" && src[i + 1] === "*") {
            i += 2
            while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
              if (src[i] === "\n") line++
              i++
            }
            i += 2
          } else if (c === "{") {
            depth++
            i++
          } else if (c === "}") {
            depth--
            if (depth === 0) {
              tplExprs.push({ src: src.slice(eStart, i), start: eStart, line: eLine })
              i++
              break
            }
            i++
          } else {
            i++
          }
        }
        continue
      }
      if (ch === "\n") line++
      i++
    }
    return { kind: "tpl", val: src.slice(start, i), start, end: i, line: startLine, tplExprs }
  }

  while (i < n) {
    const ch = src[i]
    const cc = src.charCodeAt(i)
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++
      continue
    }
    if (ch === "\n") {
      line++
      i++
      continue
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2
      while (i < n && src[i] !== "\n") i++
      continue
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++
        i++
      }
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const start = i
      const startLine = line
      const q = ch
      i++
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") line++
          i += 2
          continue
        }
        if (src[i] === "\n") break
        i++
      }
      if (src[i] === q) i++
      toks.push({ kind: "str", val: src.slice(start, i), start, end: i, line: startLine })
      continue
    }
    if (ch === "`") {
      toks.push(readTemplate())
      continue
    }
    if (ch === "/" && canStartRegex()) {
      const start = i
      const startLine = line
      i++
      let inClass = false
      while (i < n) {
        const c = src[i]
        if (c === "\\") {
          i += 2
          continue
        }
        if (c === "[") inClass = true
        else if (c === "]") inClass = false
        else if (c === "/" && !inClass) {
          i++
          while (i < n && /[a-z]/i.test(src[i])) i++
          break
        } else if (c === "\n") {
          break
        }
        i++
      }
      toks.push({ kind: "regex", val: src.slice(start, i), start, end: i, line: startLine })
      continue
    }
    if (isDigit(cc) || (ch === "." && isDigit(src.charCodeAt(i + 1)))) {
      const start = i
      const startLine = line
      while (i < n && /[0-9a-fA-FxXoObB_.eE]/.test(src[i])) {
        if ((src[i] === "e" || src[i] === "E") && (src[i + 1] === "+" || src[i + 1] === "-")) i++
        i++
      }
      toks.push({ kind: "num", val: src.slice(start, i), start, end: i, line: startLine })
      continue
    }
    if (isIdStart(cc)) {
      const start = i
      const startLine = line
      while (i < n && isIdCont(src.charCodeAt(i))) i++
      toks.push({ kind: "id", val: src.slice(start, i), start, end: i, line: startLine })
      continue
    }
    // Multi-char punctuators
    const start = i
    const startLine = line
    const three = src.slice(i, i + 3)
    const two = src.slice(i, i + 2)
    if (["===", "!==", "...", ">>>", "**=", "&&=", "||=", "??="].includes(three)) {
      i += 3
      toks.push({ kind: "punc", val: three, start, end: i, line: startLine })
      continue
    }
    if (["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>"].includes(two)) {
      i += 2
      toks.push({ kind: "punc", val: two, start, end: i, line: startLine })
      continue
    }
    i++
    toks.push({ kind: "punc", val: ch, start, end: i, line: startLine })
  }
  toks.push({ kind: "eof", val: "", start: n, end: n, line })
  return toks
}

// ============================================================================
// 2. Lightweight Recursive-Descent AST Parser
// ============================================================================

export type Pattern =
  | { type: "Id"; name: string }
  | { type: "Arr"; elems: (Pattern | null)[] }
  | { type: "Obj"; props: { key: string; target: Pattern }[] }

export type Expr = { start: number; end: number; line: number } & (
  | { type: "Id"; name: string }
  | { type: "Lit"; raw: string; kind: "num" | "str" | "regex" | "bool" | "null" }
  | { type: "Tpl"; raw: string; exprs: Expr[] }
  | { type: "Arr"; elems: Expr[] }
  | { type: "Obj"; props: { key: string; value: Expr; shorthand?: boolean; spread?: boolean }[] }
  | { type: "Member"; obj: Expr; prop: string; computed: boolean; propExpr?: Expr }
  | { type: "Call"; callee: Expr; args: Expr[] }
  | { type: "Await"; arg: Expr }
  | { type: "Unary"; op: string; arg: Expr }
  | { type: "Binary"; op: string; left: Expr; right: Expr }
  | { type: "Cond"; test: Expr; cons: Expr; alt: Expr }
  | { type: "Assign"; op: string; left: Expr; right: Expr }
  | { type: "Spread"; arg: Expr }
  | { type: "Arrow"; params: string[]; body: Expr | Stmt[]; isAsync?: boolean }
  | { type: "New"; callee: Expr; args: Expr[] }
)

export type Stmt = { start: number; end: number; line: number } & (
  | { type: "Import"; names: string[]; source: string }
  | { type: "VarDecl"; kind: string; decls: { pat: Pattern; init?: Expr }[] }
  | { type: "FuncDecl"; name: string; params: string[]; body: Stmt[] }
  | { type: "Return"; arg?: Expr }
  | { type: "If"; test: Expr; cons: Stmt[]; alt?: Stmt[] }
  | { type: "ForOf"; leftName: string; right: Expr; body: Stmt[] }
  | { type: "For"; init?: Stmt; test?: Expr; update?: Expr; body: Stmt[] }
  | { type: "While"; test: Expr; body: Stmt[] }
  | { type: "Try"; block: Stmt[]; handler?: Stmt[]; finalizer?: Stmt[] }
  | { type: "Block"; body: Stmt[] }
  | { type: "ExprStmt"; expr: Expr }
)

const BIN_PREC: Record<string, number> = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "|": 4,
  "^": 5,
  "&": 6,
  "==": 7,
  "!=": 7,
  "===": 7,
  "!==": 7,
  "<": 8,
  "<=": 8,
  ">": 8,
  ">=": 8,
  in: 8,
  instanceof: 8,
  "<<": 9,
  ">>": 9,
  ">>>": 9,
  "+": 10,
  "-": 10,
  "*": 11,
  "/": 11,
  "%": 11,
  "**": 12,
}

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&&=", "||=", "??="])

export function parseScript(src: string): { stmts: Stmt[]; ok: boolean } {
  const toks = tokenize(src)
  let pos = 0
  let ok = true
  let guard = 0
  const MAX_STEPS = toks.length * 12 + 500

  const peek = (off = 0) => toks[Math.min(toks.length - 1, pos + off)]
  const eat = () => {
    if (++guard > MAX_STEPS) throw new Error("parse guard")
    return toks[Math.min(toks.length - 1, pos++)]
  }
  const match = (kind: TokKind, val?: string) => {
    const t = peek()
    return t.kind === kind && (val === undefined || t.val === val)
  }
  const expectPunc = (v: string) => {
    if (match("punc", v)) {
      eat()
      return true
    }
    return false
  }
  const semi = () => {
    while (match("punc", ";")) eat()
  }

  /** Skip a TypeScript type annotation (after `:` or `as`/`satisfies`), stopping cleanly at delimiters. */
  const skipTypeExpr = (stopAtBrace = false) => {
    let paren = 0
    let brace = 0
    let bracket = 0
    let angle = 0
    const startLine = peek().line
    while (!match("eof")) {
      const tok = peek()
      if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
        if (tok.kind === "punc" && (tok.val === "=" || tok.val === "," || tok.val === ";" || tok.val === ")" || tok.val === "]" || tok.val === "=>" || (stopAtBrace && tok.val === "{"))) {
          break
        }
        // Statement boundary on a new line when not continuing an operator
        if (tok.line > startLine && tok.kind === "id" && /^(const|let|var|for|while|if|return|function|async|try|import|export|interface|type)$/.test(tok.val)) {
          break
        }
      }
      if (tok.kind === "punc") {
        if (tok.val === "(") paren++
        else if (tok.val === ")" && paren > 0) paren--
        else if (tok.val === "{") brace++
        else if (tok.val === "}" && brace > 0) brace--
        else if (tok.val === "[") bracket++
        else if (tok.val === "]" && bracket > 0) bracket--
        else if (tok.val === "<") angle++
        else if (tok.val === ">" && angle > 0) angle--
      }
      eat()
    }
  }

  /** Skip an optional TypeScript generic argument list `<T, U>` before `(` in a call or `new`. */
  const trySkipTypeArgs = (): boolean => {
    if (!match("punc", "<")) return false
    const save = pos
    let depth = 0
    while (!match("eof")) {
      const tok = peek()
      if (tok.kind === "punc" && tok.val === "<") depth++
      else if (tok.kind === "punc" && tok.val === ">") {
        depth--
        eat()
        if (depth === 0) {
          if (match("punc", "(")) return true
          pos = save
          return false
        }
        continue
      } else if (tok.kind === "punc" && (tok.val === ";" || tok.val === "=" || tok.val === "=>" || tok.val === ")")) {
        pos = save
        return false
      }
      eat()
    }
    pos = save
    return false
  }

  const parsePattern = (): Pattern => {
    if (match("punc", "[")) {
      eat()
      const elems: (Pattern | null)[] = []
      while (!match("punc", "]") && !match("eof")) {
        if (match("punc", ",")) {
          elems.push(null)
          eat()
          continue
        }
        if (match("punc", "...")) eat()
        elems.push(parsePattern())
        if (match("punc", "=")) {
          eat()
          parseAssign()
        }
        expectPunc(",")
      }
      expectPunc("]")
      return { type: "Arr", elems }
    }
    if (match("punc", "{")) {
      eat()
      const props: { key: string; target: Pattern }[] = []
      while (!match("punc", "}") && !match("eof")) {
        if (match("punc", "...")) {
          eat()
          const id = eat()
          props.push({ key: id.val, target: { type: "Id", name: id.val } })
          expectPunc(",")
          continue
        }
        const k = eat().val.replace(/^['"]|['"]$/g, "")
        let target: Pattern = { type: "Id", name: k }
        if (match("punc", ":")) {
          eat()
          target = parsePattern()
        }
        if (match("punc", "=")) {
          eat()
          parseAssign()
        }
        props.push({ key: k, target })
        expectPunc(",")
      }
      expectPunc("}")
      return { type: "Obj", props }
    }
    const t = eat()
    return { type: "Id", name: t.val }
  }

  const collectPatNames = (p: Pattern | null, out: string[]) => {
    if (!p) return
    if (p.type === "Id") out.push(p.name)
    else if (p.type === "Arr") p.elems.forEach((e) => collectPatNames(e, out))
    else p.props.forEach((pr) => collectPatNames(pr.target, out))
  }

  const parseBlockOrStmt = (): Stmt[] => {
    if (match("punc", "{")) {
      eat()
      const body: Stmt[] = []
      while (!match("punc", "}") && !match("eof")) {
        const before = pos
        const s = parseStmt()
        if (s) body.push(s)
        if (pos === before) eat()
      }
      expectPunc("}")
      return body
    }
    const s = parseStmt()
    return s ? [s] : []
  }

  const parseStmt = (): Stmt | null => {
    semi()
    const t = peek()
    if (t.kind === "eof") return null

    // ESM import: `import { a, b } from "mod"` / `import x from "mod"` / `import "mod"`
    if (t.kind === "id" && t.val === "import" && !(peek(1).kind === "punc" && peek(1).val === "(")) {
      eat()
      if (match("id", "type")) eat()
      const names: string[] = []
      let source = ""
      if (match("str")) {
        source = eat().val.replace(/^['"]|['"]$/g, "")
      } else {
        while (!match("eof") && !match("punc", ";")) {
          if (match("id", "from")) {
            eat()
            if (match("str")) source = eat().val.replace(/^['"]|['"]$/g, "")
            break
          }
          if (match("punc", "{")) {
            eat()
            while (!match("punc", "}") && !match("eof")) {
              if (match("id", "type")) eat()
              if (match("id")) {
                let name = eat().val
                if (match("id", "as")) {
                  eat()
                  if (match("id")) name = eat().val
                }
                names.push(name)
              } else {
                eat()
              }
              expectPunc(",")
            }
            expectPunc("}")
          } else if (match("punc", "*")) {
            eat()
            if (match("id", "as")) {
              eat()
              if (match("id")) names.push(eat().val)
            }
          } else if (match("id")) {
            names.push(eat().val)
          } else {
            eat()
          }
          expectPunc(",")
        }
      }
      semi()
      return { type: "Import", names, source, start: t.start, end: peek(-1).end, line: t.line }
    }

    // TypeScript `interface Foo { ... }` / `type Foo = ...;` declarations (non-runtime)
    if (t.kind === "id" && t.val === "interface" && peek(1).kind === "id") {
      eat()
      while (!match("eof") && !match("punc", "{")) eat()
      if (match("punc", "{")) {
        let depth = 0
        while (!match("eof")) {
          if (match("punc", "{")) depth++
          else if (match("punc", "}")) {
            depth--
            eat()
            if (depth === 0) break
            continue
          }
          eat()
        }
      }
      semi()
      return null
    }
    if (t.kind === "id" && t.val === "type" && peek(1).kind === "id" && (peek(2).val === "=" || peek(2).val === "<")) {
      eat()
      while (!match("eof") && !match("punc", "=")) eat()
      if (expectPunc("=")) skipTypeExpr(false)
      semi()
      return null
    }

    // ESM `export` prefix: unwrap `export const ...` / `export function ...` / `export default ...`
    if (t.kind === "id" && t.val === "export") {
      eat()
      if (match("id", "default")) eat()
      return parseStmt()
    }

    if (t.kind === "id" && (t.val === "const" || t.val === "let" || t.val === "var")) {
      const kind = eat().val
      const decls: { pat: Pattern; init?: Expr }[] = []
      do {
        const pat = parsePattern()
        if (expectPunc(":")) skipTypeExpr(false)
        let init: Expr | undefined
        if (match("punc", "=")) {
          eat()
          init = parseAssign()
        }
        decls.push({ pat, init })
      } while (expectPunc(","))
      semi()
      return { type: "VarDecl", kind, decls, start: t.start, end: peek(-1).end, line: t.line }
    }

    if ((t.kind === "id" && t.val === "function") || (t.kind === "id" && t.val === "async" && peek(1).kind === "id" && peek(1).val === "function")) {
      if (t.val === "async") eat()
      eat() // function
      if (match("punc", "*")) eat()
      const name = match("id") ? eat().val : "anon"
      trySkipTypeArgs()
      const params: string[] = []
      if (expectPunc("(")) {
        while (!match("punc", ")") && !match("eof")) {
          if (match("punc", "...")) eat()
          collectPatNames(parsePattern(), params)
          if (expectPunc("?")) {
            // optional param
          }
          if (expectPunc(":")) skipTypeExpr(false)
          if (match("punc", "=")) {
            eat()
            parseAssign()
          }
          expectPunc(",")
        }
        expectPunc(")")
      }
      if (expectPunc(":")) skipTypeExpr(true)
      const body = parseBlockOrStmt()
      return { type: "FuncDecl", name, params, body, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && t.val === "return") {
      eat()
      let arg: Expr | undefined
      if (!match("punc", ";") && !match("punc", "}") && !match("eof") && peek().line === t.line) {
        arg = parseExpr()
      } else if (match("punc", "(") || match("punc", "{") || match("punc", "[")) {
        arg = parseExpr()
      }
      semi()
      return { type: "Return", arg, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && t.val === "if") {
      eat()
      expectPunc("(")
      const test = parseExpr()
      expectPunc(")")
      const cons = parseBlockOrStmt()
      let alt: Stmt[] | undefined
      if (match("id", "else")) {
        eat()
        alt = parseBlockOrStmt()
      }
      return { type: "If", test, cons, alt, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && t.val === "for") {
      eat()
      if (match("id", "await")) eat()
      expectPunc("(")
      const savePos = pos
      // Try for (const/let/var pat of/in expr)
      if (match("id", "const") || match("id", "let") || match("id", "var") || match("id")) {
        const hasDecl = match("id", "const") || match("id", "let") || match("id", "var")
        if (hasDecl) eat()
        const pat = parsePattern()
        if (match("id", "of") || match("id", "in")) {
          eat()
          const right = parseExpr()
          expectPunc(")")
          const body = parseBlockOrStmt()
          const names: string[] = []
          collectPatNames(pat, names)
          return { type: "ForOf", leftName: names.join(", ") || "item", right, body, start: t.start, end: peek(-1).end, line: t.line }
        }
        pos = savePos
      }
      const init = match("punc", ";") ? undefined : parseStmt() ?? undefined
      if (match("punc", ";")) eat()
      const test = match("punc", ";") ? undefined : parseExpr()
      expectPunc(";")
      const update = match("punc", ")") ? undefined : parseExpr()
      expectPunc(")")
      const body = parseBlockOrStmt()
      return { type: "For", init, test, update, body, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && t.val === "while") {
      eat()
      expectPunc("(")
      const test = parseExpr()
      expectPunc(")")
      const body = parseBlockOrStmt()
      return { type: "While", test, body, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && t.val === "try") {
      eat()
      const block = parseBlockOrStmt()
      let handler: Stmt[] | undefined
      let finalizer: Stmt[] | undefined
      if (match("id", "catch")) {
        eat()
        if (expectPunc("(")) {
          while (!match("punc", ")") && !match("eof")) eat()
          expectPunc(")")
        }
        handler = parseBlockOrStmt()
      }
      if (match("id", "finally")) {
        eat()
        finalizer = parseBlockOrStmt()
      }
      return { type: "Try", block, handler, finalizer, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "punc" && t.val === "{") {
      const body = parseBlockOrStmt()
      return { type: "Block", body, start: t.start, end: peek(-1).end, line: t.line }
    }

    if (t.kind === "id" && (t.val === "break" || t.val === "continue" || t.val === "throw")) {
      eat()
      let expr: Expr | undefined
      if (t.val === "throw" && !match("punc", ";") && !match("eof")) expr = parseExpr()
      semi()
      return expr ? { type: "ExprStmt", expr, start: t.start, end: peek(-1).end, line: t.line } : null
    }

    const expr = parseExpr()
    semi()
    return { type: "ExprStmt", expr, start: t.start, end: expr.end, line: t.line }
  }

  const parseExpr = (): Expr => {
    let e = parseAssign()
    while (match("punc", ",")) {
      eat()
      const right = parseAssign()
      e = { type: "Binary", op: ",", left: e, right, start: e.start, end: right.end, line: e.line }
    }
    return e
  }

  const tryParseArrow = (): Expr | null => {
    const save = pos
    const t = peek()
    let isAsync = false
    if (t.kind === "id" && t.val === "async") {
      isAsync = true
      eat()
    }
    const params: string[] = []
    if (match("id") && peek(1).kind === "punc" && peek(1).val === "=>") {
      params.push(eat().val)
      eat() // =>
      const body = match("punc", "{") ? parseBlockOrStmt() : parseAssign()
      return { type: "Arrow", params, body, isAsync, start: t.start, end: peek(-1).end, line: t.line }
    }
    if (match("punc", "(")) {
      eat()
      let depth = 1
      let scan = pos
      while (scan < toks.length && depth > 0) {
        if (toks[scan].kind === "punc" && toks[scan].val === "(") depth++
        else if (toks[scan].kind === "punc" && toks[scan].val === ")") depth--
        scan++
      }
      // Allow optional TypeScript return type between `)` and `=>`: `(x: string): number => ...`
      if (scan < toks.length && toks[scan].kind === "punc" && toks[scan].val === ":") {
        scan++
        let td = 0
        while (scan < toks.length) {
          const st = toks[scan]
          if (td === 0 && st.kind === "punc" && st.val === "=>") break
          if (td === 0 && st.kind === "punc" && (st.val === ";" || st.val === "{")) break
          if (st.kind === "punc" && (st.val === "(" || st.val === "{" || st.val === "[" || st.val === "<")) td++
          else if (st.kind === "punc" && (st.val === ")" || st.val === "}" || st.val === "]" || st.val === ">") && td > 0) td--
          scan++
        }
      }
      if (scan < toks.length && toks[scan].kind === "punc" && toks[scan].val === "=>") {
        while (!match("punc", ")") && !match("eof")) {
          if (match("punc", "...")) eat()
          collectPatNames(parsePattern(), params)
          expectPunc("?")
          if (expectPunc(":")) skipTypeExpr(false)
          if (match("punc", "=")) {
            eat()
            parseAssign()
          }
          expectPunc(",")
        }
        expectPunc(")")
        if (expectPunc(":")) skipTypeExpr(false)
        eat() // =>
        const body = match("punc", "{") ? parseBlockOrStmt() : parseAssign()
        return { type: "Arrow", params, body, isAsync, start: t.start, end: peek(-1).end, line: t.line }
      }
    }
    pos = save
    return null
  }

  const parseAssign = (): Expr => {
    const arr = tryParseArrow()
    if (arr) return arr
    const left = parseCond()
    if (match("punc") && ASSIGN_OPS.has(peek().val)) {
      const op = eat().val
      const right = parseAssign()
      return { type: "Assign", op, left, right, start: left.start, end: right.end, line: left.line }
    }
    return left
  }

  const parseCond = (): Expr => {
    const test = parseBinary(1)
    if (match("punc", "?")) {
      eat()
      const cons = parseAssign()
      expectPunc(":")
      const alt = parseAssign()
      return { type: "Cond", test, cons, alt, start: test.start, end: alt.end, line: test.line }
    }
    return test
  }

  const parseBinary = (minPrec: number): Expr => {
    let left = parseUnary()
    while (true) {
      const t = peek()
      const prec = (t.kind === "punc" || t.kind === "id") ? BIN_PREC[t.val] : undefined
      if (prec === undefined || prec < minPrec) break
      const op = eat().val
      const right = parseBinary(op === "**" ? prec : prec + 1)
      left = { type: "Binary", op, left, right, start: left.start, end: right.end, line: left.line }
    }
    return left
  }

  const parseUnary = (): Expr => {
    const t = peek()
    if (t.kind === "id" && t.val === "await") {
      eat()
      const arg = parseUnary()
      return { type: "Await", arg, start: t.start, end: arg.end, line: t.line }
    }
    if (t.kind === "id" && (t.val === "typeof" || t.val === "void" || t.val === "delete")) {
      const op = eat().val
      const arg = parseUnary()
      return { type: "Unary", op, arg, start: t.start, end: arg.end, line: t.line }
    }
    if (t.kind === "punc" && (t.val === "!" || t.val === "-" || t.val === "+" || t.val === "~" || t.val === "++" || t.val === "--")) {
      const op = eat().val
      const arg = parseUnary()
      return { type: "Unary", op, arg, start: t.start, end: arg.end, line: t.line }
    }
    if (t.kind === "id" && t.val === "new") {
      eat()
      const callee = parseMember(false)
      const args: Expr[] = []
      if (expectPunc("(")) {
        while (!match("punc", ")") && !match("eof")) {
          if (match("punc", "...")) {
            const sp = eat()
            const a = parseAssign()
            args.push({ type: "Spread", arg: a, start: sp.start, end: a.end, line: sp.line })
          } else {
            args.push(parseAssign())
          }
          expectPunc(",")
        }
        expectPunc(")")
      }
      return parsePostfix({ type: "New", callee, args, start: t.start, end: peek(-1).end, line: t.line })
    }
    return parsePostfix(parsePrimary())
  }

  const parseMember = (allowCall: boolean): Expr => {
    let e = parsePrimary()
    while (true) {
      if (match("punc", ".") || match("punc", "?.")) {
        eat()
        if (match("punc", "(") && allowCall) {
          eat()
          const args = parseArgList()
          e = { type: "Call", callee: e, args, start: e.start, end: peek(-1).end, line: e.line }
          continue
        }
        if (match("punc", "[")) {
          eat()
          const propExpr = parseExpr()
          expectPunc("]")
          e = { type: "Member", obj: e, prop: src.slice(propExpr.start, propExpr.end), computed: true, propExpr, start: e.start, end: peek(-1).end, line: e.line }
          continue
        }
        const prop = eat().val
        e = { type: "Member", obj: e, prop, computed: false, start: e.start, end: peek(-1).end, line: e.line }
      } else if (match("punc", "[")) {
        eat()
        const propExpr = parseExpr()
        expectPunc("]")
        e = { type: "Member", obj: e, prop: src.slice(propExpr.start, propExpr.end), computed: true, propExpr, start: e.start, end: peek(-1).end, line: e.line }
      } else if (allowCall && match("punc", "(")) {
        eat()
        const args = parseArgList()
        e = { type: "Call", callee: e, args, start: e.start, end: peek(-1).end, line: e.line }
      } else if (allowCall && match("tpl")) {
        // Tagged template e.g. String.raw`...`
        const tpl = parsePrimary()
        e = { type: "Call", callee: e, args: [tpl], start: e.start, end: tpl.end, line: e.line }
      } else {
        break
      }
    }
    return e
  }

  const parseArgList = (): Expr[] => {
    const args: Expr[] = []
    while (!match("punc", ")") && !match("eof")) {
      if (match("punc", "...")) {
        const sp = eat()
        const a = parseAssign()
        args.push({ type: "Spread", arg: a, start: sp.start, end: a.end, line: sp.line })
      } else {
        args.push(parseAssign())
      }
      expectPunc(",")
    }
    expectPunc(")")
    return args
  }

  const parsePostfix = (base: Expr): Expr => {
    let e = base
    while (true) {
      if (match("punc", ".") || match("punc", "?.")) {
        eat()
        if (match("punc", "(")) {
          eat()
          const args = parseArgList()
          e = { type: "Call", callee: e, args, start: e.start, end: peek(-1).end, line: e.line }
          continue
        }
        if (match("punc", "[")) {
          eat()
          const propExpr = parseExpr()
          expectPunc("]")
          e = { type: "Member", obj: e, prop: src.slice(propExpr.start, propExpr.end), computed: true, propExpr, start: e.start, end: peek(-1).end, line: e.line }
          continue
        }
        const prop = eat().val
        e = { type: "Member", obj: e, prop, computed: false, start: e.start, end: peek(-1).end, line: e.line }
      } else if (match("punc", "[")) {
        eat()
        const propExpr = parseExpr()
        expectPunc("]")
        e = { type: "Member", obj: e, prop: src.slice(propExpr.start, propExpr.end), computed: true, propExpr, start: e.start, end: peek(-1).end, line: e.line }
      } else if (match("punc", "(")) {
        eat()
        const args = parseArgList()
        e = { type: "Call", callee: e, args, start: e.start, end: peek(-1).end, line: e.line }
      } else if (trySkipTypeArgs()) {
        eat() // (
        const args = parseArgList()
        e = { type: "Call", callee: e, args, start: e.start, end: peek(-1).end, line: e.line }
      } else if (match("tpl")) {
        const tpl = parsePrimary()
        e = { type: "Call", callee: e, args: [tpl], start: e.start, end: tpl.end, line: e.line }
      } else if (match("id", "as") || match("id", "satisfies")) {
        eat()
        skipTypeExpr(false)
      } else if (match("punc", "++") || match("punc", "--")) {
        const op = eat().val
        e = { type: "Unary", op, arg: e, start: e.start, end: peek(-1).end, line: e.line }
      } else {
        break
      }
    }
    return e
  }

  const parsePrimary = (): Expr => {
    const t = peek()
    if (t.kind === "num") {
      eat()
      return { type: "Lit", raw: t.val, kind: "num", start: t.start, end: t.end, line: t.line }
    }
    if (t.kind === "str") {
      eat()
      return { type: "Lit", raw: t.val, kind: "str", start: t.start, end: t.end, line: t.line }
    }
    if (t.kind === "regex") {
      eat()
      return { type: "Lit", raw: t.val, kind: "regex", start: t.start, end: t.end, line: t.line }
    }
    if (t.kind === "tpl") {
      eat()
      const exprs: Expr[] = []
      for (const te of t.tplExprs ?? []) {
        const sub = parseScript(te.src)
        for (const s of sub.stmts) {
          if (s.type === "ExprStmt") exprs.push(s.expr)
        }
      }
      return { type: "Tpl", raw: t.val, exprs, start: t.start, end: t.end, line: t.line }
    }
    if (t.kind === "id") {
      if (t.val === "true" || t.val === "false") {
        eat()
        return { type: "Lit", raw: t.val, kind: "bool", start: t.start, end: t.end, line: t.line }
      }
      if (t.val === "null") {
        eat()
        return { type: "Lit", raw: "null", kind: "null", start: t.start, end: t.end, line: t.line }
      }
      if (t.val === "function" || (t.val === "async" && peek(1).kind === "id" && peek(1).val === "function")) {
        if (t.val === "async") eat()
        eat()
        if (match("id")) eat()
        const params: string[] = []
        if (expectPunc("(")) {
          while (!match("punc", ")") && !match("eof")) {
            if (match("punc", "...")) eat()
            collectPatNames(parsePattern(), params)
            expectPunc(",")
          }
          expectPunc(")")
        }
        const body = parseBlockOrStmt()
        return { type: "Arrow", params, body, start: t.start, end: peek(-1).end, line: t.line }
      }
      eat()
      return { type: "Id", name: t.val, start: t.start, end: t.end, line: t.line }
    }
    if (t.kind === "punc" && t.val === "(") {
      eat()
      const e = parseExpr()
      expectPunc(")")
      return e
    }
    if (t.kind === "punc" && t.val === "[") {
      eat()
      const elems: Expr[] = []
      while (!match("punc", "]") && !match("eof")) {
        if (match("punc", ",")) {
          eat()
          continue
        }
        if (match("punc", "...")) {
          const sp = eat()
          const a = parseAssign()
          elems.push({ type: "Spread", arg: a, start: sp.start, end: a.end, line: sp.line })
        } else {
          elems.push(parseAssign())
        }
        expectPunc(",")
      }
      expectPunc("]")
      return { type: "Arr", elems, start: t.start, end: peek(-1).end, line: t.line }
    }
    if (t.kind === "punc" && t.val === "{") {
      eat()
      const props: { key: string; value: Expr; shorthand?: boolean; spread?: boolean }[] = []
      while (!match("punc", "}") && !match("eof")) {
        if (match("punc", "...")) {
          eat()
          const a = parseAssign()
          props.push({ key: "...", value: a, spread: true })
          expectPunc(",")
          continue
        }
        let key: string
        const kt = peek()
        if (match("punc", "[")) {
          eat()
          const ke = parseExpr()
          expectPunc("]")
          key = src.slice(ke.start, ke.end)
        } else {
          key = eat().val.replace(/^['"]|['"]$/g, "")
        }
        if (match("punc", ":")) {
          eat()
          const value = parseAssign()
          props.push({ key, value })
        } else if (match("punc", "(")) {
          // method shorthand
          eat()
          const params: string[] = []
          while (!match("punc", ")") && !match("eof")) {
            collectPatNames(parsePattern(), params)
            expectPunc(",")
          }
          expectPunc(")")
          const body = parseBlockOrStmt()
          props.push({ key, value: { type: "Arrow", params, body, start: kt.start, end: peek(-1).end, line: kt.line } })
        } else {
          props.push({ key, value: { type: "Id", name: key, start: kt.start, end: kt.end, line: kt.line }, shorthand: true })
        }
        expectPunc(",")
      }
      expectPunc("}")
      return { type: "Obj", props, start: t.start, end: peek(-1).end, line: t.line }
    }
    eat()
    return { type: "Lit", raw: t.val, kind: "null", start: t.start, end: t.end, line: t.line }
  }

  const stmts: Stmt[] = []
  try {
    while (!match("eof")) {
      const before = pos
      const s = parseStmt()
      if (s) stmts.push(s)
      if (pos === before) eat()
    }
  } catch {
    ok = false
  }
  return { stmts, ok }
}

