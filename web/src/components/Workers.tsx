// The Usage modal's Workers view: every job Rexcel ran for log (one job record each, jobs.mjs), over time, so the user can
// compare worker systems by spend, tokens and how often they succeed. One compact table: a line per model on top
// (jobs, how many ended well, median wall time, tokens and cost per job), then each job, newest first, by day.
//
// Data: GET /api/jobs (newest first). A job's tokens and cost come from the Claude Code session it ran in; the dot
// says how sure that join is (filled: the cel's block and the job's message both in the session; half: one of them;
// hollow: time and folder only, or no session found). Shell formulas have no model and no tokens.
import { useEffect, useMemo, useState } from "react"
import { usd } from "@/lib/cost"
import { cn } from "@/lib/utils"
import { Skeleton } from "@/components/ui/skeleton"
import { Checkbox } from "@/components/ui/checkbox"

type Usage = { calls: number; tokens: number; cost: number; unpriced: number; confidence: "high" | "medium" | "low" | "none"; why: string; sessions?: string[] }
export type Job = {
  id: string
  name: string
  kind: "agent" | "shell"
  addr: string
  todo?: string
  brief?: string
  formula: string
  model?: string
  set?: number
  start?: number
  end?: number
  wall?: number
  outcome: string
  result?: string
  verdict?: { outcome: string; result: string; at: number; job: string }
  retries?: number
  closed?: number
  usage?: Usage
  backfilled?: string
}

const OK = new Set(["DONE", "VERIFIED"])
const FAIL = new Set(["FAILED", "lease expired", "exited", "closed"])
const tokens = (n?: number) => (n === undefined ? "–" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
const dur = (ms?: number) => {
  if (ms === undefined) return "–"
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`
}
const median = (xs: number[]) => {
  if (!xs.length) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}
const model = (j: Job) => (j.kind === "shell" ? "shell" : (j.model ?? "unknown").replace(/^[^/]+\//, "").replace(/^claude-/, ""))
const at = (j: Job) => j.start ?? j.set ?? 0
const fmtDay = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
const fmtTime = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

export const useJobs = () => {
  const [jobs, setJobs] = useState<Job[] | null>()
  useEffect(() => {
    let gone = false
    const load = () =>
      fetch("/api/jobs")
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (v) => !gone && setJobs(v?.jobs ?? null),
          () => !gone && setJobs(null),
        )
    load()
    const timer = setInterval(load, 30_000)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [])
  return jobs
}

// How sure the token join is, as a dot.
function Sure({ u }: { u?: Usage }) {
  const c = u?.confidence ?? "none"
  return (
    <span
      title={u ? `${c}: ${u.why}` : "no tokens: a shell formula, or not joined yet"}
      aria-label={`join ${c}`}
      className={cn(
        "inline-block size-2 shrink-0 rounded-full border border-foreground/60",
        c === "high" && "bg-foreground/60",
        c === "medium" && "bg-gradient-to-r from-foreground/60 from-50% to-transparent to-50%",
      )}
    />
  )
}

function Outcome({ j }: { j: Job }) {
  const v = j.verdict?.outcome
  const o = j.outcome === "VERIFIED" ? "VERIFIED" : j.outcome
  return (
    <span className={cn("whitespace-nowrap", OK.has(o) ? "text-emerald-700 dark:text-emerald-400" : FAIL.has(o) ? "text-destructive" : "text-muted-foreground")}>
      {o === "lease expired" ? "lease" : o.toLowerCase()}
      {v === "FAILED" && <span className="text-destructive"> · check failed</span>}
      {!!j.retries && <span className="text-muted-foreground"> · retry {j.retries}</span>}
    </span>
  )
}

const head = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground"

export function Workers() {
  const jobs = useJobs()
  const [shell, setShell] = useState(false)
  const shown = useMemo(() => (jobs ?? []).filter((j) => shell || j.kind === "agent"), [jobs, shell])
  const models = useMemo(() => {
    const by = new Map<string, Job[]>()
    for (const j of shown) by.set(model(j), [...(by.get(model(j)) ?? []), j])
    return [...by].map(([name, js]) => {
      const ended = js.filter((j) => OK.has(j.outcome) || FAIL.has(j.outcome))
      const priced = js.filter((j) => j.usage && j.usage.confidence !== "none")
      const cost = priced.reduce((n, j) => n + (j.usage?.cost ?? 0), 0)
      return {
        name,
        n: js.length,
        ok: ended.filter((j) => OK.has(j.outcome)).length,
        ended: ended.length,
        wall: median(js.map((j) => j.wall).filter((w): w is number => w !== undefined)),
        tokens: priced.length ? priced.reduce((n, j) => n + (j.usage?.tokens ?? 0), 0) / priced.length : undefined,
        cost: priced.length ? cost / priced.length : undefined,
        total: cost,
      }
    }).sort((a, b) => b.n - a.n)
  }, [shown])
  const days = useMemo(() => {
    const out: { day: string; jobs: Job[]; cost: number }[] = []
    for (const j of shown) {
      const d = fmtDay(at(j))
      if (out.at(-1)?.day !== d) out.push({ day: d, jobs: [], cost: 0 })
      out.at(-1)!.jobs.push(j)
      out.at(-1)!.cost += j.usage?.cost ?? 0
    }
    return out
  }, [shown])

  if (jobs === null) return <div className="text-sm text-muted-foreground">Couldn't load the workers.</div>
  if (!jobs) return <Skeleton className="h-60 rounded-xl bg-muted/60" />

  return (
    <div className="flex flex-col gap-5 text-sm" data-workers>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="max-w-prose text-muted-foreground">
          Each worker log ran, from its record. Tokens and cost come from the worker's Claude Code session; the dot is how sure that match is.
        </p>
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <Checkbox checked={shell} onCheckedChange={(v) => setShell(v === true)} />
          Shell formulas
        </label>
      </div>

      {!shown.length ? (
        <div className="text-muted-foreground">No workers yet. A record is written for each formula a cel runs.</div>
      ) : (
        <>
          {/* By model: the comparison. */}
          <table className="w-full table-fixed border-collapse tabular-nums" data-workers-models>
            <thead>
              <tr className="border-b">
                <th className={cn(head, "w-[34%] py-1.5 text-left sm:w-auto")}>Model</th>
                <th className={cn(head, "py-1.5 text-right")}>Workers</th>
                <th className={cn(head, "py-1.5 text-right")}>Ended well</th>
                <th className={cn(head, "hidden py-1.5 text-right sm:table-cell")}>Median wall</th>
                <th className={cn(head, "hidden py-1.5 text-right sm:table-cell")}>Tokens each</th>
                <th className={cn(head, "py-1.5 text-right")}>$ each</th>
                <th className={cn(head, "hidden py-1.5 text-right sm:table-cell")}>Total</th>
              </tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.name} className="border-b border-border/50 last:border-0">
                  <td className="truncate py-1.5 font-medium">{m.name}</td>
                  <td className="py-1.5 text-right">{m.n}</td>
                  <td className="py-1.5 text-right">{m.ended ? `${m.ok}/${m.ended}` : "–"}</td>
                  <td className="hidden py-1.5 text-right sm:table-cell">{dur(m.wall)}</td>
                  <td className="hidden py-1.5 text-right sm:table-cell">{tokens(m.tokens)}</td>
                  <td className="py-1.5 text-right">{m.cost === undefined ? "–" : usd(m.cost)}</td>
                  <td className="hidden py-1.5 text-right sm:table-cell">{usd(m.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Each job, newest first, by day. */}
          <div className="flex flex-col" data-workers-jobs>
            <div className={cn(head, "hidden grid-cols-[4.5rem_minmax(0,1fr)_7.5rem_7rem_3.5rem_3.5rem_4rem_1rem] gap-x-3 border-b py-1.5 sm:grid")}>
              <span>Started</span>
              <span>Worker</span>
              <span>Model</span>
              <span>Outcome</span>
              <span className="text-right">Wall</span>
              <span className="text-right">Tokens</span>
              <span className="text-right">Cost</span>
              <span />
            </div>
            {days.map((d) => (
              <div key={d.day} className="flex flex-col">
                <div className="flex items-baseline justify-between border-b border-border/50 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                  <span>{d.day}</span>
                  <span className="tabular-nums">{usd(d.cost)}</span>
                </div>
                {d.jobs.map((j) => (
                  <div
                    key={j.id}
                    data-job={j.id}
                    title={[j.formula, j.result, j.verdict && `${j.verdict.outcome} by checker: ${j.verdict.result}`].filter(Boolean).join("\n")}
                    className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-border/40 py-1.5 tabular-nums last:border-0 sm:grid-cols-[4.5rem_minmax(0,1fr)_7.5rem_7rem_3.5rem_3.5rem_4rem_1rem] sm:items-baseline"
                  >
                    <span className="hidden text-muted-foreground sm:inline">{at(j) ? fmtTime(at(j)) : "–"}</span>
                    <span className="min-w-0 truncate">
                      <span className="font-medium">{j.name.replace(/^BRIEF-/, "")}</span>
                      <span className="text-muted-foreground"> · cel({j.addr})</span>
                    </span>
                    <span className="hidden truncate text-muted-foreground sm:inline">{model(j)}</span>
                    <span className="hidden sm:inline">
                      <Outcome j={j} />
                    </span>
                    <span className="hidden text-right sm:inline">{dur(j.wall)}</span>
                    <span className="hidden text-right sm:inline">{tokens(j.usage?.tokens)}</span>
                    <span className="text-right sm:text-right">{j.usage && j.usage.confidence !== "none" ? usd(j.usage.cost) : "–"}</span>
                    <span className="hidden items-center justify-end sm:flex">
                      <Sure u={j.usage} />
                    </span>
                    {/* Phone: the rest on a second line. */}
                    <span className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground sm:hidden">
                      <span>{at(j) ? fmtTime(at(j)) : "–"}</span>
                      <span>{model(j)}</span>
                      <Outcome j={j} />
                      <span>{dur(j.wall)}</span>
                      <span>{tokens(j.usage?.tokens)} tok</span>
                      <Sure u={j.usage} />
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
