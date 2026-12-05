// The Memory modal (#memory): everything that can steer the Log, as one whole with one boundary (BRIEF-memory-modal.md).
// The outer region is what the Log knows; the inner one, drawn inside it, is what is in mind (inside the context
// window: it steers every reply). Each part is one row: what it is, how it crosses the boundary (always, by
// compaction, on demand) and its size. Driving is moving a part across, or changing it: Pin / Unpin a memory topic
// (POST /api/memory/pin), Edit it (MemoryTopic's Edit, POST /api/memory/topic: a new version by the user), Correct the
// context (a message to log). Recent changes, the newest memory rows, sit quietly at the bottom. Server: memory.mjs;
// topics are rows of log.sqlite's memory table (memtable.mjs), not files.
// Also here: the contact card's one-line Memory row (MemoryLine).
import { useCallback, useEffect, useState } from "react"
import Markdown from "react-markdown"
import { ArrowUp, Pin, PinOff } from "lucide-react"
import { toast } from "sonner"
import { Modal } from "@/components/Modal"
import type { MarkdownSetup } from "@/components/FileViewer"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { openFile } from "@/lib/files"
import { openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"
import { Skeleton } from "@/components/ui/skeleton"
import { Item } from "@/components/ui/item"
import { TopicView } from "@/components/MemoryTopic"

export type How = "always" | "compaction" | "on demand"
export type Part = {
  id: string
  label: string
  how: How
  tokens?: number
  path?: string
  at?: number | null
  group?: string
  desc?: string
  pinned?: boolean
  by?: string
  count?: number
  maxCount?: number
  mtime?: number | null
  sections?: string[]
}
export type MemoryData = {
  inMind: Part[]
  onDisk: Part[]
  commits: { at: number; subject: string; files: string[] }[]
  pinBudget: { used: number; cap: number; skipped: { path: string; tokens?: number; reason: string }[] }
}

// Topic groups by first path segment.
export const GROUPS = [
  ["me", "me"],
  ["goals", "goals"],
  ["projects", "projects"],
  ["interests", "interests"],
  ["decisions", "decisions · quotes"],
  ["rest", "the rest"],
] as const
export const HOW: Record<How, string> = { always: "always", compaction: "by compaction", "on demand": "on demand" }

export const sinceNow = (t: number) => {
  const s = (Date.now() - t) / 1000
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`
}
export const k = (t: number) => (t >= 1000 ? `${(t / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${t}`)
export const sizeOf = (p: Part) =>
  p.tokens !== undefined
    ? `~${k(p.tokens)} tokens`
    : p.id === "history"
      ? `${p.count?.toLocaleString()} entries`
      : p.count !== undefined
        ? `${p.count} ${p.label === "Briefs" ? "briefs" : "files"}`
        : ""
export const memoryFile = (p: Part) => p.id.startsWith("memory:")

export function useMemory() {
  const [data, setData] = useState<MemoryData | null>()
  const load = useCallback(
    () =>
      fetch("/api/memory")
        .then((r) => (r.ok ? r.json() : null))
        // A server from before the modal answers another shape: unreadable, not a crash.
        .then((d) => setData(Array.isArray(d?.inMind) ? d : null), () => setData(null)),
    [],
  )
  useEffect(() => void load(), [load])
  return [data, load] as const
}

// One part: label · how it crosses (muted) · size, and its Pin or Unpin. The row opens the part.
function Row({ part, note, onOpen, action }: { part: Part; note?: string; onOpen: () => void; action?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1" data-part={part.id}>
      <Item asChild className="-mx-1 min-h-9 w-auto min-w-0 flex-1 flex-col flex-nowrap items-stretch justify-center gap-0 rounded-md border-0 px-1 py-1 text-[length:inherit] leading-[inherit] transition-none hover:bg-muted sm:flex-row sm:items-center sm:gap-2">
      <button onClick={onOpen} title={part.path ?? part.label} className="text-left">
        <span className="min-w-0 truncate sm:flex-1">
          <span className="font-medium">{part.label}</span>
          {note ? (
            <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">{note}</span>
          ) : (
            part.desc && <span className="ml-2 hidden text-xs text-muted-foreground sm:inline">{part.desc}</span>
          )}
        </span>
        {/* A phone: how and size on a line of their own. */}
        <span className="truncate text-xs text-muted-foreground tabular-nums sm:hidden">
          {HOW[part.how]}
          {sizeOf(part) && ` · ${sizeOf(part)}`}
        </span>
        <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{HOW[part.how]}</span>
        <span className="hidden w-[5.5rem] shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:inline">{sizeOf(part)}</span>
      </button>
      </Item>
      {action ?? <span className="size-8 shrink-0" />}
    </div>
  )
}

export function PinButton({ path, pinned, busy, onPin }: { path: string; pinned: boolean; busy: boolean; onPin: (path: string, pinned: boolean) => void }) {
  const name = path.replace(/^memory:/, "")
  return (
    <Button
      variant="ghost"
      size="icon"
      disabled={busy}
      onClick={() => onPin(name, !pinned)}
      title={pinned ? `Unpin ${name}: log reads it only on demand` : `Pin ${name}: always in mind`}
      aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`}
      data-pin={pinned ? "unpin" : "pin"}
      className="size-8 shrink-0 rounded-full text-muted-foreground"
    >
      {pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
    </Button>
  )
}

const Label = ({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) => (
  <div className="flex items-baseline justify-between gap-2">
    <div className="text-meta font-medium tracking-wide text-muted-foreground uppercase">{children}</div>
    {right}
  </div>
)

function Whole({ data, busy, onPin, open }: { data: MemoryData; busy: boolean; onPin: (path: string, pinned: boolean) => void; open: (p: Part) => void }) {
  const skipped = new Map(data.pinBudget.skipped.map((s) => [`memory:${s.path}`, s.reason]))
  const files = data.onDisk.filter((p) => memoryFile(p) && !skipped.has(p.path!))
  const other = data.onDisk.filter((p) => !memoryFile(p))
  const pinnedNotLoaded = data.onDisk.filter((p) => memoryFile(p) && skipped.has(p.path!))
  const missing = data.pinBudget.skipped.filter((s) => s.reason === "missing")
  const { used, cap } = data.pinBudget
  return (
    <section data-region="whole" className="flex flex-col gap-3 rounded-2xl border p-3 sm:p-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-chat font-semibold tracking-tight">What the Log knows</h3>
        <p className="text-xs text-muted-foreground">Everything that can steer it. What is in mind steers every reply; the rest only when log reads it.</p>
      </div>

      <section data-region="in-mind" className="flex flex-col gap-1 rounded-xl border border-brand/30 bg-brand/[0.04] p-3 dark:bg-brand/[0.07]">
        <Label right={<span className="text-xs text-muted-foreground tabular-nums">{k(used)} of {k(cap)} tokens pinned</span>}>In mind</Label>
        <div className="flex flex-col text-note">
          {data.inMind.map((p) => (
            <Row key={p.id} part={p} onOpen={() => open(p)} action={p.pinned && p.path ? <PinButton path={p.path} pinned busy={busy} onPin={onPin} /> : undefined} />
          ))}
          {pinnedNotLoaded.map((p) => (
            <Row key={p.id} part={{ ...p, how: "on demand" }} note="pinned, not loaded: over the pin budget" onOpen={() => open(p)} action={<PinButton path={p.path!} pinned busy={busy} onPin={onPin} />} />
          ))}
          {missing.map((s) => (
            <Row key={s.path} part={{ id: `missing:${s.path}`, label: s.path, how: "always" }} note="pinned, but missing" onOpen={() => {}} action={<PinButton path={s.path} pinned busy={busy} onPin={onPin} />} />
          ))}
        </div>
      </section>

      <div className="flex flex-col gap-3 px-0.5">
        <Label>Known</Label>
        {GROUPS.map(([key, label]) => {
          const g = files.filter((f) => f.group === key)
          if (!g.length) return null
          return (
            <div key={key} className="flex flex-col text-note" data-group={key}>
              <div className="text-xs text-muted-foreground">memory · {label}</div>
              {g.map((p) => (
                <Row key={p.id} part={p} onOpen={() => open(p)} action={<PinButton path={p.path!} pinned={false} busy={busy} onPin={onPin} />} />
              ))}
            </div>
          )
        })}
        <div className="flex flex-col text-note" data-group="work">
          <div className="text-xs text-muted-foreground">history and work</div>
          {other.map((p) => (
            <Row key={p.id} part={p} onOpen={() => open(p)} />
          ))}
        </div>
      </div>
    </section>
  )
}

export function Changes({ commits, onOpen }: { commits: MemoryData["commits"]; onOpen?: (path: string) => void }) {
  if (!commits.length) return null
  return (
    <section className="flex flex-col gap-1 px-1">
      <Label>Recent changes</Label>
      {commits.map((c) => (
        <Item asChild key={c.at + c.subject} className="-mx-1 w-auto min-w-0 flex-nowrap items-baseline gap-2 rounded-md border-0 px-1 py-0.5 text-xs text-muted-foreground transition-none hover:bg-muted hover:text-foreground">
        <button
          onClick={() => c.files[0] && (c.files[0].startsWith("memory:") ? onOpen?.(c.files[0]) : openFile(c.files[0]))}
          title={c.files.map((f) => f.replace(/^memory:/, "")).join(", ")}
          data-use="Open changed topic"
          className="text-left"
        >
          <span className="w-16 shrink-0 tabular-nums">{sinceNow(c.at)}</span>
          <span className="min-w-0 flex-1 truncate">{c.subject}</span>
        </button>
        </Item>
      ))}
    </section>
  )
}

const PREFIX = "[memory] correct the context: "

export function SummaryView({ md, send }: { md: MarkdownSetup; send: (text: string) => Promise<unknown> }) {
  const [summary, setSummary] = useState<{ at: number | null; markdown: string } | null>()
  const [note, setNote] = useState("")
  const [sending, setSending] = useState(false)
  useEffect(() => {
    fetch("/api/memory/summary")
      .then((r) => (r.ok ? r.json() : null))
      .then(setSummary, () => setSummary(null))
  }, [])
  const correct = async () => {
    const text = note.trim()
    if (!text) return
    setSending(true)
    try {
      await send(PREFIX + text)
      setNote("")
      toast("Sent to log", { description: "log fixes the right memory topic, and pins it if the correction must hold." })
    } catch {
      toast.error("Not sent", { description: "Can't reach log." })
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="flex flex-col gap-4 p-4">
      <p className="text-xs text-muted-foreground">
        What stands in for the conversation before its last compaction{summary?.at ? `, written ${sinceNow(summary.at)}` : ""}: open todos and the user's own messages, verbatim; earlier history is verbatim and searchable. It is rebuilt at every
        compaction, so a correction belongs in a memory topic: log fixes the right one, and pins it if it must hold.
      </p>
      <div className="flex flex-col gap-2 rounded-xl border p-3" data-correct>
        <div className="text-note font-medium">Correct…</div>
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="What log has wrong, and what is true" className="min-h-20 text-base md:text-sm" />
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{PREFIX}…</span>
          <Button size="sm" disabled={!note.trim() || sending} onClick={correct}>
            <ArrowUp /> Send to log
          </Button>
        </div>
      </div>
      {summary === undefined ? (
        <Skeleton className="h-24 rounded-lg bg-muted/60" />
      ) : summary === null ? (
        <div className="text-note text-muted-foreground">No compaction yet.</div>
      ) : (
        <div className={cn(md.className, "max-w-none text-note")}>
          <Markdown components={md.components} remarkPlugins={md.plugins}>
            {summary.markdown}
          </Markdown>
        </div>
      )}
    </div>
  )
}

const code = "rounded-lg bg-black/5 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words dark:bg-white/5"

export function HistoryView({ part }: { part: Part }) {
  return (
    <div className="flex flex-col gap-3 p-4 text-note">
      <p>
        Every entry of the conversation, verbatim, in <span className="font-mono text-xs">~/.log/log.sqlite</span>: {part.count?.toLocaleString()} entries,{" "}
        {part.maxCount?.toLocaleString()} of them messages from the user. Only the recent conversation and the compaction text are in mind; log reads the rest
        here when it needs it.
      </p>
      <p className="text-muted-foreground">Read it read-only. Table entries, JSON in record; the user's messages are kind log.user, compactions pi.compaction.</p>
      <pre className={code}>{`sqlite3 -readonly ~/.log/log.sqlite \\
  "SELECT datetime(json_extract(record,'$.data.at')/1000,'unixepoch','localtime'),
          json_extract(record,'$.data.text')
   FROM entries WHERE json_extract(record,'$.kind')='log.user'
   ORDER BY id DESC LIMIT 20"`}</pre>
      <p className="text-muted-foreground">Or ask log: “what did I say about … last week?”</p>
    </div>
  )
}

export function PromptView({ part }: { part: Part }) {
  return (
    <div className="flex flex-col gap-3 p-4 text-note">
      <p>
        The system prompt log sends with every reply: about {k(part.tokens ?? 0)} tokens, without the pinned topics. Its sections, as last sent:{" "}
        {part.sections?.map((s, i) => (
          <span key={s}>
            {i > 0 && ", "}
            <span className="font-mono text-xs">{s}</span>
          </span>
        ))}
        .
      </p>
      <p className="text-muted-foreground">
        They are written in log.mjs (the rexcel extension's sections) and rendered before every model request; only a section that changed is sent again.
        Pinned memory topics are the section <span className="font-mono text-xs">pinned</span>.
      </p>
      <Button variant="outline" size="sm" className="w-fit" onClick={() => openFile("~/Code/log/log.mjs")}>
        Open log.mjs
      </Button>
    </div>
  )
}

export function MemoryModal({ md, send, onClose }: { md: MarkdownSetup; send: (text: string) => Promise<unknown>; onClose: () => void }) {
  const [data, load] = useMemory()
  const [view, setView] = useState<Part>()
  const [busy, setBusy] = useState(false)
  const onPin = async (path: string, pinned: boolean) => {
    setBusy(true)
    const r = await fetch("/api/memory/pin", { method: "POST", body: JSON.stringify({ path, pinned }), headers: { "content-type": "application/json" } }).catch(() => undefined)
    if (!r?.ok) toast.error(pinned ? "Not pinned" : "Not unpinned", { description: r ? await r.text() : "Can't reach log." })
    await load()
    setBusy(false)
  }
  const open = (p: Part) => (p.id === "summary" || p.id === "history" || p.id === "prompt" || memoryFile(p) ? setView(p) : p.path && openFile(p.path))
  const openTopic = (path: string) => setView({ id: path, label: path.replace(/^memory:/, ""), how: "on demand", path })
  const title = view ? view.label : "Memory"
  return (
    <Modal title={title} sub={view ? undefined : "What the Log knows, and what it has in mind"} lesson="memory" back={view ? () => setView(undefined) : undefined} onClose={onClose} data-modal="memory">
      {view?.id === "summary" ? (
        <SummaryView md={md} send={send} />
      ) : view?.id === "history" ? (
        <HistoryView part={view} />
      ) : view?.id === "prompt" ? (
        <PromptView part={view} />
      ) : view && memoryFile(view) ? (
        <TopicView topic={view.label} md={md} onSaved={load} />
      ) : data === undefined ? (
        <Skeleton className="m-4 h-64 rounded-2xl bg-muted/60" />
      ) : data === null ? (
        <div className="p-4 text-note text-muted-foreground">Memory isn't readable right now.</div>
      ) : (
        <div className="flex flex-col gap-5 p-3 sm:p-4">
          <Whole data={data} busy={busy} onPin={onPin} open={open} />
          <Changes commits={data.commits} onOpen={openTopic} />
        </div>
      )}
    </Modal>
  )
}

// The contact card's Memory line: "N topics · M pinned · compacted 2h ago", opening #memory.
export function MemoryLine({ onOpen }: { onOpen: () => void }) {
  const [data] = useMemory()
  if (data === undefined) return <Skeleton className="h-5 rounded bg-muted/60" />
  if (data === null) return <div className="text-note text-muted-foreground">Memory isn't readable right now.</div>
  const pinned = data.inMind.filter((p) => p.pinned).length + data.pinBudget.skipped.length
  const files = data.inMind.filter((p) => p.pinned).length + data.onDisk.filter(memoryFile).length
  const summary = data.inMind.find((p) => p.id === "summary")
  return (
    <Item asChild className="-mx-1 w-auto min-w-0 flex-nowrap items-baseline gap-1 rounded-md border-0 px-1 py-0 text-note leading-[inherit] text-muted-foreground transition-none hover:bg-muted">
    <button
      onClick={() => {
        onOpen()
        openModal({ kind: "memory" })
      }}
      data-memory-line
      data-use="Open memory"
      className="text-left"
    >
      <span className="truncate">
        <span className="font-medium text-foreground tabular-nums underline decoration-muted-foreground/40 underline-offset-2">{files} topics</span> · {pinned} pinned
        {summary?.at ? ` · compacted ${sinceNow(summary.at)}` : ""}
      </span>
    </button>
    </Item>
  )
}
