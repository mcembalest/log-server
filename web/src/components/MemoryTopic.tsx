// One memory topic (a row of log.sqlite's `memory` table, memtable.mjs; BRIEF-memory-rows.md), opened from the Memory
// window: its live text, who wrote it and when, and Edit. The user's save is a new version written by "max" (POST
// /api/memory/topic, memory.mjs), refused (409) if the topic moved on since they opened it; base is the version they read.
import { useCallback, useEffect, useState } from "react"
import Markdown from "react-markdown"
import { Pencil } from "lucide-react"
import { toast } from "sonner"
import type { MarkdownSetup } from "@/components/FileViewer"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

export type Topic = { topic: string; text: string; version: number; at: number; by: string; cites: number[] }

// "memory:me/x" → "me/x"; undefined for anything else.
export const topicOf = (path?: string) => (path?.startsWith("memory:") ? path.slice("memory:".length) : undefined)

const who = (by: string) => (by === "max" ? "User" : by === "import" ? "the import" : /^\d+$/.test(by) ? `thread ${by}` : by)
const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

export function useTopic(topic: string) {
  const [t, setT] = useState<Topic | null>()
  const load = useCallback(
    () =>
      fetch(`/api/memory/topic?topic=${encodeURIComponent(topic)}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then(setT, () => setT(null)),
    [topic],
  )
  useEffect(() => void load(), [load])
  return [t, load] as const
}

export function TopicView({ topic, md, onSaved }: { topic: string; md: MarkdownSetup; onSaved?: () => void }) {
  const [t, load] = useTopic(topic)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState("")
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(false)
  const edit = () => {
    if (!t) return
    setText(t.text)
    setConflict(false)
    setEditing(true)
  }
  const save = async () => {
    if (!t) return
    setSaving(true)
    const r = await fetch("/api/memory/topic", { method: "POST", body: JSON.stringify({ topic, text, base: t.version }), headers: { "content-type": "application/json" } }).catch(() => undefined)
    setSaving(false)
    if (r?.status === 409) return setConflict(true)
    if (!r?.ok) return void toast.error("Not saved", { description: r ? await r.text() : "Can't reach log." })
    toast("Saved", { description: `A new version of ${topic}, by you` })
    setEditing(false)
    await load()
    onSaved?.()
  }
  if (t === undefined) return <Skeleton className="m-4 h-48 rounded-xl bg-muted/60" />
  if (t === null) return <div className="p-4 text-note text-muted-foreground">No topic {topic}.</div>
  if (editing) {
    const changed = text !== t.text
    return (
      <div className="flex min-h-full flex-col gap-2 p-3 sm:p-4" data-memory-editor>
        {conflict && (
          <div className="rounded-lg border border-amber-500/40 px-3 py-2 text-note">
            This topic changed since you opened it (log may have written it). Copy your text, then Cancel to read the new version.
          </div>
        )}
        <Textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck className="min-h-[60dvh] flex-1 resize-none font-mono text-base leading-relaxed md:text-sm" />
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted-foreground">{changed ? "Unsaved changes" : "No changes"}</span>
          <Button size="sm" variant="outline" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!changed || saving || conflict} onClick={save} data-save-topic>
            Save
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3 p-4" data-topic={topic}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          Version {t.version} · {when(t.at)} by {who(t.by)}
          {t.cites.length > 0 && ` · cites ${t.cites.map((c) => `e${c}`).join(" ")}`}
        </span>
        <Button variant="outline" size="sm" onClick={edit} data-edit-memory>
          <Pencil /> Edit
        </Button>
      </div>
      <div className={cn(md.className, "max-w-none text-note")}>
        <Markdown components={md.components} remarkPlugins={md.plugins}>
          {t.text.replace(/^---\n[\s\S]*?\n---\n/, "")}
        </Markdown>
      </div>
    </div>
  )
}
