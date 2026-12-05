// The file viewer and reader: one file (or folder) at a time, a wide modal (components/Modal) at #file/<path>. The
// Library system is this viewer on ~/Ref (#library). Opening anything inside it (a breadcrumb, a folder entry, a
// markdown link, a library item) goes deeper, and ‹ comes back.
// Under ~/Ref it is a reader: ~/Ref itself is the Library, documents show their title and authors, prose is set at a
// readable measure, and the place in each document is kept (lib/reading) and returned to.
// Loaded on demand (App lazy-imports it), so the highlighter and pdf.js never weigh on the chat.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import Markdown, { type Components } from "react-markdown"
import type { PluggableList } from "unified"
import { ChevronRight, Download, Ellipsis, File, FileText, Folder, Image as ImageIcon, ListTree, Lock, MessagesSquare, SquarePen } from "lucide-react"
import { toast } from "sonner"
import { openArtifact, rootOf, useArtifacts } from "@/components/ArtifactCard"
import { type Mention, mentionsOf } from "@/lib/mentions"
import { download, prepare } from "@/lib/download"
import { cn } from "@/lib/utils"
import { type FileTarget, fileUrl, resolveFrom } from "@/lib/files"
import { type Pos, finished, markDone, places, readable, remember, tracked } from "@/lib/reading"
import Library, { findItem, type Item } from "@/components/Library"
import { Button } from "@/components/ui/button"
import { Modal, type ModalProps } from "@/components/Modal"
import { SystemIcon } from "@/components/systems"
import { useMobile } from "@/lib/mobile"
import { LIBRARY, replaceTop } from "@/lib/modals"
import { setView } from "@/lib/view"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Item as RowItem } from "@/components/ui/item"

export type MarkdownSetup = { components: Components; plugins: PluggableList; rehype?: PluggableList; remarkRehype?: Record<string, unknown>; className: string }

type Kind = "markdown" | "code" | "text" | "json" | "csv" | "tsv" | "image" | "pdf" | "binary" | "dir"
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
  if (body.kind !== "dir") return { meta: body, place: readable(body.path) ? (await places())[body.path]?.pos : undefined }
  const d = await fetch(`/api/dir?path=${encodeURIComponent(body.path)}`).then((r) => r.json())
  return { meta: d, entries: d.entries }
}

const scrollerOf = (el: Element | null) => el?.closest<HTMLElement>("[data-scroll]") ?? undefined

// Code, JSON, CSV and markdown are read whole up to a page; past that, the start and a "Load more".
const PAGE = 512 * 1024
function useText(path: string, size: number) {
  const [text, setText] = useState<string>()
  const [loaded, setLoaded] = useState(0)
  const more = useCallback(
    async (from: number) => {
      const end = Math.min(from + PAGE, size) - 1
      const r = await fetch(fileUrl(path), size > PAGE ? { headers: { range: `bytes=${from}-${end}` } } : undefined)
      const buf = await r.arrayBuffer()
      // A page boundary can split a UTF-8 character; the decoder streams across pages.
      const chunk = decoder.current.decode(buf, { stream: end + 1 < size })
      setText((t) => (from ? (t ?? "") : "") + chunk)
      setLoaded(from + buf.byteLength)
    },
    [path, size],
  )
  const decoder = useRef(new TextDecoder())
  // A new path starts blank; the same path with a new size (rewritten while open) keeps its text until the new arrives.
  const shown = useRef(path)
  useEffect(() => {
    decoder.current = new TextDecoder()
    if (shown.current !== path) setText(undefined)
    shown.current = path
    more(0)
  }, [more, path])
  return { text, done: loaded >= size, more: () => more(loaded), loaded }
}

// ~/Ref/reading/x.md → ~/Ref › reading › x.md, each folder tappable.
function Crumbs({ meta, go }: { meta: Meta; go: (path: string) => void }) {
  const root = meta.root
  const inRoot = meta.path.startsWith(root) ? meta.path.slice(root.length).split("/").filter(Boolean) : meta.path.split("/").filter(Boolean)
  const base = meta.path.startsWith(root) ? root : ""
  const crumbs = [{ label: root, path: root }, ...inRoot.map((seg, i) => ({ label: seg, path: `${base}/${inRoot.slice(0, i + 1).join("/")}` }))]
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

// A folder as a list.
function FileList({ path, entries, open }: { path: string; entries: Entry[]; open: (path: string) => void }) {
  if (!entries.length) return <div className="p-6 text-sm text-muted-foreground">Empty folder.</div>
  return (
    <ul className="divide-y divide-border/60">
      {entries.map((e) => {
        const Icon = e.denied ? Lock : e.dir ? Folder : /\.(md|txt)$/i.test(e.name) ? FileText : isImage(e.name) ? ImageIcon : File
        return (
          <li key={e.name}>
            <RowItem asChild className="flex-nowrap gap-3 rounded-none border-0 px-4 py-2.5 transition-none hover:bg-muted/60 disabled:opacity-50">
            <button
              disabled={e.denied}
              onClick={() => open(`${path === "/" ? "" : path}/${e.name}`)}
              className="text-left"
            >
              <Icon className={cn("size-4 shrink-0", e.dir ? "text-brand-text" : "text-muted-foreground")} />
              <span className="min-w-0 flex-1 truncate">{e.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {e.denied ? "not viewable" : e.dir ? "" : formatSize(e.size ?? 0)}
              </span>
              {e.dir && <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
            </button>
            </RowItem>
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

// Where you are in a long document: a quiet pill at the bottom ("12 / 355", "37%"); tapping it offers a jump.
function Where({ label, children }: { label: string; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="pointer-events-auto rounded-full bg-background/85 text-xs text-muted-foreground tabular-nums shadow-sm backdrop-blur">
            {label}
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" className="w-60">
          {children(() => setOpen(false))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

function JumpTo({ label, max, value, go }: { label: string; max: number; value: number; go: (n: number) => void }) {
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        const n = Number(new FormData(e.currentTarget).get("n"))
        if (n >= 0) go(Math.min(max, n))
      }}
    >
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <Input name="n" type="number" inputMode="numeric" min={0} max={max} defaultValue={value} className="h-8 text-base md:text-sm" />
      <Button type="submit" size="sm">
        Go
      </Button>
    </form>
  )
}

// A PDF, drawn by pdf.js, each page as it scrolls near. Not the browser's own viewer: iOS Safari shows only the
// first page of a PDF in a frame, and the menu bar panel's web view may show none. Every page is laid out at the first
// page's shape (a book's pages agree) and corrected when drawn, so a 355-page scan opens at once.
// A big file is read by range only: pdf.js otherwise streams the whole file alongside, which over the phone's link
// fills the Mac's upload queue and holds up the ranges the first page needs. A small one streams (it's there in about
// a second). ?reader=1 has the server copy a scan's page dictionaries to the end (files.mjs, pdftail.mjs), so opening
// doesn't read nearly the whole file to find them.
const PDF_STREAM_MAX = 4 * 1024 * 1024
function Pdf({ path, size, place, onPlace }: { path: string; size: number; place?: Pos; onPlace: OnPlace }) {
  const box = useRef<HTMLDivElement>(null)
  const mobile = useMobile()
  const [doc, setDoc] = useState<import("pdfjs-dist").PDFDocumentProxy>()
  const [ratio, setRatio] = useState(0.75)
  const [failed, setFailed] = useState(false)
  const [page, setPage] = useState(1)
  const [fit, setFit] = useState<"width" | "page">(mobile ? "width" : "page")
  const [viewH, setViewH] = useState(800)
  useEffect(() => {
    let live = true
    let d: import("pdfjs-dist").PDFDocumentProxy | undefined
    ;(async () => {
      const pdfjs = await import("pdfjs-dist")
      pdfjs.GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default
      d = await pdfjs.getDocument({
        url: `${fileUrl(path)}&reader=1`,
        disableAutoFetch: true,
        disableStream: size > PDF_STREAM_MAX,
        wasmUrl: "/pdfjs/wasm/",
        standardFontDataUrl: "/pdfjs/standard_fonts/",
        cMapUrl: "/pdfjs/cmaps/",
      }).promise
      const v = (await d.getPage(1)).getViewport({ scale: 1 })
      if (!live) return d.destroy()
      setRatio(v.width / v.height)
      setDoc(d)
    })().catch(() => live && setFailed(true))
    return () => {
      live = false
      d?.destroy()
    }
  }, [path])
  const canvases = () => [...(box.current?.querySelectorAll("canvas") ?? [])]
  const jump = (n: number, f = 0) => {
    const cs = canvases()
    const c = cs[Math.min(n, cs.length) - 1]
    const sc = scrollerOf(box.current)
    if (c && sc) sc.scrollTop = c.offsetTop + f * c.offsetHeight - 12
  }
  // Back to where it was left, once the pages are laid out.
  const restored = useRef(false)
  // Fit page sizes pages by the view's height: measure it first, or the pages move after the jump.
  useLayoutEffect(() => {
    const sc = scrollerOf(box.current)
    if (!doc || !sc || restored.current) return
    if (sc.clientHeight !== viewH) return setViewH(sc.clientHeight)
    restored.current = true
    if (place?.page) jump(place.page, place.f ?? 0)
  }, [doc, viewH]) // eslint-disable-line react-hooks/exhaustive-deps
  // Which page is in view, and the place to keep.
  useEffect(() => {
    const sc = scrollerOf(box.current)
    if (!doc || !sc) return
    setViewH(sc.clientHeight)
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const cs = canvases()
        const y = sc.scrollTop + sc.clientHeight / 3
        let lo = 0
        let hi = cs.length - 1
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (cs[mid].offsetTop + cs[mid].offsetHeight < y) lo = mid + 1
          else hi = mid
        }
        const c = cs[lo]
        const f = Math.max(0, Math.min(1, (sc.scrollTop + 12 - c.offsetTop) / c.offsetHeight))
        setPage(lo + 1)
        onPlace({ page: lo + 1, f: Math.round(f * 1000) / 1000 }, `p. ${lo + 1} of ${doc.numPages}`)
      })
    }
    sc.addEventListener("scroll", onScroll, { passive: true })
    const ro = new ResizeObserver(() => setViewH(sc.clientHeight))
    ro.observe(sc)
    return () => {
      sc.removeEventListener("scroll", onScroll)
      ro.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [doc, onPlace])
  useEffect(() => {
    if (!doc || !box.current) return
    const drawn = new Map<number, { cancel: () => void }>()
    const io = new IntersectionObserver(
      (items) => {
        for (const it of items) {
          const canvas = it.target as HTMLCanvasElement
          const n = Number(canvas.dataset.page)
          if (it.isIntersecting && !drawn.has(n)) {
            const task = { cancel: () => {} }
            drawn.set(n, task)
            doc.getPage(n).then((page) => {
              const v1 = page.getViewport({ scale: 1 })
              if (Math.abs(v1.width / v1.height - ratio) > 0.01) canvas.style.aspectRatio = `${v1.width} / ${v1.height}`
              const scale = (canvas.clientWidth / v1.width) * Math.min(devicePixelRatio, 2)
              const viewport = page.getViewport({ scale })
              canvas.width = viewport.width
              canvas.height = viewport.height
              const r = page.render({ canvas, viewport })
              task.cancel = () => r.cancel()
              r.promise.catch((e) => e?.name !== "RenderingCancelledException" && console.warn("pdf page", n, e))
            })
          } else if (!it.isIntersecting && drawn.has(n)) {
            // Far off screen: let the memory go (iOS kills a tab that holds too many big canvases).
            drawn.get(n)?.cancel()
            drawn.delete(n)
            canvas.width = canvas.height = 0
          }
        }
      },
      { root: scrollerOf(box.current), rootMargin: "150% 0px" },
    )
    canvases().forEach((c) => io.observe(c))
    return () => {
      io.disconnect()
      drawn.forEach((t) => t.cancel())
    }
  }, [doc, ratio, fit, viewH])
  if (failed) return <Empty>Couldn't read this PDF.</Empty>
  if (!doc) return <Loading />
  const n = doc.numPages
  // Fit page: each page as tall as the view; fit width: as wide as the column.
  const width = fit === "page" ? `min(100%, ${Math.round((viewH - 24) * ratio)}px)` : "100%"
  return (
    <>
      <div ref={box} className="flex flex-col items-center gap-3 bg-muted/50 p-3">
        {Array.from({ length: n }, (_, i) => (
          <canvas key={i} data-page={i + 1} className="bg-white shadow-sm" style={{ width, aspectRatio: ratio }} />
        ))}
      </div>
      <Where label={`${page} / ${n}`}>
        {(close) => (
          <div className="flex flex-col gap-3">
            <JumpTo
              label="Page"
              max={n}
              value={page}
              go={(p) => {
                jump(Math.max(1, p))
                close()
              }}
            />
            {!mobile && (
              <ToggleGroup type="single" variant="outline" size="sm" value={fit} onValueChange={(v) => v && setFit(v as "width" | "page")}>
                <ToggleGroupItem value="page">Fit page</ToggleGroupItem>
                <ToggleGroupItem value="width">Fit width</ToggleGroupItem>
              </ToggleGroup>
            )}
          </div>
        )}
      </Where>
    </>
  )
}

// Plain text of any size (a 43 MB llms-full.txt included): read 256 KB at a time by range, cut at line ends, with
// at most three pieces on the page; more come in as you near either end, and the far ones go. The place is a byte.
const CHUNK = 256 * 1024
const SLACK = 16 * 1024
async function readChunk(path: string, size: number, i: number) {
  const from = i * CHUNK
  const r = await fetch(fileUrl(path), { headers: { range: `bytes=${from}-${Math.min(size, from + CHUNK + SLACK) - 1}` } })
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
  const n = Math.max(1, Math.ceil(size / CHUNK))
  const blocks = useRef<HTMLDivElement>(null)
  const [win, setWin] = useState<{ first: number; texts: string[] }>()
  const now = useRef(win)
  now.current = win
  const busy = useRef(false)
  const after = useRef<{ to?: { i: number; f: number }; by?: number; byFirst?: boolean }>({})
  const [pct, setPct] = useState(0)
  const open = useCallback(
    async (byte: number) => {
      const i = Math.min(n - 1, Math.floor(byte / CHUNK))
      busy.current = true
      const text = await readChunk(path, size, i).finally(() => (busy.current = false))
      // A share of this chunk's own length, as check() measures it (the last chunk, or a short file, is under CHUNK).
      after.current = { to: { i, f: (byte - i * CHUNK) / Math.min(CHUNK, size - i * CHUNK) } }
      setWin({ first: i, texts: [text] })
    },
    [path, size, n],
  )
  useEffect(() => {
    open(place?.byte ?? 0)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const grow = async (dir: 1 | -1) => {
    const w = now.current
    if (!w || busy.current) return
    const i = dir > 0 ? w.first + w.texts.length : w.first - 1
    if (i < 0 || i >= n) return
    busy.current = true
    const text = await readChunk(path, size, i).finally(() => (busy.current = false))
    if (now.current !== w) return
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
    return () => sc.removeEventListener("scroll", onScroll)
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
  const { text, done, more, loaded } = useText(meta.path, meta.size)
  const box = useRef<HTMLDivElement>(null)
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
  return (
    <div ref={box}>
      {body}
      {tail}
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
      return (
        <div className="grid min-h-full place-items-center p-4">
          <img src={fileUrl(meta.path)} alt={meta.name} className="max-h-full max-w-full rounded-lg" />
        </div>
      )
    case "pdf":
      return <Pdf path={meta.path} size={meta.size} place={place} onPlace={onPlace} />
    case "binary":
      return (
        <Empty>
          Not viewable here: {meta.type ?? "binary"}, {formatSize(meta.size)}.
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
  useEffect(() => prepare(path), [path])
  return (
    <Button variant="ghost" size="icon" title="Download" aria-label="Download" data-download className={className} onClick={() => download(path)}>
      <Download />
    </Button>
  )
}

// A Library item is read alone; this opens it beside a thread that mentions it (nav/Doc), only when one does.
function Threads({ path, className }: { path: string; className: string }) {
  const root = rootOf(useArtifacts().rooms)
  const [ms, setMs] = useState<Mention[]>([])
  useEffect(() => {
    let live = true
    mentionsOf(path).then((m) => live && setMs(m.filter((x) => x.thread !== root)))
    return () => {
      live = false
    }
  }, [path, root])
  if (!ms.length) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" title="Threads that mention this" aria-label="Threads that mention this" data-threads className={className}>
          <MessagesSquare />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Open beside a thread that mentions it</DropdownMenuLabel>
        {ms.map((m) => (
          <DropdownMenuItem key={m.thread} onSelect={() => replaceTop({ kind: "file", path, owner: m.thread })}>
            <span className="truncate">{m.title}</span>
            <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums">{m.count}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Frame: what to draw the viewer in, the Modal by default; the nav shell's #doc puts it beside a thread (components/nav/Doc).
export default function FileViewer({
  target,
  md,
  onClose,
  Frame = Modal,
  asArtifact: offerArtifact = true,
  threads = true,
}: {
  target: FileTarget
  md: MarkdownSetup
  onClose: () => void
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
          // Ref's last-read file ("ref.open"): recorded here, where every open passes through (list, deep link, artifact
          // link, search), and never cleared when the file closes. LibraryNav reopens it and offers it as Continue.
          const p = l.meta.path
          if (tracked(p)) setView("ref.open", { path: p, title: l.meta.name })
          findItem(p).then((i) => {
            if (!live) return
            setItem(i)
            if (i && tracked(p)) setView("ref.open", { path: p, title: i.title })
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

  const library = meta?.kind === "dir" && isLibrary(meta.path) && !raw
  const reading = !!meta && readable(meta.path) && meta.kind !== "dir"
  const shownPath = meta?.path ?? path
  // The item's own file, or its annotated scan: both are the item (title, byline, tabs).
  const itself = !!item && (item.path === shownPath || item.annotated === shownPath)
  const name = library ? "Ref" : (itself ? item?.title : undefined) ?? meta?.name ?? path.split("/").pop() ?? path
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
      {threads && reading && /^~\/Ref\//.test(shownPath) && <Threads path={shownPath} className={icon} />}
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
      {/* A text file opens as an artifact: its own thread to edit it, each version written back (artifacts.mjs). */}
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
  return (
    <Frame
      wide
      title={<span className={cn(reading && "font-serif")}>{name}</span>}
      icon={library ? <SystemIcon name="Ref" /> : undefined}
      sub={byline || undefined}
      back={stack.length > 1 ? back : undefined}
      actions={actions}
      lesson={readable(shownPath) || library ? "ref" : undefined}
      under={under}
      onClose={onClose}
      data-modal={library || (path === LIBRARY && !raw) ? "library" : "file"}
    >
      <div ref={scroller} data-scroll data-reading className="relative min-h-0 flex-1 overflow-auto overscroll-contain">
        {loaded ? <Body loaded={current.at && "meta" in loaded ? { ...loaded, place: current.at } : loaded} line={current.line} md={md} go={go} raw={raw} onPlace={onPlace} /> : <Loading />}
      </div>
    </Frame>
  )
}
