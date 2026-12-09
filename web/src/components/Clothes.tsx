// The tailor: any thread can look different, threads decoupled from the UIs they wear. A thread's look is a document in its conversation (clothes.mjs, log.clothes); this
// renders whatever it says, and today's look when it says nothing. A view asks useWear(thread) once, then places:
//   <Dress>      the thread's root: theme and css, scoped to it, and the full-screen garments
//   <Region>     the top or bottom garments, where the view puts them
//   <ChatArea>   wraps the chat's scroller: side column, behind layer, and instead (in place of the chat)
// The user can take any garment off (×), fold one, flip an "instead" back to the chat, or see the thread plain (Plain).
import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react"
import { ChevronDown, ChevronRight, Maximize2, MessageSquare, Shirt, X } from "lucide-react"
import Markdown from "react-markdown"
import { viewerMarkdown } from "@/App"
import { openArtifact, useArtifacts } from "@/components/ArtifactCard"
import type { Todo } from "@/components/TodoModal"
import { embedFetch } from "@/lib/embed"
import { useView } from "@/lib/view"
import { cn } from "@/lib/utils"

const WorkerCel = lazy(() => import("@/components/Sheet").then((m) => ({ default: m.WorkerCel })))
const Meaning = lazy(() => import("@/components/explorer/Meaning").then((m) => ({ default: m.Meaning })))

export type Where = "top" | "bottom" | "side" | "behind" | "instead" | "full" | "room"
export type Garment = { id: string; where: Where; title?: string; height?: number; folded?: boolean; bare?: boolean } & (
  | { artifact: number }
  | { cel: string }
  | { view: string }
  | { url: string }
  | { html: string }
  | { svg: string }
  | { markdown: string }
)
export type Outfit = {
  garments: Garment[]
  theme?: { accent?: string; background?: string; foreground?: string; font?: string; radius?: string }
  css?: string
  layout?: { split?: number; side?: "left" | "right"; stack?: boolean }
}

// ---- The store: per thread, fetched once, then kept by artifact:clothes events ----
const byThread = new Map<number, Outfit>()
const subs = new Set<() => void>()
export function clothesEvent(ev: { thread: number; clothes: Outfit }) {
  byThread.set(ev.thread, ev.clothes)
  subs.forEach((f) => f())
}
const load = (thread: number) =>
  fetch(`/api/clothes?thread=${thread}`)
    .then((r) => (r.ok && r.headers.get("content-type")?.includes("json") ? r.json() : { garments: [] }))
    .then((c: Outfit) => clothesEvent({ thread, clothes: c }), () => {})
const takeOff = (thread: number, id: string) =>
  fetch("/api/clothes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thread, take: id }) }).catch(() => {})

// The main chat's thread is the outermost room.
export function useRootId() {
  const { rooms } = useArtifacts()
  return rooms.find((r) => r.home == null)?.id
}

type Wear = { thread?: number; outfit?: Outfit; plain: boolean; setPlain: (v: boolean) => void; todos?: Todo[]; dressed: boolean }
const WearCtx = createContext<Wear>({ plain: false, setPlain: () => {}, dressed: false })
export function useWear(thread: number | undefined, todos?: Todo[]): Wear {
  useEffect(() => void (thread && load(thread)), [thread])
  const outfit = useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => (thread ? byThread.get(thread) : undefined),
  )
  const [plain, setPlain] = useView<boolean>(`clothes.${thread ?? 0}.plain`, false)
  const dressed = !!outfit && (outfit.garments.length > 0 || !!outfit.theme || !!outfit.css)
  return { thread, outfit, plain, setPlain, todos, dressed }
}
const worn = (w: Wear, where: Where) => (w.plain || !w.outfit ? [] : w.outfit.garments.filter((g) => g.where === where))

// The thread's root: its theme and css, scoped to [data-dress=ID], and what it wears over everything.
export function Dress({ wear, className, attrs, children }: { wear: Wear; className?: string; attrs?: Record<string, string>; children: ReactNode }) {
  const t = wear.plain ? undefined : wear.outfit?.theme
  const style = useMemo(() => {
    const s: Record<string, string> = {}
    // A background or ink repaints every surface from the pair (cards, bubbles, tabs, muted text, borders), so a
    // light theme reads in the user's dark mode and a dark one in light; the missing half is black or white by contrast.
    const ink = paper(t)
    if (ink) {
      const { bg, fg, dark } = ink
      const mix = (p: number) => `color-mix(in oklab, ${fg} ${p}%, ${bg})`
      Object.assign(s, {
        colorScheme: dark ? "dark" : "light",
        "--background": bg, "--card": bg, "--popover": bg, "--sidebar": bg,
        "--foreground": fg, "--card-foreground": fg, "--popover-foreground": fg, "--secondary-foreground": fg, "--accent-foreground": fg,
        "--muted": mix(7), "--secondary": mix(7), "--accent": mix(9),
        "--muted-foreground": mix(62), "--border": mix(14), "--input": mix(18), "--ring": mix(40),
        "--primary": fg, "--primary-foreground": bg, "--color-brand-text": fg,
      })
    }
    if (t?.accent) (s["--brand"] = t.accent), (s["--primary"] = t.accent), (s["--color-brand"] = t.accent), (s["--color-brand-text"] = t.accent), (s["--primary-foreground"] = "#fff")
    if (t?.radius) s["--radius"] = t.radius
    if (t?.font) s.fontFamily = t.font === "serif" ? "ui-serif, Georgia, serif" : t.font === "mono" ? "ui-monospace, monospace" : t.font === "sans" ? "var(--font-sans)" : t.font
    return s as CSSProperties
  }, [t])
  // the same paint for the window around the thread (its header, the artifact beside it), so there's no seam
  const frame = useMemo(() => {
    const v = Object.entries(style as Record<string, string>).filter(([k]) => k.startsWith("--"))
    const font = (style as Record<string, string>).fontFamily
    if (!v.some(([k]) => k === "--background")) return font ? `font-family: ${font};` : ""
    const scheme = (style as Record<string, string>).colorScheme
    return v.map(([k, x]) => `${k}: ${x};`).join(" ") + ` background: var(--background); color: var(--foreground);${scheme ? ` color-scheme: ${scheme};` : ""}${font ? ` font-family: ${font};` : ""}`
  }, [style])
  const css = !wear.plain && wear.outfit?.css
  const full = worn(wear, "full")
  return (
    <WearCtx.Provider value={wear}>
      <div className={cn("relative", (t?.background || t?.foreground) && "bg-background text-foreground", className)} style={style} data-dress={wear.thread} {...attrs}>
        {frame && <style>{`[data-modal]:has([data-dress="${wear.thread}"]) { ${frame} }`}</style>}
        {/* the thread's css reaches its whole window: header, artifact and thread */}
        {css && <style>{`[data-modal]:has([data-dress="${wear.thread}"]), [data-dress="${wear.thread}"]:not([data-modal] *) { ${css} }`}</style>}
        {children}
        {full.length > 0 && <Full thread={wear.thread!} garments={full} />}
      </div>
    </WearCtx.Provider>
  )
}

function Full({ thread, garments }: { thread: number; garments: Garment[] }) {
  const g = garments[garments.length - 1]
  const [closed, setClosed] = useView<string>(`clothes.${thread}.full`, "")
  if (closed === g.id) return null
  return (
    <div className="absolute inset-0 z-40 flex flex-col bg-background" data-garment={g.id}>
      <button className="absolute top-2 right-2 z-10 rounded-full border bg-background/80 p-1.5 text-muted-foreground backdrop-blur hover:text-foreground" aria-label="Close" onClick={() => setClosed(g.id)}>
        <X className="size-4" />
      </button>
      <div className="min-h-0 flex-1 overflow-auto">
        <Body thread={thread} g={g} fill />
      </div>
    </div>
  )
}

// The top or bottom garments, stacked; plus, on top, the Plain switch when the thread wears anything.
export function Region({ where, className, room }: { where: "top" | "bottom"; className?: string; room?: boolean }) {
  const w = useContext(WearCtx)
  // a thread that isn't a room has no room panel: what it wears there sits on top
  const list = where === "top" && !room ? [...worn(w, "top"), ...worn(w, "room")] : worn(w, where)
  if (!w.thread || !list.length) return null
  return (
    <div className={cn("flex shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain px-3 py-2", where === "top" && "max-h-[45dvh]", where === "bottom" && "max-h-[35dvh] px-0", className)} data-region-where={where}>
      {list.map((g) => (g.bare ? <Body key={g.id} thread={w.thread!} g={g} /> : <Piece key={g.id} thread={w.thread!} g={g} />))}
    </div>
  )
}

// A room's own panel, the stage for canvases, visualizations and tui apps: what the room's thread wears there, above
// the grid, sized to the panel. A garment with no height shares the panel's height with the others; one with a height
// keeps it.
export function RoomWear({ thread, children }: { thread: number; children: ReactNode }) {
  const w = useWear(thread)
  const list = worn(w, "room")
  if (!list.length) return <>{children}</>
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-room-wear>
      {/* the stage takes room only while something on it is open; folded garments are just their title lines */}
      <div className="flex min-h-0 flex-none flex-col gap-2 overflow-y-auto overscroll-contain p-2 has-[[aria-expanded=true]]:flex-[3]">
        {list.map((g) => (
          <div key={g.id} className={cn("flex flex-col", g.height || g.bare ? "shrink-0" : "has-[[aria-expanded=true]]:min-h-[200px] has-[[aria-expanded=true]]:flex-1")} data-garment={g.id}>
            {g.bare ? <Body thread={thread} g={g} fill={!g.height} /> : <Piece thread={thread} g={g} fill={!g.height} />}
          </div>
        ))}
      </div>
      <div className="flex min-h-[140px] flex-1 flex-col border-t">{children}</div>
    </div>
  )
}

// The Plain switch: the thread as it looks undressed, for when its clothes get in the way.
export function PlainToggle() {
  const w = useContext(WearCtx)
  if (!w.dressed) return null
  return (
    <button
      onClick={() => w.setPlain(!w.plain)}
      className={cn("mr-2 inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-sm text-muted-foreground hover:text-foreground", w.plain && "bg-muted")}
      title={w.plain ? "Show this thread's clothes" : "See this thread plain"}
      aria-pressed={w.plain}
    >
      <Shirt className="size-4" /> Plain
    </button>
  )
}

// The chat's scroller, with what goes beside, behind and in place of it.
export function ChatArea({ children }: { children: ReactNode }) {
  const w = useContext(WearCtx)
  const side = worn(w, "side")
  const behind = worn(w, "behind")
  const instead = worn(w, "instead")
  const [chat, setChat] = useState(false)
  if (!w.thread || (!side.length && !behind.length && !instead.length)) return <>{children}</>
  const showInstead = instead.length > 0 && !chat
  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 flex-col @2xl:flex-row">
      {side.length > 0 && (
        <aside className="flex max-h-[40dvh] shrink-0 flex-col gap-2 overflow-y-auto border-b px-3 py-2 @2xl:order-2 @2xl:max-h-none @2xl:w-[min(40%,28rem)] @2xl:border-b-0 @2xl:border-l" data-region-where="side">
          {side.map((g) => (g.bare ? <Body key={g.id} thread={w.thread!} g={g} /> : <Piece key={g.id} thread={w.thread!} g={g} />))}
        </aside>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {behind.length > 0 && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-40" aria-hidden data-region-where="behind">
            {behind.map((g) => (
              <div key={g.id} className="absolute inset-0">
                <Body thread={w.thread!} g={g} fill />
              </div>
            ))}
          </div>
        )}
        {instead.length > 0 && (
          <button onClick={() => setChat(!chat)} className="absolute top-2 right-3 z-10 inline-flex items-center gap-1 rounded-full border bg-background/85 px-2.5 py-1 text-meta text-muted-foreground backdrop-blur hover:text-foreground">
            {chat ? <Shirt className="size-3.5" /> : <MessageSquare className="size-3.5" />} {chat ? instead[0].title ?? "Back" : "Chat"}
          </button>
        )}
        {showInstead ? (
          <div className="min-h-0 flex-1 overflow-auto" data-region-where="instead">
            <Body thread={w.thread} g={instead[0]} fill />
          </div>
        ) : (
          <div className={cn("relative flex min-h-0 flex-1 flex-col", behind.length > 0 && "[&_main]:bg-transparent")}>{children}</div>
        )}
      </div>
      </div>
    </div>
  )
}

// A url garment's page over the whole screen: its frame goes full screen where the browser allows it (desktop), else
// (iPhone Safari has no element full screen) the page opens in its own tab.
const fullScreen = (from: HTMLElement, url: string) => {
  const frame = from.closest("section")?.querySelector("iframe")
  if (frame && document.fullscreenEnabled && frame.requestFullscreen) void frame.requestFullscreen().catch(() => window.open(url, "_blank"))
  else window.open(url, "_blank")
}

// A garment with chrome: a title line that folds, Open (artifacts), full screen (pages), and ×.
function Piece({ thread, g, fill }: { thread: number; g: Garment; fill?: boolean }) {
  const { list } = useArtifacts()
  const item = "artifact" in g ? list.find((i) => i.id === g.artifact) : undefined
  const [open, setOpen] = useView<boolean>(`clothes.${thread}.${g.id}.open`, !g.folded)
  const title = g.title ?? item?.title ?? ("cel" in g ? `cel(${g.cel})` : "view" in g ? (g.view === "meaning" ? "Meaning" : g.view) : "artifact" in g ? `artifact ${g.artifact}` : g.id)
  return (
    <section className={cn("overflow-hidden rounded-lg border bg-background", fill && open ? "flex min-h-0 flex-1 flex-col" : "shrink-0")} data-garment={g.id}>
      <div className="flex items-center gap-1 px-2 py-1 text-meta">
        <button className="flex min-w-0 flex-1 items-center gap-1 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="truncate font-medium">{title}</span>
        </button>
        {"artifact" in g && (
          <button className="p-1 text-muted-foreground hover:text-foreground" aria-label="Open" onClick={() => openArtifact(g.artifact)}>
            <Maximize2 className="size-3.5" />
          </button>
        )}
        {"url" in g && (
          <button className="p-1 text-muted-foreground hover:text-foreground" aria-label="Full screen" onClick={(e) => fullScreen(e.currentTarget, g.url)}>
            <Maximize2 className="size-3.5" />
          </button>
        )}
        <button className="p-1 text-muted-foreground hover:text-foreground" aria-label="Take off" onClick={() => takeOff(thread, g.id)}>
          <X className="size-3.5" />
        </button>
      </div>
      {open && (
        <div className={cn("border-t", fill && "min-h-0 flex-1")}>
          <Body thread={thread} g={g} fill={fill} />
        </div>
      )}
    </section>
  )
}

// What a garment holds. fill: it takes the whole box it is given (behind, instead, full).
function Body({ thread, g, fill }: { thread: number; g: Garment; fill?: boolean }) {
  const { list } = useArtifacts()
  const h = fill ? "100%" : g.height
  return (
    <Suspense fallback={<div className="px-3 py-2 text-meta text-muted-foreground">Loading…</div>}>
      {"artifact" in g ? (
        (() => {
          const item = list.find((i) => i.id === g.artifact)
          return item ? <ArtifactBody id={g.artifact} version={item.version} type={item.type} height={h} /> : <div className="px-3 py-2 text-meta text-muted-foreground">Not on the list.</div>
        })()
      ) : "cel" in g ? (
        <div className="[&>div]:rounded-none [&>div]:border-0">
          <WorkerCel worker="" block={g.cel} height={typeof h === "number" ? h : undefined} />
        </div>
      ) : "view" in g ? (
        g.view === "meaning" ? (
          <div className="px-3 py-2">
            <Meaning fixed={String(thread)} />
          </div>
        ) : null
      ) : "url" in g ? (
        <iframe title={g.title ?? g.id} src={g.url} allow="fullscreen" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" className="block w-full border-0 bg-background" style={{ height: h ?? 480 }} />
      ) : "html" in g ? (
        <HtmlFrame title={g.title ?? g.id} html={g.html} height={h} />
      ) : "svg" in g ? (
        <iframe title={g.title ?? g.id} sandbox="" srcDoc={`<!doctype html><style>html,body{margin:0;height:100%}svg{width:100%;height:100%}</style>${g.svg}`} className="block w-full border-0 bg-transparent" style={{ height: h ?? 200 }} />
      ) : "markdown" in g ? (
        <MarkdownBody source={g.markdown} height={typeof h === "number" ? h : undefined} />
      ) : null}
    </Suspense>
  )
}

function ArtifactBody({ id, version, type, height }: { id: number; version: number; type: string; height?: number | string }) {
  const framed = type === "html" || type === "react" || type === "svg"
  const [v, setV] = useState<string | null>()
  useEffect(() => {
    let live = true
    const got = framed
      ? embedFetch(`/api/artifacts/${id}/frame?version=${version}`).then((r) => (r.ok && r.status !== 204 ? r.text().then((t) => t.split("__ARTIFACT_ORIGIN__").join(location.origin)) : null))
      : fetch(`/api/artifacts/${id}?version=${version}`).then((r) => (r.ok ? r.json().then((d) => d.source as string) : null))
    got.then((x) => live && setV(x), () => live && setV(null))
    return () => void (live = false)
  }, [id, version, framed])
  if (v === undefined) return <div className="px-3 py-2 text-meta text-muted-foreground">Loading…</div>
  if (v === null) return <div className="px-3 py-2 text-meta text-muted-foreground">Can't show it.</div>
  if (framed) return <iframe title={`artifact ${id}`} sandbox="allow-scripts" srcDoc={v} className="block w-full border-0 bg-background" style={{ height: height ?? 200 }} />
  if (type === "code") return <pre className="overflow-x-auto p-2.5 font-mono text-[11px] leading-snug">{v}</pre>
  return <MarkdownBody source={v} height={typeof height === "number" ? height : undefined} />
}

function MarkdownBody({ source, height }: { source: string; height?: number }) {
  return (
    <div className={cn("px-3 py-2 text-sm", viewerMarkdown.className)} style={height ? { maxHeight: height, overflowY: "auto" } : undefined}>
      <Markdown components={viewerMarkdown.components} remarkPlugins={viewerMarkdown.plugins} rehypePlugins={viewerMarkdown.rehype} remarkRehypeOptions={viewerMarkdown.remarkRehype}>
        {source}
      </Markdown>
    </div>
  )
}

// Inline html: the thread's own type and ink by default (not the browser's serif), and, without a height, as tall
// as its content (it posts its height; sandboxed, so only the height crosses). Links open in a new tab.
function HtmlFrame({ title, html, height }: { title: string; html: string; height?: number | string }) {
  const [ref, setRef] = useState<HTMLIFrameElement | null>(null)
  const [auto, setAuto] = useState(0)
  const base = useMemo(() => {
    const cs = ref ? getComputedStyle(ref) : undefined
    return `<!doctype html><meta charset=utf-8><base target=_blank><style>html,body{margin:0;background:transparent}body{padding:8px 12px;font-family:${cs?.fontFamily ?? "system-ui, sans-serif"};color:${cs?.color ?? "inherit"};font-size:14px;line-height:1.45}</style><script>new ResizeObserver(()=>parent.postMessage({logFrame:document.documentElement.scrollHeight},"*")).observe(document.documentElement)</script>`
  }, [ref])
  useEffect(() => {
    if (!ref || height !== undefined) return
    const on = (e: MessageEvent) => e.source === ref.contentWindow && typeof e.data?.logFrame === "number" && setAuto(Math.min(e.data.logFrame, 900))
    window.addEventListener("message", on)
    return () => window.removeEventListener("message", on)
  }, [ref, height])
  return <iframe ref={setRef} title={title} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" srcDoc={base + html} className="block w-full border-0 bg-transparent" style={{ height: height ?? (auto || 48) }} />
}

// A theme's paper and ink, the missing one chosen for contrast; undefined when it sets neither (or a colour the
// browser can't read). Luminance through a 1×1 canvas, so any CSS colour works.
let probe: CanvasRenderingContext2D | null | undefined
function luminance(color: string): number | undefined {
  probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  if (!probe) return undefined
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = "#010203"
  probe.fillStyle = color
  if (probe.fillStyle === "#010203" && color.toLowerCase() !== "#010203") return undefined
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b] = [...probe.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function paper(t?: Outfit["theme"]): { bg: string; fg: string; dark: boolean } | undefined {
  if (!t?.background && !t?.foreground) return undefined
  const lb = t.background ? luminance(t.background) : undefined
  const lf = t.foreground ? luminance(t.foreground) : undefined
  if (lb === undefined && lf === undefined) return undefined
  const bg = lb !== undefined ? t.background! : lf! > 0.4 ? "#111111" : "#ffffff"
  const fg = lf !== undefined ? t.foreground! : lb! > 0.4 ? "#111111" : "#f5f5f5"
  return { bg, fg, dark: (lb ?? (lf! > 0.4 ? 0 : 1)) < 0.4 }
}
