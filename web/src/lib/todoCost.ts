// What a todo has cost, for its ! on a row ($100+) and its own window (web/UI.md §Rules 7; briefs/BRIEF-todo-cost.md).
// Source: the Usage thread's GET /api/cost/items, whose todos[id] already holds the todo's jobs and its parts', each
// once (cost-items.mjs), so nothing is added up here. A todo's window asks ?explain=1&id=<id>&kind=todo for the jobs
// behind its number. An older server (no route, or the page itself) leaves costs empty: no pills, no section.
import { useEffect, useState, useSyncExternalStore } from "react"

type Costs = Record<string, number>
let costs: Costs = {}
let fetched = 0
const subs = new Set<() => void>()
const json = (r: Response) => (r.ok && r.headers.get("content-type")?.includes("json") ? r.json() : undefined)
const refresh = () => {
  if (Date.now() - fetched < 60_000) return
  fetched = Date.now()
  fetch("/api/cost/items")
    .then(json)
    .then((d) => {
      if (!d?.todos || typeof d.todos !== "object") return
      costs = d.todos
      subs.forEach((f) => f())
    })
    .catch(() => {})
}
const subscribe = (f: () => void) => {
  subs.add(f)
  const t = setInterval(refresh, 60_000)
  return () => {
    subs.delete(f)
    clearInterval(t)
  }
}

// Every todo's cost in dollars ({ id: usd }), refreshed once a minute while something reads it.
export function useTodoCosts(): Costs {
  useEffect(refresh, [])
  return useSyncExternalStore(subscribe, () => costs)
}

// One job behind a todo's cost: its cel, its brief's name, its dollars.
export type CostJob = { id: string; cel?: string; name?: string; brief?: string; usd: number }
// The jobs behind one todo's cost, biggest first (refetched when its total moves).
export function useTodoCostJobs(id: string, usd?: number): CostJob[] | undefined {
  const [jobs, setJobs] = useState<CostJob[]>()
  useEffect(() => {
    if (!usd) return
    let alive = true
    fetch(`/api/cost/items?explain=1&kind=todo&id=${encodeURIComponent(id)}`)
      .then(json)
      .then((d) => {
        if (!alive || !Array.isArray(d?.parts)) return
        setJobs((d.parts as (CostJob & { kind: string })[]).filter((p) => p.kind === "job" && p.usd > 0).sort((a, b) => b.usd - a.usd))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [id, usd])
  return jobs
}
