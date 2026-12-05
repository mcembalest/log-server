// The holdup line: one shared draw of what a todo is waiting on (web/src/lib/holdup.ts words it from the server's
// records). Used by the Todos list rows, the single-todo modal's Now, and Workers' By todo headers. useTodosLive is the
// one poll of GET /api/todos they share.
import { lazy, Suspense, useEffect, useState } from "react"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { formatHoldup, type HoldupTodo, type HoldupTone, type Live } from "@/lib/holdup"
import { openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"

const WorkerCel = lazy(() => import("@/components/Sheet").then((m) => ({ default: m.WorkerCel })))

// Each open item's live record, from GET /api/todos (todos.mjs liveLines). An older server answers that path with the
// page itself, so anything that isn't the JSON leaves the lines out. Refetched when `key` changes, and every 30s.
export function useTodosLive(key = "") {
  const [live, setLive] = useState<Record<string, Live>>({})
  useEffect(() => {
    let alive = true
    const load = () =>
      fetch("/api/todos")
        .then((r) => (r.ok && r.headers.get("content-type")?.includes("json") ? r.json() : undefined))
        .then((d) => alive && d?.live && setLive(d.live))
        .catch(() => {})
    load()
    const t = setInterval(load, 30000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [key])
  return live
}

// Destructive red is for real failure only; amber is a move that is the user's or a worker stuck.
const TONE: Record<HoldupTone, string> = {
  brand: "text-foreground",
  amber: "text-amber-700 dark:text-amber-400",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
}

export function HoldupLine({ live, todo, now, variant, className }: { live?: Live; todo?: HoldupTodo; now: number; variant: "row" | "modal" | "sheet"; className?: string }) {
  const m = formatHoldup(live, todo, now, variant)
  if (!m) return null
  const cel = m.cel ? <span className="text-brand-text">cel({m.cel})</span> : null
  const open = (e: { stopPropagation: () => void }) => {
    e.stopPropagation()
    openModal({ kind: "todo", id: m.waits! })
  }
  return (
    <span data-live={m.state} className={cn("text-note", m.state === "plan" ? "line-clamp-2" : "", "text-muted-foreground", className)}>
      <span className={TONE[m.tone]}>{m.label}</span>
      {m.waits && (
        <>
          {" "}
          {variant === "sheet" ? (
            <span className="font-mono text-meta">{m.waits}</span>
          ) : (
            <span role="link" tabIndex={0} data-waits={m.waits} onClick={open} onKeyDown={(e) => e.key === "Enter" && open(e)} className="font-mono text-meta text-brand-text hover:underline">
              {m.waits}
            </span>
          )}
        </>
      )}
      {cel && (
        <>
          {" · "}
          {m.block && variant !== "sheet" ? (
            <HoverCard openDelay={400} closeDelay={100}>
              <HoverCardTrigger asChild>{cel}</HoverCardTrigger>
              <HoverCardContent side="right" align="start" className="w-[28rem] max-w-[90vw] p-2" data-cel-hover>
                <Suspense fallback={null}>
                  <WorkerCel worker={live?.doing ?? ""} block={m.block} />
                </Suspense>
              </HoverCardContent>
            </HoverCard>
          ) : (
            cel
          )}
        </>
      )}
      {m.parts.map((p, i) => (
        <span key={i}>{` · ${p}`}</span>
      ))}
    </span>
  )
}
