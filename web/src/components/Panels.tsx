// A thread's panels:
// live things the thread pinned above its own chat (panels.mjs; the artifact tool's panel action). An artifact at its
// newest version, a cel's terminal, or one of Log's views for this thread. Each folds to its title line; the fold is
// remembered per thread (useView). The user can unpin one here; the thread pins.
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react"
import { ChevronDown, ChevronRight, Maximize2, X } from "lucide-react"
import Markdown from "react-markdown"
import { viewerMarkdown } from "@/App"
import { openArtifact, useArtifacts } from "@/components/ArtifactCard"
import { embedFetch } from "@/lib/embed"
import { useView } from "@/lib/view"
import { cn } from "@/lib/utils"
import { openTodo, type Todo } from "@/components/TodoModal"

const WorkerCel = lazy(() => import("@/components/Sheet").then((m) => ({ default: m.WorkerCel })))
const Meaning = lazy(() => import("@/components/explorer/Meaning").then((m) => ({ default: m.Meaning })))

export type Panel = ({ kind: "artifact"; id: number } | { kind: "cel"; addr: string } | { kind: "view"; name: string }) & { title?: string; height?: number }
const keyOf = (p: Panel) => (p.kind === "artifact" ? `a:${p.id}` : p.kind === "cel" ? `c:${p.addr}` : `v:${p.name}`)

// ---- The store: per thread, fetched once, then kept by artifact:panels events ----
const byThread = new Map<number, Panel[]>()
const subs = new Set<() => void>()
const changed = () => subs.forEach((f) => f())
export function panelsEvent(ev: { thread: number; panels: Panel[] }) {
  byThread.set(ev.thread, ev.panels)
  changed()
}
const load = (thread: number) =>
  fetch(`/api/panels?thread=${thread}`)
    .then((r) => (r.ok ? r.json() : []))
    .then((p: Panel[]) => panelsEvent({ thread, panels: p }), () => {})
function usePanels(thread: number | undefined) {
  useEffect(() => void (thread && load(thread)), [thread])
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => (thread ? byThread.get(thread) : undefined),
  )
}
const unpin = (thread: number, p: Panel) =>
  fetch("/api/panels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thread, off: true, ...(p.kind === "artifact" ? { id: p.id } : p.kind === "cel" ? { cel: p.addr } : { view: p.name }) }) }).catch(() => {})

// The main chat's thread is the outermost room.
export function useRootId() {
  const { rooms } = useArtifacts()
  return rooms.find((r) => r.home == null)?.id
}

// todos: the open list, for the "now" view (the main chat has it from its stream).
export function Panels({ thread, className, todos }: { thread: number | undefined; className?: string; todos?: Todo[] }) {
  const panels = usePanels(thread)
  if (!thread || !panels?.length) return null
  return (
    <div className={cn("flex max-h-[45dvh] shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain border-b bg-muted/30 px-3 py-2", className)} data-panels={thread}>
      {panels.map((p) => (
        <One key={keyOf(p)} thread={thread} p={p} todos={todos} />
      ))}
    </div>
  )
}

function One({ thread, p, todos }: { thread: number; p: Panel; todos?: Todo[] }) {
  const { list } = useArtifacts()
  const item = p.kind === "artifact" ? list.find((i) => i.id === p.id) : undefined
  const [open, setOpen] = useView<boolean>(`panels.${thread}.${keyOf(p)}`, true)
  const title = p.title ?? (item?.title ?? (p.kind === "cel" ? `cel(${p.addr})` : p.kind === "view" ? ({ meaning: "Meaning", now: "Now" }[p.name] ?? p.name) : `artifact ${(p as { id: number }).id}`))
  return (
    <section className="shrink-0 overflow-hidden rounded-lg border bg-background" data-panel={keyOf(p)}>
      <div className="flex items-center gap-1 px-2 py-1 text-meta">
        <button className="flex min-w-0 flex-1 items-center gap-1 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="truncate font-medium">{title}</span>
        </button>
        {p.kind === "artifact" && (
          <button className="p-1 text-muted-foreground hover:text-foreground" aria-label="Open" onClick={() => openArtifact(p.id)}>
            <Maximize2 className="size-3.5" />
          </button>
        )}
        <button className="p-1 text-muted-foreground hover:text-foreground" aria-label="Unpin" onClick={() => unpin(thread, p)}>
          <X className="size-3.5" />
        </button>
      </div>
      {open && (
        <Suspense fallback={<div className="px-3 py-2 text-meta text-muted-foreground">Loading…</div>}>
          {p.kind === "artifact" ? (
            item ? <ArtifactBody id={p.id} version={item.version} type={item.type} height={p.height} /> : <div className="px-3 py-2 text-meta text-muted-foreground">Not on the list.</div>
          ) : p.kind === "cel" ? (
            <div className="border-t [&>div]:rounded-none [&>div]:border-0">
              <WorkerCel worker="" block={p.addr} />
            </div>
          ) : p.name === "meaning" ? (
            <div className="border-t px-3 py-2">
              <Meaning fixed={String(thread)} />
            </div>
          ) : p.name === "now" ? (
            <Now todos={todos} />
          ) : null}
        </Suspense>
      )}
    </section>
  )
}

function ArtifactBody({ id, version, type, height }: { id: number; version: number; type: string; height?: number }) {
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
  if (framed) return <iframe title={`artifact ${id}`} sandbox="allow-scripts" srcDoc={v} className="block w-full border-0 border-t bg-background" style={{ height: height ?? 200 }} />
  if (type === "code") return <pre className="overflow-x-auto border-t p-2.5 font-mono text-[11px] leading-snug">{v}</pre>
  return (
    <div className={cn("border-t px-3 py-2 text-sm", viewerMarkdown.className)} style={height ? { maxHeight: height, overflowY: "auto" } : undefined}>
      <Markdown components={viewerMarkdown.components} remarkPlugins={viewerMarkdown.plugins} rehypePlugins={viewerMarkdown.rehype} remarkRehypeOptions={viewerMarkdown.remarkRehype}>
        {v}
      </Markdown>
    </div>
  )
}

// Now: the open fronts, one line each. Gates first (the user's move, amber), then what is active, newest touched first.
function Now({ todos }: { todos?: Todo[] }) {
  if (!todos) return <div className="border-t px-3 py-2 text-meta text-muted-foreground">Only in the main chat.</div>
  const open = todos.filter((t) => t.status !== "done" && !t.someday && !t.parked && (t.gate || t.status === "active"))
  const rank = (t: Todo) => (t.gate ? 0 : t.who === "max" ? 1 : 2)
  open.sort((a, b) => rank(a) - rank(b) || (b.touched ?? 0) - (a.touched ?? 0))
  if (!open.length) return <div className="border-t px-3 py-2 text-meta text-muted-foreground">Nothing open.</div>
  return (
    <ul className="divide-y border-t text-meta">
      {open.map((t) => (
        <li key={t.id}>
          <button onClick={() => openTodo(t.id)} className="flex w-full items-baseline gap-2 px-3 py-1.5 text-left hover:bg-muted/50">
            <span className={cn("size-1.5 shrink-0 translate-y-[-1px] rounded-full", t.gate ? "bg-amber-500" : t.who === "max" ? "bg-amber-500/50" : "bg-brand")} />
            <span className="min-w-0 flex-1">
              <span className="text-foreground">{t.text}</span>
              {(t.gate || t.next) && <span className={cn("block truncate", t.gate ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")}>{t.gate ? `Your call: ${t.gate}` : t.next}</span>}
            </span>
            {t.due && <span className="shrink-0 tabular-nums text-muted-foreground">{t.due.slice(5)}</span>}
          </button>
        </li>
      ))}
    </ul>
  )
}
