// QuickJump (Cmd+K / top-bar search button): instant unified jump across Log's systems, live Rexcel cels + listening
// TCP ports, ~/Ref files, artifacts/rooms, and open todos. Inspired by pi-roam's unified switcher; zero extra deps.
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { CheckSquare, Compass, Layers, Search, Terminal, X } from "lucide-react"
import { ArtifactIcon, DiskFileIcon, RoomIcon } from "@/components/FileIcon"
import { useArtifactCatalog, type ArtifactType } from "@/components/ArtifactCard"
import { LIBRARY, openModal, type Modal } from "@/lib/modals"
import { Button } from "@/components/ui/button"
import type { Todo } from "@/components/TodoModal"
import { cn } from "@/lib/utils"

type DirEntry = { name: string; dir?: boolean }
type SheetCelLite = { label?: string; state?: string; title?: string; job?: { title?: string; todo?: string }; ports?: number[]; proc?: string }

type Entry = {
  id: string
  group: "Systems" | "Cels" | "Library" | "Artifacts" | "Todos"
  title: string
  hint?: string
  modal: Modal
}

const SYSTEM_ENTRIES: Entry[] = [
  { id: "sys:topos", group: "Systems", title: "Topos · Sheaf", hint: "Live thread-map, stalks, workers & Ω truth", modal: { kind: "topos", tab: "sheaf" } },
  { id: "sys:artifacts", group: "Systems", title: "Topos · Files", hint: "Browse all rooms and artifacts", modal: { kind: "topos", tab: "files" } },
  { id: "sys:explorer", group: "Systems", title: "Topos · Explorer", hint: "Universe, Threads, Almanac & Tape", modal: { kind: "topos", tab: "explorer" } },
  { id: "sys:todos", group: "Systems", title: "Todos", hint: "Open list & gates waiting on you", modal: { kind: "todos" } },
  { id: "sys:library", group: "Systems", title: "Library", hint: "Papers, books & long-term files", modal: { kind: "file", path: LIBRARY } },
  { id: "sys:settings", group: "Systems", title: "System · Settings", hint: "Config, schedules, plugins & server", modal: { kind: "system", tab: "settings" } },
  { id: "sys:memory", group: "Systems", title: "System · Memory & Context", hint: "Pinned topics & global context", modal: { kind: "system", tab: "memory" } },
  { id: "sys:workers", group: "Systems", title: "System · Workers", hint: "Rexcel cels & background runs", modal: { kind: "system", tab: "workers" } },
  { id: "sys:design", group: "Systems", title: "System · Design Kit", hint: "Tokens, primitives & thread wardrobe", modal: { kind: "system", tab: "design" } },
  { id: "sys:usage", group: "Systems", title: "Usage & Plans", hint: "Cost, allocation & billing clarity", modal: { kind: "cost" } },
  { id: "sys:secrets", group: "Systems", title: "Secrets", hint: "Keychain list", modal: { kind: "secrets" } },
]

export function QuickJump({ todos }: { todos: Todo[] }) {
  const { list: artifacts, rooms } = useArtifactCatalog()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")
  const [idx, setIdx] = useState(0)
  const [cels, setCels] = useState<[string, SheetCelLite][]>([])
  const [refFiles, setRefFiles] = useState<DirEntry[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setOpen((v) => !v)
      } else if (e.key === "Escape") {
        setOpen(false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  useEffect(() => {
    if (!open) return
    setQ("")
    setIdx(0)
    setTimeout(() => inputRef.current?.focus(), 10)
    fetch("/api/sheet")
      .then((r) => (r.ok ? r.json() : undefined))
      .then((s) => {
        if (s?.cels && typeof s.cels === "object") setCels(Object.entries(s.cels as Record<string, SheetCelLite>))
      })
      .catch(() => {})
    fetch(`/api/dir?path=${encodeURIComponent(LIBRARY)}`)
      .then((r) => (r.ok ? r.json() : undefined))
      .then((d) => Array.isArray(d?.entries) && setRefFiles(d.entries))
      .catch(() => {})
  }, [open])

  const items = useMemo<Entry[]>(() => {
    const celEntries: Entry[] = cels.slice(0, 30).map(([addr, c]) => {
      const ports = c.ports?.length ? ` · :${c.ports.join(" :")}` : ""
      const label = c.job?.title || c.title || c.proc || "shell"
      return {
        id: `cel:${addr}`,
        group: "Cels",
        title: `cel ${addr} · ${label.slice(0, 56)}`,
        hint: `${c.state || "idle"}${ports}`,
        modal: { kind: "sheet", cel: { label: addr } },
      }
    })
    const refEntries: Entry[] = refFiles.slice(0, 40).map((f) => ({
      id: `ref:${f.name}`,
      group: "Library",
      title: f.name,
      hint: f.dir ? "Library folder" : "Library file",
      modal: { kind: "file", path: `${LIBRARY}/${f.name}` },
    }))
    const todoEntries: Entry[] = todos
      .filter((t) => t.status !== "done")
      .slice(0, 40)
      .map((t) => ({
        id: `todo:${t.id}`,
        group: "Todos",
        title: t.text,
        hint: t.gate ? `gate · ${t.id}` : `${t.status} · ${t.id}`,
        modal: { kind: "todo", id: t.id },
      }))
    const roomEntries: Entry[] = rooms
      .filter((r) => r.home != null)
      .slice(0, 60)
      .map((r) => ({
        id: `room:${r.id}`,
        group: "Artifacts",
        title: r.title || `Folder ${r.id}`,
        hint: `folder · #${r.id}`,
        modal: { kind: "artifact", id: r.id },
      }))
    const artEntries: Entry[] = artifacts.slice(0, 120).map((a) => ({
      id: `art:${a.id}`,
      group: "Artifacts",
      title: a.title || `Artifact ${a.id}`,
      hint: `${a.type || "doc"} · #${a.id}`,
      modal: { kind: "artifact", id: a.id },
    }))
    const all = [...SYSTEM_ENTRIES, ...celEntries, ...refEntries, ...todoEntries, ...roomEntries, ...artEntries]
    const needle = q.trim().toLowerCase()
    if (!needle) return [...SYSTEM_ENTRIES, ...celEntries.slice(0, 4), ...refEntries.slice(0, 4), ...todoEntries.slice(0, 5), ...roomEntries.slice(0, 3), ...artEntries.slice(0, 6)]
    const terms = needle.split(/\s+/)
    return all
      .filter((e) => {
        const hay = `${e.title} ${e.hint ?? ""} ${e.group}`.toLowerCase()
        return terms.every((t) => hay.includes(t))
      })
      .slice(0, 26)
  }, [q, todos, artifacts, cels, refFiles])

  useEffect(() => {
    setIdx(0)
  }, [q])

  const pick = (entry?: Entry) => {
    if (!entry) return
    setOpen(false)
    openModal(entry.modal)
  }

  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => setOpen(true)}
        aria-label="Quick jump (Cmd+K)"
        title="Quick jump (⌘K)"
        className="text-muted-foreground hover:text-foreground"
      >
        <Search className="size-4" />
      </Button>
      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-3 pt-[12vh] backdrop-blur-xs"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setOpen(false)
            }}
          >
            <div className="flex max-h-[70vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border bg-background shadow-2xl">
              <div className="flex items-center gap-2 border-b px-3 py-2.5">
                <Search className="size-4 shrink-0 text-muted-foreground" />
                <input
                  ref={inputRef}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault()
                      setIdx((i) => Math.min(items.length - 1, i + 1))
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault()
                      setIdx((i) => Math.max(0, i - 1))
                    } else if (e.key === "Enter") {
                      e.preventDefault()
                      pick(items[idx])
                    }
                  }}
                  placeholder="Jump to system, cel/:port, Library file, artifact, or todo…"
                  className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                />
                <button type="button" onClick={() => setOpen(false)} className="rounded p-1 text-muted-foreground hover:bg-muted">
                  <X className="size-4" />
                </button>
              </div>
              <div className="overflow-y-auto p-1.5">
                {items.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">No matches</div>
                ) : (
                  items.map((item, i) => {
                    const icon =
                      item.group === "Cels" ? (
                        <Terminal className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : item.group === "Library" ? (
                        <DiskFileIcon name={item.title} dir={item.hint === "folder"} />
                      ) : item.group === "Todos" ? (
                        <CheckSquare className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                      ) : item.group === "Artifacts" ? (
                        item.hint?.startsWith("room") ? (
                          <RoomIcon archive={item.title === "Archive"} />
                        ) : (
                          <ArtifactIcon type={(item.hint as ArtifactType) || "markdown"} />
                        )
                      ) : item.id === "sys:workers" ? (
                        <Terminal className="size-4 shrink-0 text-muted-foreground" />
                      ) : item.id === "sys:explorer" ? (
                        <Compass className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <Layers className="size-4 shrink-0 text-muted-foreground" />
                      )
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setIdx(i)}
                        onClick={() => pick(item)}
                        className={cn(
                          "flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                          i === idx ? "bg-muted text-foreground" : "text-foreground/85 hover:bg-muted/60",
                        )}
                      >
                        {icon}
                        <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                        {item.hint && <span className="shrink-0 truncate text-[11px] text-muted-foreground max-w-44">{item.hint}</span>}
                      </button>
                    )
                  })
                )}
              </div>
              <div className="hidden items-center justify-between border-t px-3 py-1.5 text-[11px] text-muted-foreground sm:flex">
                <span>↑↓ move · ↵ open · esc close</span>
                <span>⌘K</span>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
