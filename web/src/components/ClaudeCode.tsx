// Claude Code on this machine: every Claude Code session (the user's own and the workers'), read
// from ~/.claude/projects by claudecode.mjs and priced with the same published table (GET /api/cost/daily, claudeCode).
// A sentence and one compact table by source (costhistory.mjs sourceOf): Rexcel workers (each job, or the brief a
// session's prompts named) and Other sessions (by the folder each started in). Part of the overall cost (lib/cost overall). And the line that
// checks log's lifetime against pi-durable's own ledger (costhistory.mjs, ledger).
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { usd, cents } from "@/lib/cost"

export type ClaudeCode = {
  total: number
  calls: number
  models: Record<string, number>
  cwds: Record<string, { cost: number; calls: number }>
  sources?: Record<string, { cost: number; calls: number }>
  unpriced: number
  fast: number
  first: number | null
}
export type Ledger = { total: number; tools: number; gap: number; placed: number; flag: boolean; threads: Record<string, number> }


// A source key's label: job:<name> → name, brief:<name> → "name (brief)", cwd:<folder> → folder.
export const sourceLabel = (k: string) => (k.startsWith("job:") ? k.slice(4) : k.startsWith("brief:") ? `${k.slice(6)} (brief)` : k === "temp:reorder" ? "reorder runs (temp folders)" : k.startsWith("temp:") ? `${k.slice(5)} runs (temp folders)` : k.replace(/^cwd:/, ""))
export const isWorker = (k: string) => k.startsWith("job:") || k.startsWith("brief:")

type Row = [string, { cost: number; calls: number }]
const GRID = "grid grid-cols-[minmax(0,1fr)_3rem_4.5rem] gap-x-3 sm:grid-cols-[minmax(0,1fr)_5rem_3rem_4.5rem]"

// One group of the table: a subtotal row, then its rows (the first 6 until asked for all).
function Group({ name, rows, total }: { name: string; rows: Row[]; total: number }) {
  const [all, setAll] = useState(false)
  if (!rows.length) return null
  const shown = all ? rows : rows.slice(0, 6)
  const rest = rows.slice(shown.length)
  const sum = rows.reduce((n, [, v]) => n + v.cost, 0)
  const calls = rows.reduce((n, [, v]) => n + v.calls, 0)
  return (
    <>
      <li className={cn(GRID, "items-baseline py-1.5 font-medium")}>
        <span className="truncate">{name}</span>
        <span className="hidden text-right text-muted-foreground sm:block">{calls.toLocaleString()}</span>
        <span className="text-right text-muted-foreground">{total > 0 ? `${Math.round((sum / total) * 100)}%` : "–"}</span>
        <span className="text-right">{usd(sum)}</span>
      </li>
      {shown.map(([k, v]) => (
        <li key={k} className={cn(GRID, "items-baseline py-1.5")}>
          <span className="truncate pl-3 font-mono text-[0.6875rem]" title={k}>
            {sourceLabel(k)}
          </span>
          <span className="hidden text-right text-muted-foreground sm:block">{v.calls.toLocaleString()}</span>
          <span className="text-right text-muted-foreground">{total > 0 ? `${Math.round((v.cost / total) * 100)}%` : "–"}</span>
          <span className="text-right">{usd(v.cost)}</span>
        </li>
      ))}
      {rest.length > 0 && (
        <li className="py-0.5">
          <Button variant="ghost" size="sm" onClick={() => setAll(true)}>
            {rest.length} more, {usd(rest.reduce((n, [, v]) => n + v.cost, 0))}
          </Button>
        </li>
      )}
    </>
  )
}

// Claude Code's share of a window: a sentence, then its cost by source. Shown inside "What it was spent on".
export function ClaudeCodeSection({ cc }: { cc?: ClaudeCode }) {
  if (!cc) return null
  // A server from before sources: every folder is an "other" session.
  const rows: Row[] = Object.entries(cc.sources ?? Object.fromEntries(Object.entries(cc.cwds).map(([k, v]) => [`cwd:${k}`, v]))).sort((a, b) => b[1].cost - a[1].cost)
  const workers = rows.filter(([k]) => isWorker(k))
  const other = rows.filter(([k]) => !isWorker(k))
  return (
    <section className="flex flex-col gap-3" data-claude-code>
      <div className="text-meta tracking-wide text-muted-foreground uppercase">Claude Code, by source</div>
      <p className="text-xs text-pretty text-muted-foreground">
        <span className="font-medium text-foreground tabular-nums">{cents(cc.total)}</span> over <span className="tabular-nums">{cc.calls.toLocaleString()}</span> calls.
        Every session counts, yours and the workers'. A worker is filed under its job, or the brief its session was given, wherever its agent was started.
        {cc.unpriced > 0 && <> {cc.unpriced} calls on a model with no published price are counted but not priced.</>}
        {cc.fast > 0 && <> {cc.fast} fast-mode calls are priced at the standard rate.</>}
      </p>
      {rows.length > 0 && (
        <div className="flex flex-col">
          <div className={cn(GRID, "border-b pb-1 text-meta tracking-wide text-muted-foreground uppercase")}>
            <span>Source</span>
            <span className="hidden text-right sm:block">Calls</span>
            <span className="text-right">Share</span>
            <span className="text-right">Cost</span>
          </div>
          <ol className="flex flex-col divide-y text-xs tabular-nums">
            <Group name="Workers" rows={workers} total={cc.total} />
            <Group name="Other sessions" rows={other} total={cc.total} />
          </ol>
        </div>
      )}
    </section>
  )
}

// log's lifetime against pi-durable's ledger (pi.usage, written with every response, compaction calls included).
export function LedgerLine({ ledger, total, className }: { ledger?: Ledger; total: number; className?: string }) {
  if (!ledger) return null
  return (
    <p className={cn("text-meta text-pretty tabular-nums", ledger.flag ? "text-destructive" : "text-muted-foreground", className)} data-ledger>
      {ledger.flag ? (
        <>
          log's lifetime {cents(total)} is {cents(Math.abs(ledger.gap))} {ledger.gap > 0 ? "short of" : "over"} pi-durable's own ledger ({cents(ledger.total)}): some cost is
          {ledger.gap > 0 ? " missing from these charts" : " counted twice"}
          {Object.keys(ledger.threads).length > 0 && <> (threads {Object.entries(ledger.threads).map(([t, g]) => `${t} ${g > 0 ? "+" : ""}${cents(g)}`).join(", ")})</>}.
        </>
      ) : (
        <>
          log's lifetime {cents(total)} matches pi-durable's own ledger ({cents(ledger.total)}, gap {cents(Math.abs(ledger.gap))}), which records every response and compaction call as it is written.
          {ledger.placed > 0.005 && <> {cents(ledger.placed)} of it was found only in the ledger and placed on its compactions.</>}
        </>
      )}
    </p>
  )
}
