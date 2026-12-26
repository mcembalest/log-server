// The file viewer and reader: one file (or folder) at a time, a wide modal (components/Modal) at #file/<path>. The
// Library system is this viewer on ~/Ref (#library). Opening anything inside it (a breadcrumb, a folder entry, a
// markdown link, a library item) goes deeper, and ‹ comes back.
// Under ~/Ref it is a reader: ~/Ref itself is the Library, documents show their title and authors, prose is set at a
// readable measure, and the place in each document is kept (lib/reading) and returned to.
// Loaded on demand (App lazy-imports it), so the highlighter and pdf.js never weigh on the chat.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import Markdown, { type Components } from "react-markdown"
import type { PluggableList } from "unified"
import { ChevronRight, Download, Ellipsis, ListTree, Lock, SquarePen } from "lucide-react"
import { DiskFileIcon, diskSpec, FormatTag } from "@/components/FileIcon"
import { FileEntryPeek } from "@/components/nav/FilePeek"
import { ago, PeekTrigger } from "@/components/nav/Peek"
import { JumpTo, Pdf, Where } from "@/components/PdfViewer"
import { ZoomControls, ZoomResetButton, useReaderZoom } from "@/components/ReaderZoom"
import { RefProvenance } from "@/components/RefProvenance"
import { toast } from "sonner"
import { openArtifact } from "@/components/ArtifactCard"
import { download, prepare } from "@/lib/download"
import { cn } from "@/lib/utils"
import { type FileTarget, fileUrl, fileVersion, resolveFrom } from "@/lib/files"
import { type Pos, REF_OPEN, closeRefState, finished, isRefFile, markDone, openRefState, parseRefOpen, places, readable, refreshPlaces, remember, retitleRefState, tracked } from "@/lib/reading"
import Library, { findItem, type Item } from "@/components/Library"
import { Button } from "@/components/ui/button"
import { Modal, type ModalProps } from "@/components/Modal"
import { SystemIcon } from "@/components/systems"
import { useMobile } from "@/lib/mobile"
import { LIBRARY } from "@/lib/modals"
import { getView, setView } from "@/lib/view"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Skeleton } from "@/components/ui/skeleton"
import { Item as RowItem } from "@/components/ui/item"

export type MarkdownSetup = { components: Components; plugins: PluggableList; rehype?: PluggableList; mathRehype?: PluggableList; remarkRehype?: Record<string, unknown>; className: string }

type Kind = "markdown" | "code" | "text" | "json" | "csv" | "tsv" | "image" | "video" | "pdf" | "binary" | "dir"
type Meta = { path: string; name: string; root: string; size: number; mtime: number; kind: Kind; type?: string }
type Entry = { name: string; dir: boolean; size?: number; mtime: number; denied?: boolean }
type Loaded = { meta: Meta; entries?: Entry[]; place?: Pos } | { error: string; status: number; path: string }
type OnPlace = (pos: Pos, label: string) => void


const formatSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`
const formatTime = (ms: number) => {
  const d = new Date(ms)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleString(undefined, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric", hour: "numeric", minute: "2-digit" })
}
const isImage = (name: string) => /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(name)
// Papers and books (not docs or code) are set in the serif.
const prose = (path: string) => /^~\/Ref\/reading\//.test(path)

async function load(path: string): Promise<Loaded> {
  const r = await fetch(`${fileUrl(path)}&meta=1`)
  const body = await r.json().catch(() => ({}))
  if (!r.ok) return { error: body.error ?? "not found", status: r.status, path: body.path ?? path }
  if (body.kind !== "dir") return { meta: body, place: readable(body.path) ? (await refreshPlaces())[body.path]?.pos : undefined }
  const d = await fetch(`/api/dir?path=${encodeURIComponent(body.path)}`).then((r) => r.json())
  return { meta: d, entries: d.entries }
}

const scrollerOf = (el: Element | null) => el?.closest<HTMLElement>("[data-scroll]") ?? undefined

// Code, JSON, CSV and markdown are read whole up to a page; past that, the start and a "Load more".
const PAGE = 512 * 1024
function useText(path: string, size: number, version?: string) {
  const [text, setText] = useState<string>()
  const [loaded, setLoaded] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const more = useCallback(
    async (from: number) => {
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const end = Math.min(from + PAGE, size) - 1
      const init: RequestInit = size > PAGE ? { headers: { range: `bytes=${from}-${end}` }, signal: ac.signal } : { signal: ac.signal }
      try {
        const r = await fetch(fileUrl(path, version), init)
        const buf = await r.arrayBuffer()
        if (ac.signal.aborted) return
        // A page boundary can split a UTF-8 character; the decoder streams across pages.
        const chunk = decoder.current.decode(buf, { stream: end + 1 < size })
        setText((t) => (from ? (t ?? "") : "") + chunk)
        setLoaded(from + buf.byteLength)
      } catch (e) {
        if ((e as Error)?.name !== "AbortError") throw e
      }
    },
    [path, size, version],
  )
  const decoder = useRef(new TextDecoder())
  // A new path starts blank; the same path with a new size (rewritten while open) keeps its text until the new arrives.
  const shown = useRef(path)
  useEffect(() => {
    decoder.current = new TextDecoder()
    if (shown.current !== path) setText(undefined)
    shown.current = path
    more(0)
    return () => abortRef.current?.abort()
  }, [more, path])
  return { text, done: loaded >= size, more: () => more(loaded), loaded }
}

// ~/Ref/reading/x.md → Library › reading › x.md, each folder tappable.
function Crumbs({ meta, go }: { meta: Meta; go: (path: string) => void }) {
  const root = meta.root
  const rootLabel = isLibrary(root) ? "Library" : root
  const inRoot = meta.path.startsWith(root) ? meta.path.slice(root.length).split("/").filter(Boolean) : meta.path.split("/").filter(Boolean)
  const base = meta.path.startsWith(root) ? root : ""
  const crumbs = [{ label: rootLabel, path: root }, ...inRoot.map((seg, i) => ({ label: seg, path: `${base}/${inRoot.slice(0, i + 1).join("/")}` }))]
  return (
    <nav className="flex min-w-0 flex-wrap items-center gap-0.5">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1
        return (
          <span key={c.path} className="flex min-w-0 items-center gap-0.5">
            {i > 0 && <ChevronRight className="size-3 shrink-0 opacity-50" />}
            {last ? (
              <span className="truncate text-foreground">{c.label}</span>
            ) : (
              <button onClick={() => go(c.path)} data-use="Open folder" className="truncate rounded px-0.5 hover:bg-muted hover:text-foreground">
                {c.label}
              </button>
            )}
          </span>
        )
      })}
    </nav>
  )
}

// A folder as a list with semantic file icons, metadata, and warm hover previews.
function FileList({ path, entries, open }: { path: string; entries: Entry[]; open: (path: string) => void }) {
  if (!entries.length) return <div className="p-6 text-sm text-muted-foreground">Empty folder.</div>
  return (
    <ul className="divide-y divide-border/50">
      {entries.map((e) => {
        const fullPath = `${path === "/" ? "" : path}/${e.name}`
        const spec = diskSpec(e.name, { dir: e.dir, denied: e.denied })
        const row = (
          <RowItem asChild className="group/row flex-nowrap gap-3 rounded-none border-0 px-4 py-2 transition-colors duration-100 hover:bg-muted/75 disabled:opacity-50">
            <button
              disabled={e.denied}
              onClick={() => open(fullPath)}
              className="cursor-pointer text-left disabled:cursor-not-allowed"
            >
              <DiskFileIcon name={e.name} dir={e.dir} denied={e.denied} className="size-4.5" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/95">{e.name}</span>
              {spec.tag && !e.dir && <FormatTag label={spec.tag} tone={spec.tone} className="hidden shrink-0 sm:inline-flex" />}
              <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums md:inline">
                {e.mtime ? ago(e.mtime) : ""}
              </span>
              <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {e.denied ? "denied" : e.dir ? "" : formatSize(e.size ?? 0)}
              </span>
              <ChevronRight
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-all duration-100",
                  e.dir ? "opacity-70 group-hover/row:translate-x-0.5 group-hover/row:opacity-100" : "opacity-0 group-hover/row:translate-x-0.5 group-hover/row:opacity-70",
                )}
              />
            </button>
          </RowItem>
        )
        return (
          <li key={e.name}>
            {e.denied ? (
              row
            ) : (
              <PeekTrigger title={e.name} side="bottom" alignOffset={44} peek={() => <FileEntryPeek fullPath={fullPath} entry={e} />} onOpen={() => open(fullPath)}>
                {row}
              </PeekTrigger>
            )}
          </li>
        )
      })}
    </ul>
  )
}

// A folder that is mostly pictures (the annotated pages of a printout): its other files, then the pictures one under
// another, each tappable on its own.
function Gallery({ path, entries, open }: { path: string; entries: Entry[]; open: (path: string) => void }) {
  const rest = entries.filter((e) => !isImage(e.name))
  return (
    <div>
      {rest.length > 0 && <FileList path={path} entries={rest} open={open} />}
      <div className="mx-auto flex max-w-3xl flex-col gap-4 p-3">
        {entries
          .filter((e) => isImage(e.name))
          .map((e) => (
            <button key={e.name} onClick={() => open(`${path}/${e.name}`)} className="flex flex-col gap-1 text-left">
              <img src={fileUrl(`${path}/${e.name}`)} alt={e.name} loading="lazy" className="w-full rounded-lg bg-muted" />
              <span className="text-xs text-muted-foreground">{e.name}</span>
            </button>
          ))}
      </div>
    </div>
  )
}

// highlight.js, fetched the first time code is shown. Its "common" set covers what lives under ~/Code.
let hljsPromise: Promise<typeof import("highlight.js/lib/common").default> | undefined
const LANG: Record<string, string> = {
  mjs: "javascript", cjs: "javascript", js: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript",
  py: "python", rb: "ruby", rs: "rust", sh: "bash", zsh: "bash", bash: "bash", fish: "bash", yml: "yaml", yaml: "yaml", md: "markdown",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", plist: "xml", toml: "ini", conf: "ini", cfg: "ini", h: "c", hpp: "cpp", cc: "cpp",
  m: "objectivec", kt: "kotlin", jsonl: "json", lua: "lua", go: "go", c: "c", cpp: "cpp", java: "java", swift: "swift", css: "css",
  scss: "scss", sql: "sql", diff: "diff", patch: "diff", json: "json", r: "r", graphql: "graphql", ini: "ini",
}

export function Code({ text, name, line }: { text: string; name: string; line?: number }) {
  const [html, setHtml] = useState<string>()
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n").length, [text])
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setHtml(undefined)
    const ext = name.split(".").pop()?.toLowerCase() ?? ""
    const lang = LANG[ext] ?? (/^makefile$/i.test(name) ? "makefile" : undefined)
    if (!lang || text.length > 300_000) return
    let live = true
    ;(hljsPromise ??= import("highlight.js/lib/common").then((m) => m.default)).then((hljs) => {
      if (live && hljs.getLanguage(lang)) setHtml(hljs.highlight(text, { language: lang, ignoreIllegals: true }).value)
    })
    return () => {
      live = false
    }
  }, [text, name])
  useLayoutEffect(() => {
    if (line) box.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView({ block: "center" })
  }, [line, html])
  return (
    <div ref={box} className="relative flex min-w-fit font-mono text-xs leading-[1.6]">
      <div aria-hidden className="sticky left-0 shrink-0 border-r bg-background py-3 pr-3 pl-4 text-right text-muted-foreground/60 select-none tabular-nums">
        {Array.from({ length: lines }, (_, i) => (
          <div key={i} data-line={i + 1} className={cn(line === i + 1 && "font-semibold text-foreground")}>
            {i + 1}
          </div>
        ))}
      </div>
      {line && <div className="pointer-events-none absolute inset-x-0 bg-yellow-300/25" style={{ top: `calc(0.75rem + ${(line - 1) * 1.6}em)`, height: "1.6em" }} />}
      {html !== undefined ? (
        <pre className="hljs py-3 pr-6 pl-3" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="py-3 pr-6 pl-3">{text}</pre>
      )}
    </div>
  )
}

function parseDelimited(text: string, sep: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  const endRow = () => {
    row.push(cell)
    rows.push(row)
    row = []
    cell = ""
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"' && cell === "") quoted = true
    else if (c === sep) {
      row.push(cell)
      cell = ""
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++
      endRow()
    } else cell += c
  }
  if (cell || row.length) endRow()
  return rows
}

function Table({ text, sep }: { text: string; sep: string }) {
  const rows = useMemo(() => parseDelimited(text, sep), [text, sep])
  const [shown, setShown] = useState(500)
  if (!rows.length) return <Empty>Empty file.</Empty>
  const [head, ...body] = rows
  return (
    <div className="p-3">
      <table className="border-collapse text-note [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_td]:align-top [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1">
        <thead className="sticky top-0 bg-muted">
          <tr>
            {head.map((h, i) => (
              <th key={i} className="text-left font-semibold whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, shown).map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > shown && (
        <button onClick={() => setShown((n) => n + 2000)} className="mt-3 text-sm text-brand-text">
          Show more rows ({body.length - shown} left)
        </button>
      )}
    </div>
  )
}

// Plain text of any size (a 43 MB llms-full.txt included): read 256 KB at a time by range, cut at line ends, with
// at most three pieces on the page; more come in as you near either end, and the far ones go. The place is a byte.
const CHUNK = 256 * 1024
const SLACK = 16 * 1024
async function readChunk(path: string, size: number, i: number, version?: string, signal?: AbortSignal) {
  const from = i * CHUNK
  const r = await fetch(fileUrl(path, version), { headers: { range: `bytes=${from}-${Math.min(size, from + CHUNK + SLACK) - 1}` }, signal })
  const buf = new Uint8Array(await r.arrayBuffer())
  // The first line end at or after `at` (a newline is never inside a UTF-8 character), or failing that a character start.
  const cut = (at: number) => {
    if (at >= buf.length) return buf.length
    const nl = buf.indexOf(10, at)
    if (nl >= 0 && nl < at + SLACK) return nl + 1
    let j = at
    while (j < buf.length && (buf[j] & 0xc0) === 0x80) j++
    return j
  }
  return new TextDecoder().decode(buf.subarray(i ? cut(0) : 0, from + CHUNK >= size ? buf.length : cut(CHUNK)))
}

function LongText({ meta, place, onPlace }: { meta: Meta; place?: Pos; onPlace: OnPlace }) {
  const { path, size } = meta
  const version = fileVersion(meta)
  const n = Math.max(1, Math.ceil(size / CHUNK))
  const blocks = useRef<HTMLDivElement>(null)
  const [win, setWin] = useState<{ first: number; texts: string[] }>()
  const now = useRef(win)
  now.current = win
  const busy = useRef(false)
  const abortRef = useRef<AbortController | null>(null)
  const after = useRef<{ to?: { i: number; f: number }; by?: number; byFirst?: boolean }>({})
  const [pct, setPct] = useState(0)
  const open = useCallback(
    async (byte: number) => {
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const i = Math.min(n - 1, Math.floor(byte / CHUNK))
      busy.current = true
      try {
        const text = await readChunk(path, size, i, version, ac.signal)
        if (ac.signal.aborted) return
        // A share of this chunk's own length, as check() measures it (the last chunk, or a short file, is under CHUNK).
        after.current = { to: { i, f: (byte - i * CHUNK) / Math.min(CHUNK, size - i * CHUNK) } }
        setWin({ first: i, texts: [text] })
      } catch (e) {
        if ((e as Error)?.name !== "AbortError") throw e
      } finally {
        if (abortRef.current === ac) busy.current = false
      }
    },
    [path, size, version, n],
  )
  useEffect(() => {
    open(place?.byte ?? 0)
    return () => abortRef.current?.abort()
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const grow = async (dir: 1 | -1) => {
    const w = now.current
    if (!w || busy.current) return
    const i = dir > 0 ? w.first + w.texts.length : w.first - 1
    if (i < 0 || i >= n) return
    const ac = new AbortController()
    abortRef.current = ac
    busy.current = true
    let text: string
    try {
      text = await readChunk(path, size, i, version, ac.signal)
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") throw e
      return
    } finally {
      if (abortRef.current === ac) busy.current = false
    }
    if (ac.signal.aborted || now.current !== w) return
    if (dir > 0) {
      const drop = w.texts.length >= 3
      after.current = { by: drop ? -(blocks.current?.children[0] as HTMLElement).offsetHeight : 0 }
      setWin({ first: w.first + (drop ? 1 : 0), texts: [...w.texts.slice(drop ? 1 : 0), text] })
    } else {
      after.current = { byFirst: true }
      setWin({ first: i, texts: [text, ...w.texts.slice(0, 2)] })
    }
  }
  const check = () => {
    const sc = scrollerOf(blocks.current)
    const w = now.current
    if (!sc || !w || !blocks.current) return
    const { scrollTop, clientHeight, scrollHeight } = sc
    if (scrollTop + clientHeight > scrollHeight - 2 * clientHeight) grow(1)
    else if (scrollTop < 2 * clientHeight) grow(-1)
    const kids = [...blocks.current.children] as HTMLElement[]
    const k = Math.max(0, kids.findIndex((el) => el.offsetTop + el.offsetHeight > scrollTop))
    const el = kids[k]
    if (!el) return
    const f = Math.max(0, Math.min(1, (scrollTop - el.offsetTop) / el.offsetHeight))
    const byte = Math.round((w.first + k) * CHUNK + f * Math.min(CHUNK, size - (w.first + k) * CHUNK))
    const p = Math.round((byte / size) * 100)
    setPct(p)
    onPlace({ byte }, `${p}%`)
  }
  const checkRef = useRef(check)
  checkRef.current = check
  useLayoutEffect(() => {
    const sc = scrollerOf(blocks.current)
    if (!win || !sc || !blocks.current) return
    const { to, by, byFirst } = after.current
    after.current = {}
    const kids = blocks.current.children
    if (to) {
      const el = kids[to.i - win.first] as HTMLElement
      sc.scrollTop = el.offsetTop + to.f * el.offsetHeight
    } else if (byFirst) sc.scrollTop += (kids[0] as HTMLElement).offsetHeight
    else if (by) sc.scrollTop += by
    requestAnimationFrame(() => checkRef.current())
  }, [win])
  useEffect(() => {
    const sc = scrollerOf(blocks.current)
    if (!sc) return
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => checkRef.current())
    }
    sc.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      sc.removeEventListener("scroll", onScroll)
      cancelAnimationFrame(frame)
    }
  }, [win !== undefined]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!size) return <Empty>Empty file.</Empty>
  const serif = prose(path)
  return (
    <>
      <div ref={blocks} className={cn(!win && "hidden")}>
        {win?.texts.map((t, k) => (
          <div
            key={win.first + k}
            className={cn(
              "break-words whitespace-pre-wrap",
              serif ? "mx-auto max-w-prose px-5 font-serif text-base leading-7" : "px-5 font-mono text-xs leading-[1.6]",
              k === 0 && "pt-4",
            )}
          >
            {t}
          </div>
        ))}
      </div>
      {!win && <Loading />}
      {n > 1 && (
        <Where label={`${pct}%`}>
          {(close) => (
            <JumpTo
              label="Go to %"
              max={100}
              value={pct}
              go={(p) => {
                open((p / 100) * (size - 1))
                close()
              }}
            />
          )}
        </Where>
      )}
    </>
  )
}

// An HTML page, shown safely: in a sandboxed frame (no scripts, no access to this page), its own scripts removed,
// its pictures fetched from beside it, and a reader's measure and type unless the page styles itself.
function Html({ text, path }: { text: string; path: string }) {
  const doc = useMemo(() => {
    const d = new DOMParser().parseFromString(text, "text/html")
    d.querySelectorAll("script, iframe, object, embed, base").forEach((e) => e.remove())
    d.querySelectorAll<HTMLImageElement>("img[src]").forEach((img) => {
      const src = img.getAttribute("src")!
      if (!/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) img.setAttribute("src", fileUrl(resolveFrom(path, decodeURI(src))))
      img.removeAttribute("srcset")
    })
    d.querySelectorAll("a[href]").forEach((a) => a.setAttribute("target", "_blank"))
    const dark = document.documentElement.classList.contains("dark")
    const styled = d.querySelector("style, link[rel=stylesheet]")
    const head = d.head
    head.insertAdjacentHTML(
      "afterbegin",
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src http: https: data:; style-src 'unsafe-inline' http: https:; font-src http: https: data:">` +
        `<style>:root{color-scheme:${dark ? "dark" : "light"}}${
          styled ? "" : `body{max-width:65ch;margin:0 auto;padding:1.25rem 1.25rem 3rem;font:17px/1.65 ui-serif,Georgia,serif;color:${getComputedStyle(document.body).color};background:transparent}img{max-width:100%;height:auto}a{color:#0a84ff}h1,h2,h3{line-height:1.25}pre{white-space:pre-wrap}`
        }</style>`,
    )
    return "<!doctype html>" + d.documentElement.outerHTML
  }, [text, path])
  return <iframe title="page" sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} className="block h-full w-full border-0" />
}

const Loading = () => <Skeleton className="m-4 h-24 rounded-lg bg-black/5 dark:bg-white/5" />
const Empty = ({ children }: { children: React.ReactNode }) => <div className="p-6 text-sm text-muted-foreground">{children}</div>

function TextBody({ meta, line, md, go, place, onPlace }: { meta: Meta; line?: number; md: MarkdownSetup; go: (path: string) => void; place?: Pos; onPlace: OnPlace }) {
  const { text, done, more, loaded } = useText(meta.path, meta.size, fileVersion(meta))
  const { ref: setBox, targetRef: box, zoom, zoomIn, zoomOut, resetZoom } = useReaderZoom({ min: 0.8, max: 2.5, doubleTapTo: 1.5 })
  const markdown = useMemo<Components>(
    () => ({
      ...md.components,
      a: ({ node, href, ...props }) => {
        const local = href && !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(href)
        if (!local) return md.components.a ? (md.components.a as (p: object) => React.ReactNode)({ node, href, ...props }) : <a href={href} {...props} />
        const target = resolveFrom(meta.path, decodeURI(href.split("#")[0]))
        return (
          <a
            href={fileUrl(target)}
            data-use="Open linked file"
            {...props}
            onClick={(e) => {
              e.preventDefault()
              go(target)
            }}
          />
        )
      },
      img: ({ node, src, ...props }) => {
        void node // not passed on to the <img>
        const url = typeof src === "string" && !/^([a-z][a-z0-9+.-]*:|\/\/|\/media\/|\/api\/)/i.test(src) ? fileUrl(resolveFrom(meta.path, decodeURI(src))) : src
        return <img {...props} src={url} className="max-w-full rounded-lg" />
      },
    }),
    [md.components, meta.path, go],
  )
  // Markdown keeps its place as a fraction of its length.
  const isMd = meta.kind === "markdown"
  useLayoutEffect(() => {
    const sc = scrollerOf(box.current)
    if (!isMd || text === undefined || !sc) return
    const want = place?.f && !line ? place.f : 0
    const apply = (f: number) => (sc.scrollTop = f * (sc.scrollHeight - sc.clientHeight))
    if (want) apply(want)
    // Images and late layout move the height after this first restore: re-apply for the first second,
    // until the reader scrolls themselves (wheel, touch or key; our own scrollTop writes don't count).
    let settling = !!want
    const stop = () => {
      settling = false
      ro?.disconnect()
      window.clearTimeout(timer)
    }
    const ro = want && box.current && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => settling && apply(want)) : undefined
    if (box.current) ro?.observe(box.current)
    const timer = window.setTimeout(stop, 1000)
    const onScroll = () => {
      const f = sc.scrollTop / Math.max(1, sc.scrollHeight - sc.clientHeight)
      onPlace({ f: Math.round(f * 1000) / 1000 }, `${Math.round(f * 100)}%`)
    }
    sc.addEventListener("scroll", onScroll, { passive: true })
    for (const e of ["wheel", "touchstart", "keydown", "pointerdown"]) sc.addEventListener(e, stop, { passive: true, once: true })
    return () => {
      stop()
      sc.removeEventListener("scroll", onScroll)
      for (const e of ["wheel", "touchstart", "keydown", "pointerdown"]) sc.removeEventListener(e, stop)
    }
  }, [isMd, text === undefined]) // eslint-disable-line react-hooks/exhaustive-deps
  if (text === undefined) return <Loading />
  if (!text.length) return <Empty>Empty file.</Empty>
  const tail = !done && (
    <div className="flex items-center gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
      Showing {formatSize(loaded)} of {formatSize(meta.size)}
      <button onClick={more} className="text-brand-text">
        Load more
      </button>
    </div>
  )
  let body: React.ReactNode
  if (isMd)
    body = (
      <div
        data-doc
        className={cn(
          "mx-auto px-5 py-5 text-chat leading-relaxed",
          md.className,
          readable(meta.path) ? "max-w-prose" : "max-w-3xl",
          prose(meta.path) && "font-serif text-base leading-7",
          "[&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:font-semibold [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_hr]:my-4",
        )}
      >
        <Markdown components={markdown} remarkPlugins={md.plugins} rehypePlugins={md.rehype} remarkRehypeOptions={md.remarkRehype}>
          {text.replace(/^---\n[\s\S]*?\n---\n/, "")}
        </Markdown>
      </div>
    )
  else if ((meta.kind === "csv" || meta.kind === "tsv") && done) body = <Table text={text} sep={meta.kind === "csv" ? "," : "\t"} />
  else if (meta.kind === "json" && done) {
    let pretty = text
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2)
    } catch {
      // not valid JSON: shown as it is
    }
    body = <Code text={pretty} name="x.json" line={line} />
  } else if (/\.html?$/i.test(meta.name) && readable(meta.path) && done) return <Html text={text} path={meta.path} />
  else body = <Code text={text} name={meta.name} line={line} />
  const zoomed = Math.abs(zoom - 1) > 0.02
  return (
    <div ref={setBox} data-zoom={zoom} style={zoomed ? { zoom } : undefined}>
      {body}
      {tail}
      {readable(meta.path) && (
        <div className="pointer-events-none sticky bottom-3 left-0 z-10 flex items-center justify-center gap-1.5" style={zoomed ? { zoom: 1 / zoom } : undefined}>
          <Where label={`${Math.round(zoom * 100)}%`} inline>
            {() => <ZoomControls zoom={zoom} onOut={zoomOut} onIn={zoomIn} onReset={resetZoom} />}
          </Where>
          {zoomed && <ZoomResetButton onReset={resetZoom} />}
        </div>
      )}
    </div>
  )
}

function ImageViewer({ path, name, version }: { path: string; name: string; version: string }) {
  const { ref: setBox, zoom, zoomIn, zoomOut, resetZoom } = useReaderZoom({ min: 1, max: 5, doubleTapTo: 2.5 })
  const zoomed = zoom > 1.02
  return (
    <>
      <div ref={setBox} data-zoom={zoom} className={cn("grid min-h-full min-w-fit p-4", zoomed ? "place-items-start" : "place-items-center")}>
        <img
          src={fileUrl(path, version)}
          alt={name}
          className="rounded-lg"
          style={zoomed ? { width: `${Math.round(zoom * 100)}vw`, maxWidth: "none" } : { maxHeight: "100%", maxWidth: "100%" }}
        />
      </div>
      <div className="pointer-events-none sticky bottom-3 left-0 z-10 flex items-center justify-center gap-1.5">
        <Where label={`${Math.round(zoom * 100)}%`} inline>
          {() => <ZoomControls zoom={zoom} onOut={zoomOut} onIn={zoomIn} onReset={resetZoom} />}
        </Where>
        {zoomed && <ZoomResetButton onReset={resetZoom} />}
      </div>
    </>
  )
}

function VideoPlayer({ path, version }: { path: string; version: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const v = ref.current
    return () => {
      if (!v) return
      v.pause()
      v.removeAttribute("src")
      v.load()
    }
  }, [path, version])
  return (
    <div className="flex min-h-full items-center justify-center bg-black/90 p-3">
      <video ref={ref} src={fileUrl(path, version)} controls playsInline preload="metadata" className="max-h-[82vh] max-w-full rounded-md bg-black" />
    </div>
  )
}

function Body({ loaded, line, md, go, raw, onPlace }: { loaded: Loaded; line?: number; md: MarkdownSetup; go: (path: string) => void; raw?: boolean; onPlace: OnPlace }) {
  if ("error" in loaded)
    return (
      <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted-foreground">
        <Lock className="size-6 opacity-60" />
        <div className="font-medium text-foreground">{loaded.status === 404 ? "Not found" : "Not viewable"}</div>
        <div className="font-mono text-xs break-all">{loaded.path}</div>
      </div>
    )
  const { meta, entries = [], place } = loaded
  switch (meta.kind) {
    case "dir":
      if (isLibrary(meta.path) && !raw) return <Library open={go} all={() => go(`${meta.path}/`)} />
      if (entries.filter((e) => isImage(e.name)).length >= Math.max(2, entries.length / 2)) return <Gallery path={meta.path} entries={entries} open={go} />
      return <FileList path={meta.path} entries={entries} open={go} />
    case "image":
      return <ImageViewer key={meta.path} path={meta.path} name={meta.name} version={fileVersion(meta)} />
    case "video":
      return <VideoPlayer key={meta.path} path={meta.path} version={fileVersion(meta)} />
    case "pdf":
      return <Pdf key={meta.path} path={meta.path} size={meta.size} mtime={meta.mtime} place={place} onPlace={onPlace} />
    case "binary":
      return (
        <Empty>
          <div className="flex flex-col items-center gap-3">
            <div>Not viewable here: {meta.type ?? "binary"}, {formatSize(meta.size)}.</div>
            <Button variant="outline" size="sm" onClick={() => download(meta.path)} data-download>
              <Download className="mr-1.5 size-3.5" />
              Download
            </Button>
          </div>
        </Empty>
      )
    case "text":
      if (!line) return <LongText key={meta.path} meta={meta} place={place} onPlace={onPlace} />
  }
  return <TextBody key={meta.path} meta={meta} line={line} md={md} go={go} place={place} onPlace={onPlace} />
}

const isLibrary = (path: string) => path === LIBRARY || path === "~/Ref" || path === "~/Reference"

// A markdown document's headings, gathered when asked for.
function Contents({ scroller }: { scroller: React.RefObject<HTMLDivElement | null> }) {
  const mobile = useMobile()
  const [heads, setHeads] = useState<HTMLElement[]>([])
  return (
    <Popover onOpenChange={(o) => o && setHeads([...(scroller.current?.querySelectorAll<HTMLElement>("[data-doc] :is(h1, h2, h3)") ?? [])])}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" title="Contents" aria-label="Contents" className={cn("rounded-full text-muted-foreground", mobile && "size-10")}>
          <ListTree />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[60vh] w-72 overflow-y-auto p-1">
        {heads.length ? (
          heads.map((h, i) => (
            <Button
              key={i}
              variant="ghost"
              size="sm"
              onClick={() => h.scrollIntoView({ block: "start" })}
              className={cn("h-auto w-full justify-start py-1.5 text-left font-normal whitespace-normal", h.tagName === "H2" && "pl-5", h.tagName === "H3" && "pl-8 text-muted-foreground")}
            >
              {h.textContent}
            </Button>
          ))
        ) : (
          <div className="p-2 text-xs text-muted-foreground">No headings.</div>
        )}
      </PopoverContent>
    </Popover>
  )
}

// The same path opens the same artifact, on top of the file; a file log can't write opens read-only, a binary is
// refused (the toast says).
async function asArtifact(path: string) {
  const r = await fetch("/api/artifacts", { method: "POST", body: JSON.stringify({ path }), headers: { "content-type": "application/json" } }).catch(() => undefined)
  if (!r?.ok) return void toast.error("Can't open as artifact", { description: r ? await r.text() : "Can't reach log." })
  const a: { id: number; readOnly?: boolean } = await r.json()
  openArtifact(a.id)
  if (a.readOnly) toast("Opened read-only", { description: "log can't write this file." })
}

// Download: the share sheet on phones, a download elsewhere; never navigates log away (lib/download).
function DownloadButton({ path, className }: { path: string; className: string }) {
  return (
    <Button variant="ghost" size="icon" title="Download" aria-label="Download" data-download className={className} onClick={() => download(path)}>
      <Download />
    </Button>
  )
}

// Frame: what to draw the viewer in, the Modal by default; the nav shell's #doc puts it beside a thread (components/nav/Doc).
export default function FileViewer({
  target,
  md,
  onClose,
  jump,
  Frame = Modal,
  asArtifact: offerArtifact = true,
  threads = true,
}: {
  target: FileTarget
  md: MarkdownSetup
  onClose: () => void
  jump?: (id: number) => void
  Frame?: React.ComponentType<ModalProps>
  asArtifact?: boolean // false: no "Open as artifact"
  threads?: boolean // false: already beside a thread (nav/Doc), so no Threads button
}) {
  const mobile = useMobile()
  // `at`: a place to open at instead of the saved one (switching Original | Annotated keeps the page).
  const [stack, setStack] = useState<(FileTarget & { at?: Pos })[]>([target])
  const [loaded, setLoaded] = useState<Loaded>()
  const [item, setItem] = useState<Item>()
  const [done, setDone] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const current = stack.at(-1)!
  // "~/Ref/" (with the slash) is the Library's folder as plain files.
  const raw = current.path.endsWith("/") && current.path.length > 1
  const path = raw ? current.path.slice(0, -1) : current.path

  // A new link tapped in the chat while the viewer is open starts over from it.
  // Keyed on what the target says, not on its identity: a parent re-render hands a new equal object and must not reload or scroll.
  const { path: wantPath, line: wantLine } = target
  useEffect(() => setStack((s) => (s.length === 1 && s[0].path === wantPath && s[0].line === wantLine && !s[0].at ? s : [{ path: wantPath, line: wantLine }])), [wantPath, wantLine])
  useEffect(() => {
    let live = true
    setLoaded(undefined)
    // Same item (its other tab, its text): keep it, so the title and tabs don't flicker.
    setItem((i) => (i && (i.path === path || i.others.includes(path)) ? i : undefined))
    load(path).then(
      (l) => {
        if (!live) return
        setLoaded(l)
        if ("meta" in l && readable(l.meta.path) && l.meta.kind !== "dir") {
          // Library's last-read file ("ref.open"): recorded here for every file under ~/Ref (list, deep link, artifact
          // link, search). Explicit close marks open: false (keeping it in Library's Resume row without auto-reopening).
          const p = l.meta.path
          if (isRefFile(p)) setView(REF_OPEN, openRefState(parseRefOpen(getView(REF_OPEN, null)), p, l.meta.name))
          findItem(p).then((i) => {
            if (!live) return
            setItem(i)
            if (i && isRefFile(p)) {
              const titled = retitleRefState(parseRefOpen(getView(REF_OPEN, null)), p, i.title)
              if (titled) setView(REF_OPEN, titled)
            }
          })
        }
      },
      () => live && setLoaded({ error: "not found", status: 404, path }),
    )
    scroller.current?.scrollTo(0, 0)
    return () => {
      live = false
    }
  }, [current, path])

  const meta = loaded && "meta" in loaded ? loaded.meta : undefined
  // The place in what's being read, saved a moment after scrolling stops, and when it's left.
  const pending = useRef<() => void>(undefined)
  const flush = () => {
    pending.current?.()
    pending.current = undefined
  }
  const timer = useRef(0)
  const here = useRef<{ path: string; pos: Pos }>(undefined)
  const onPlace = useCallback<OnPlace>(
    (pos, label) => {
      if (!meta || !readable(meta.path)) return
      const p = meta.path
      here.current = { path: p, pos }
      pending.current = () => remember(p, pos, label)
      clearTimeout(timer.current)
      timer.current = window.setTimeout(flush, 1000)
    },
    [meta],
  )
  useEffect(() => flush, [meta])

  const go = useCallback((path: string) => setStack((s) => [...s, { path }]), [])
  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), [])

  const isLibraryRoot = meta?.kind === "dir" && isLibrary(meta.path)
  const library = isLibraryRoot && !raw
  const reading = !!meta && readable(meta.path) && meta.kind !== "dir"
  const shownPath = meta?.path ?? path
  // The item's own file, or its annotated scan: both are the item (title, byline, tabs).
  const itself = !!item && (item.path === shownPath || item.annotated === shownPath)
  const name = isLibraryRoot ? "Library" : (itself ? item?.title : undefined) ?? meta?.name ?? path.split("/").pop() ?? path
  const byline = itself ? [item?.authors, item?.year].filter(Boolean).join(" · ") : ""
  const others = item?.others.filter((o) => o !== item.annotated) ?? []
  // A tab swaps the file in place: ‹ still goes back to where the item was opened from.
  // and lands on the same page (and offset) in the other file.
  const swap = (p: string) => {
    const h = here.current
    const at = h && h.path === shownPath ? h.pos : (current.at ?? (meta && loaded && "place" in loaded ? loaded.place : undefined))
    setStack((s) => [...s.slice(0, -1), { path: p, at }])
  }
  const icon = cn("rounded-full text-muted-foreground", mobile && "size-10")

  const actions = (
    <>
      {threads && reading && /^~\/Ref\//.test(shownPath) && <RefProvenance key={shownPath} path={shownPath} className={icon} jump={jump} />}
      {reading && meta.kind === "pdf" && (
        <DownloadButton path={shownPath} className={icon} />
      )}
      {meta?.kind === "markdown" && <Contents scroller={scroller} />}
      {reading && (
        <DropdownMenu onOpenChange={(o) => o && (prepare(shownPath), places().then((p) => setDone(finished(p[shownPath]))))}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" title="More" aria-label="More" className={icon}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              {meta.name} · {formatSize(meta.size)} · {formatTime(meta.mtime)}
            </DropdownMenuLabel>
            {others.length > 0 && <DropdownMenuSeparator />}
            {others.map((o) => (
              <DropdownMenuItem key={o} onSelect={() => go(o)}>
                {o.split("/").pop()}
              </DropdownMenuItem>
            ))}
            {tracked(shownPath) && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => markDone(shownPath, !done)}>{done ? "Mark not finished" : "Mark finished"}</DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            {meta.kind !== "pdf" && (
              <DropdownMenuItem onSelect={() => download(shownPath)} data-download>
                Download
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => navigator.clipboard.writeText(shownPath)}>Copy path</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {/* A text file opens as an artifact: its own thread to edit it, each version written back (artifacts.ts). */}
      {offerArtifact && meta && (["markdown", "code", "text", "json", "csv", "tsv"].includes(meta.kind) || /\.svg$/i.test(meta.path)) && (
        <Button variant="ghost" size="icon" onClick={() => asArtifact(meta.path)} title="Open as artifact" aria-label="Open as artifact" data-open-artifact className={icon}>
          <SquarePen />
        </Button>
      )}
    </>
  )
  const under = (
    <>
      {itself && item.annotated && (
        <Tabs value={shownPath} onValueChange={swap} className="px-1">
          <TabsList>
            <TabsTrigger value={item.path}>Original</TabsTrigger>
            <TabsTrigger value={item.annotated}>Annotated</TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      {meta && !reading && !library && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
          <Crumbs meta={meta} go={go} />
          {meta.kind !== "dir" && <span className="tabular-nums">{formatSize(meta.size)}</span>}
          <span className="tabular-nums">{formatTime(meta.mtime)}</span>
        </div>
      )}
    </>
  )
  const closeViewer = useCallback(() => {
    if (reading && isRefFile(shownPath)) {
      const next = closeRefState(parseRefOpen(getView(REF_OPEN, null)), shownPath)
      if (next) setView(REF_OPEN, next)
    }
    onClose()
  }, [onClose, reading, shownPath])
  return (
    <Frame
      wide
      title={<span className={cn(reading && "font-serif")}>{name}</span>}
      icon={library ? <SystemIcon name="Library" /> : undefined}
      sub={byline || undefined}
      back={stack.length > 1 ? back : undefined}
      actions={actions}
      lesson={readable(shownPath) || library ? "library" : undefined}
      under={under}
      onClose={closeViewer}
      data-modal={library || (path === LIBRARY && !raw) ? "library" : "file"}
    >
      <div ref={scroller} data-scroll data-reading style={{ touchAction: "pan-x pan-y" }} className="relative min-h-0 min-w-0 w-full flex-1 overflow-auto overscroll-contain">
        {loaded ? <Body loaded={current.at && "meta" in loaded ? { ...loaded, place: current.at } : loaded} line={current.line} md={md} go={go} raw={raw} onPlace={onPlace} /> : <Loading />}
      </div>
    </Frame>
  )
}
