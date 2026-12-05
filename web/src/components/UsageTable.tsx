// The Cost modal's Today tab opens on this: one row per provider/plan in use today (turns, tokens, dollars, quota), from
// GET /api/usage/quota?since=<local midnight> (quota.mjs). Anthropic's quota is its rate-limit headers (5h, 7d, overage);
// Gemini AI Pro's is the last 429 and its reset, or today's share of the week's tokens. Claude Code has no quota headers.
import { Num } from "@/components/Num"
import { useEffect, useState, type ReactNode } from "react"
import { tokens, usd } from "@/lib/cost"

type Parts = { input: number; cacheRead: number; cacheWrite: number; output: number }
type Row = { turns: number; tokens: Parts; usd: number; paidKeyEquivalentUsd?: number }
type Window = { utilization?: number; status?: string; resetsAt?: number }
type Quota = {
  at: number
  today?: { anthropic: Row; claudeCode: Row; agyPro: Row; agyKey: Row }
  anthropic: { windows?: Record<"5h" | "7d" | "overage", Window>; overageInUse?: boolean; representativeClaim?: string }
  agy: { lastExhaustion?: { plan: string; at: number; resetsAt?: number }; plans: { pro: Row } }
}

const clock = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
const stamp = (t: number) => {
  const d = new Date(t)
  const same = new Date().toDateString() === d.toDateString()
  return same ? clock(t) : `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${clock(t)}`
}
const pct = (n: number) => `${Math.round(n * 100)}%`
const sumTokens = (t: Parts) => t.input + t.cacheRead + t.cacheWrite + t.output

export const useQuota = (since: number, live: boolean) => {
  const [q, setQ] = useState<Quota | null>()
  useEffect(() => {
    let gone = false
    const load = () =>
      fetch(`/api/usage/quota?since=${since}`)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (v) => !gone && setQ(v),
          () => !gone && setQ(null),
        )
    setQ(undefined)
    load()
    const timer = live ? setInterval(load, 60_000) : undefined
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [since, live])
  return q
}

function anthropicQuota(q: Quota): ReactNode {
  const w = q.anthropic.windows
  if (!w) return "—"
  const now = q.at
  const five = w["5h"]
  const live5 = five?.utilization !== undefined && (five.resetsAt ?? 0) > now
  const lines: string[] = []
  if (live5) lines.push([`5h ${pct(five.utilization!)}`, q.anthropic.overageInUse && "overage on", five.resetsAt && `resets ${clock(five.resetsAt)}`].filter(Boolean).join(" · "))
  if (w["7d"]?.utilization !== undefined) lines.push(`7d ${pct(w["7d"].utilization!)}`)
  if (!lines.length) return "—"
  return lines.map((l) => <div key={l}>{l}</div>)
}

function proQuota(q: Quota, row: Row): ReactNode {
  const hit = q.agy.lastExhaustion
  if (hit?.plan === "pro" && (hit.resetsAt ?? 0) > q.at) return `cap hit · resets ${stamp(hit.resetsAt!)}`
  const week = sumTokens(q.agy.plans.pro.tokens)
  return week > 0 ? `${pct(sumTokens(row.tokens) / week)} of the week's tokens` : "—"
}

// view: the header's cost-today row (usage/views.sql). Its threads and claude_code are the dollars on the Anthropic
// lines, so they add up to the header by construction and open their rows; turns, tokens and quota stay from telemetry.
export function UsageTable({ day, isToday, view, dayName }: { day: number; isToday: boolean; view?: Record<string, number | null>; dayName?: string }) {
  const q = useQuota(day, isToday)
  if (!isToday || !q?.today) return null
  const t = q.today
  const rows: { name: string; row: Row; quota: ReactNode; equiv?: boolean; v?: number | null; q?: string }[] = [
    { name: "Anthropic (log threads)", row: t.anthropic, quota: anthropicQuota(q), v: view?.threads, q: "thread-cost" },
    { name: "Anthropic (Claude Code)", row: t.claudeCode, quota: "—", v: view?.claude_code, q: "cost-today" },
    { name: "Gemini AI Pro", row: t.agyPro, quota: proQuota(q, t.agyPro), equiv: true },
    { name: "Gemini key", row: t.agyKey, quota: "—" },
  ].filter((r) => r.row.turns > 0)
  if (!rows.length) return null
  return (
    <section className="flex flex-col text-xs tabular-nums" data-usage-table aria-label="Usage today by provider">
      <div className="hidden grid-cols-[minmax(0,1.3fr)_3rem_minmax(0,1.5fr)_6.5rem_minmax(0,1.6fr)] gap-x-3 border-b pb-1 text-meta tracking-wide text-muted-foreground uppercase sm:grid">
        <span>Provider</span>
        <span className="text-right">Turns</span>
        <span className="text-right">Tokens in / cache / out</span>
        <span className="text-right">Dollars</span>
        <span>Quota</span>
      </div>
      <ul className="flex flex-col divide-y">
        {rows.map(({ name, row, quota, equiv, v, q: qn }) => (
          <li key={name} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 py-2 sm:grid-cols-[minmax(0,1.3fr)_3rem_minmax(0,1.5fr)_6.5rem_minmax(0,1.6fr)] sm:items-baseline">
            <span className="font-medium sm:col-start-1 sm:row-start-1">{name}</span>
            <span className="text-right font-medium sm:col-start-4 sm:row-start-1">
              {view && qn ? (
                <Num q={qn} day={dayName}>
                  {usd(v ?? 0)}
                </Num>
              ) : (
                usd(row.usd)
              )}
              {equiv && row.paidKeyEquivalentUsd ? <span className="ml-1 font-normal text-muted-foreground">≈{usd(row.paidKeyEquivalentUsd)}</span> : null}
            </span>
            <span className="col-span-2 text-muted-foreground sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:text-right">
              {row.turns.toLocaleString()}
              <span className="sm:hidden"> turns</span>
            </span>
            <span className="col-span-2 text-muted-foreground sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:text-right">
              {tokens(row.tokens.input + row.tokens.cacheWrite)} in / {tokens(row.tokens.cacheRead)} cache / {tokens(row.tokens.output)} out
            </span>
            <span className="col-span-2 text-muted-foreground sm:col-span-1 sm:col-start-5 sm:row-start-1">{quota}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
