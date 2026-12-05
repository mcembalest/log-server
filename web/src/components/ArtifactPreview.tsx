// A peek at an artifact or room without opening it, wherever one is drawn as a link (tiles, chat cards, "Told"
// lines). With a mouse: a HoverCard after half a second's hover. With a finger: a long press (450 ms, given up if the
// finger moves 8 px or the page scrolls) opens the same preview in a Drawer from the bottom, with Open. A plain click
// or tap still opens the full view. Both show one Preview: the header, the artifact small and read-only (a room: its
// first members), and the thread's last two said things. Fetched only when it opens; cached per id and version.
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Folder } from "lucide-react"
import Markdown from "react-markdown"
import { Slot } from "radix-ui"
import { viewerMarkdown } from "@/App"
import { membersOf, openArtifact, typeIcon, useArtifacts, type Member } from "@/components/ArtifactCard"
import { Button } from "@/components/ui/button"
import { Drawer, DrawerContent, DrawerFooter, DrawerTitle } from "@/components/ui/drawer"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { CostPill } from "@/components/CostPill"
import { costIn, useThreadCosts } from "@/lib/threadCost"
import { cn } from "@/lib/utils"
import { embedFetch } from "@/lib/embed"

// ---- Fetches, each once per key ----
type Said = { who: string; text: string; at?: number }
const cache = new Map<string, Promise<unknown>>()
const once = <T,>(key: string, get: () => Promise<T>): Promise<T> => {
  if (!cache.has(key)) {
    const p = get()
    p.catch(() => cache.delete(key))
    cache.set(key, p)
  }
  return cache.get(key) as Promise<T>
}
const getJson = (url: string) => fetch(url).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
const sourceOf = (id: number, n: number) => once<{ source: string }>(`src:${id}:${n}`, () => getJson(`/api/artifacts/${id}?version=${n}`))
const frameOf = (id: number, n: number) =>
  once<string | null>(`frame:${id}:${n}`, () => embedFetch(`/api/artifacts/${id}/frame?version=${n}`).then((r) => (r.status === 204 ? null : r.ok ? r.text().then((t) => t.split("__ARTIFACT_ORIGIN__").join(location.origin)) : Promise.reject(new Error(String(r.status))))))
// The thread moves without a new version, so its last words are kept a little while only.
const recentOf = (id: number) => {
  const key = `recent:${id}:${Math.floor(Date.now() / 30_000)}`
  return once<Said[]>(key, () => getJson(`/api/artifacts/${id}/recent?n=2`))
}
function useLoad<T>(load: () => Promise<T> | undefined, deps: unknown[]): T | undefined | "error" {
  const [v, setV] = useState<T | "error">()
  useEffect(() => {
    let live = true
    setV(undefined)
    load()?.then(
      (x) => live && setV(x),
      () => live && setV("error"),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return v
}

const ago = (t: number) => {
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

// ---- The preview itself ----
export function Preview({ m }: { m: Member }) {
  const { list, rooms } = useArtifacts()
  const Icon = m.kind === "room" ? Folder : typeIcon(m.item.type)
  const count = m.kind === "room" ? membersOf(list, rooms, m.item.id).length : 0
  const sub = m.kind === "room" ? `room · ${count} ${count === 1 ? "item" : "items"}` : `${m.item.type} · v${m.item.version}`
  const home = rooms.find((r) => r.id === m.item.home)
  const where = home && (home.home == null ? "main chat" : home.title)
  // This week's cost (the pill's only home besides the window, UI.md §Rules 7), exact on hover.
  const week = costIn(m.item.id, useThreadCosts().week, list, rooms)
  return (
    <div className="flex flex-col gap-2.5" data-artifact-preview={m.item.id}>
      <div className="flex items-start gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{m.item.title}</span>
            <CostPill cost={week} className="shrink-0" />
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {[sub, where && `in ${where}`, ago(m.item.updatedAt)].filter(Boolean).join(" · ")}
          </div>
        </div>
      </div>
      <div className="relative h-40 overflow-hidden rounded-md border bg-background">{m.kind === "room" ? <RoomPeek id={m.item.id} /> : <ArtifactPeek m={m} />}</div>
      <Recent id={m.item.id} />
    </div>
  )
}

const Fade = () => <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-background to-transparent" />

function ArtifactPeek({ m }: { m: Extract<Member, { kind: "artifact" }> }) {
  const { id, version, type } = m.item
  const framed = type === "html" || type === "react" || type === "svg"
  const src = useLoad(() => (framed ? undefined : sourceOf(id, version)), [id, version, framed])
  const frame = useLoad(() => (framed ? frameOf(id, version) : undefined), [id, version, framed])
  const v = framed ? frame : src
  if (v === undefined) return <div className="p-3 text-xs text-muted-foreground">Loading…</div>
  if (v === "error" || v === null) return <div className="p-3 text-xs text-muted-foreground">No preview.</div>
  if (framed)
    // The full view's frame, at four times the size and scaled to a quarter: a thumbnail of the real thing.
    return (
      <iframe
        title={m.item.title}
        sandbox="allow-scripts"
        srcDoc={v as string}
        tabIndex={-1}
        aria-hidden
        className="pointer-events-none absolute top-0 left-0 h-[640px] w-[1280px] origin-top-left scale-25 border-0 bg-background"
      />
    )
  const source = (v as { source: string }).source
  if (type === "code")
    return (
      <>
        <pre className="p-2.5 font-mono text-[11px] leading-snug text-muted-foreground">{source.split("\n").slice(0, 12).join("\n")}</pre>
        <Fade />
      </>
    )
  return (
    <>
      <div className={cn("pointer-events-none p-3 text-xs leading-snug select-none", viewerMarkdown.className, "[&_h1]:text-sm [&_h1]:font-semibold [&_h2]:text-xs [&_h2]:font-semibold [&_img]:max-h-24 [&_p]:my-1")}>
        <Markdown components={viewerMarkdown.components} remarkPlugins={viewerMarkdown.plugins} rehypePlugins={viewerMarkdown.rehype} remarkRehypeOptions={viewerMarkdown.remarkRehype}>
          {source.replace(/^---\n[\s\S]*?\n---\n/, "").slice(0, 1500)}
        </Markdown>
      </div>
      <Fade />
    </>
  )
}

function RoomPeek({ id }: { id: number }) {
  const { list, rooms } = useArtifacts()
  const members = membersOf(list, rooms, id)
  if (!members.length) return <div className="p-3 text-xs text-muted-foreground">Empty room.</div>
  return (
    <div className="grid grid-cols-4 gap-1 p-2">
      {members.slice(0, 8).map((x) => {
        const Icon = x.kind === "room" ? Folder : typeIcon(x.item.type)
        return (
          <div key={x.item.id} className="flex min-w-0 flex-col items-center gap-1 py-1 text-center">
            <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Icon className="size-4" />
            </span>
            <span className="line-clamp-2 w-full text-[10px] leading-tight break-words">{x.item.title}</span>
          </div>
        )
      })}
    </div>
  )
}

function Recent({ id }: { id: number }) {
  const said = useLoad(() => recentOf(id), [id])
  if (said === undefined) return <div className="h-8" />
  if (said === "error" || !said.length) return <div className="text-xs text-muted-foreground">No messages yet.</div>
  return (
    <div className="flex flex-col gap-1" data-artifact-preview-recent>
      {said.map((s, i) => (
        <p key={i} className="line-clamp-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">{s.who === "thread" ? "Thread" : s.who.replace(/^artifact \d+ "(.*)"$/, "$1")}:</span> {s.text.replace(/[#*_`>]+/g, "").replace(/\s+/g, " ")}
        </p>
      ))}
    </div>
  )
}

// ---- The triggers ----
// Wraps one link (a button) to an artifact or room. The child keeps its own click; a long press that opened the
// drawer eats the click that follows it.
// A mouse (or trackpad) can hover; a finger cannot. The pointer picks the trigger, never the width.
const HOVER = "(hover: hover)"
const useHover = () =>
  useSyncExternalStore(
    (l) => {
      const q = matchMedia(HOVER)
      q.addEventListener("change", l)
      return () => q.removeEventListener("change", l)
    },
    () => matchMedia(HOVER).matches,
  )
const PRESS_MS = 450
const SLOP = 8
export function PreviewTrigger({ m, children }: { m: Member | undefined; children: React.ReactElement }) {
  const [drawer, setDrawer] = useState(false)
  const hover = useHover()
  const press = useRef<{ x: number; y: number; timer: number; fired: boolean }>(undefined)
  const cancel = () => {
    if (press.current) clearTimeout(press.current.timer)
    if (press.current && !press.current.fired) press.current = undefined
  }
  useEffect(() => {
    // A scroll (of the list or the page) gives the press up.
    const onScroll = () => cancel()
    window.addEventListener("scroll", onScroll, true)
    return () => window.removeEventListener("scroll", onScroll, true)
  }, [])
  if (!m) return children
  const touch = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") return
      const p = { x: e.clientX, y: e.clientY, fired: false, timer: 0 }
      p.timer = window.setTimeout(() => {
        p.fired = true
        setDrawer(true)
      }, PRESS_MS)
      press.current = p
    },
    onPointerMove: (e: React.PointerEvent) => {
      const p = press.current
      if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: (e: React.MouseEvent) => {
      if (press.current) e.preventDefault()
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (!press.current?.fired) return
      press.current = undefined
      e.preventDefault()
      e.stopPropagation()
    },
  }
  if (hover)
    return (
      <HoverCard openDelay={500} closeDelay={100}>
        <HoverCardTrigger asChild>{children}</HoverCardTrigger>
        <HoverCardContent side="right" align="start" className="w-80 p-3" data-artifact-hover>
          <Preview m={m} />
        </HoverCardContent>
      </HoverCard>
    )
  return (
    <>
      <Slot.Root {...touch} className="select-none [-webkit-touch-callout:none]">
        {children}
      </Slot.Root>
      <Drawer open={drawer} onOpenChange={(o) => (setDrawer(o), o || (press.current = undefined))}>
        <DrawerContent data-artifact-drawer>
          <DrawerTitle className="sr-only">{m.item.title}</DrawerTitle>
          <div className="px-4 pt-2">
            <Preview m={m} />
          </div>
          <DrawerFooter>
            <Button
              onClick={() => {
                setDrawer(false)
                openArtifact(m.item.id)
              }}
              data-artifact-drawer-open
            >
              Open
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </>
  )
}
