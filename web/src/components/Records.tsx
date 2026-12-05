// The records behind a number (#q/<name>/<day>), one effortless query away.
// A named query from usage/views.sql, run read-only by GET /api/q/<name>: its value (one number or
// a small table), the rows it adds up (each opens its entry, as stored), and the SQL underneath. Datasette's pattern:
// every figure links to its rows and its query.
import { useEffect, useState } from "react"
import { ChevronRight } from "lucide-react"
import { Modal } from "@/components/Modal"
import { Skeleton } from "@/components/ui/skeleton"
import { openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"

type Row = Record<string, string | number | null>
type Q = { value: number | Row[]; sql: string; rows: Row[]; rowsView?: string; rowsSql?: string; more?: number }

// args: the view's parameters (thread, todo, from, to), as a query string or an object.
export const fetchQ = (name: string, day?: string, rows = true, args?: string | Record<string, string>): Promise<Q> =>
  fetch(`/api/q/${encodeURIComponent(name)}?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(args ?? "")), ...(day ? { day } : {}), ...(rows ? { rows: "1" } : {}) })}`).then((r) =>
    r.ok ? r.json() : Promise.reject(new Error(String(r.status))),
  )

const cell = (v: Row[string]) => (v === null ? "" : typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(v < 1 ? 4 : 2)) : v)

function Table({ rows, open }: { rows: Row[]; open?: (r: Row) => React.ReactNode }) {
  const [shown, setShown] = useState<number>()
  if (!rows.length) return <div className="text-sm text-muted-foreground">No rows.</div>
  // Columns empty in every row shown (a turn's job, a job's entry) are left out.
  const cols = Object.keys(rows[0]).filter((c) => rows.some((r) => r[c] != null && r[c] !== ""))
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs tabular-nums">
        <thead>
          <tr className="border-b text-left text-muted-foreground">
            {open && <th className="w-4" />}
            {cols.map((c) => (
              <th key={c} className="px-1.5 py-1 font-medium whitespace-nowrap">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <Line key={i} r={r} cols={cols} open={open} on={shown === i} toggle={() => setShown(shown === i ? undefined : i)} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Line({ r, cols, open, on, toggle }: { r: Row; cols: string[]; open?: (r: Row) => React.ReactNode; on: boolean; toggle: () => void }) {
  return (
    <>
      <tr className={cn("border-b border-border/60", open && "cursor-pointer hover:bg-muted/50")} onClick={open && toggle} aria-expanded={open ? on : undefined}>
        {open && (
          <td className="pl-0.5">
            <ChevronRight className={cn("size-3 text-muted-foreground transition-transform", on && "rotate-90")} />
          </td>
        )}
        {cols.map((c) => (
          <td key={c} className="px-1.5 py-1.5 whitespace-nowrap">
            {c === "thread" && r[c] != null ? (
              <button type="button" className="underline decoration-dotted underline-offset-2" onClick={(e) => (e.stopPropagation(), openModal({ kind: "artifact", id: Number(r[c]) }))}>
                {cell(r[c])}
              </button>
            ) : (
              cell(r[c])
            )}
          </td>
        ))}
      </tr>
      {on && open && (
        <tr>
          <td colSpan={cols.length + 1} className="pb-2">
            {open(r)}
          </td>
        </tr>
      )}
    </>
  )
}

// One entry as stored, from the raw view's endpoint (raw.mjs): the main chat's or its thread's.
function EntryJson({ entry, thread }: { entry: number; thread?: number }) {
  const [json, setJson] = useState<string>()
  useEffect(() => {
    const base = !thread || thread === 1 ? "/api/raw" : `/api/artifacts/${thread}/raw`
    fetch(`${base}?entry=${entry}`)
      .then((r) => r.json())
      .then((j) => setJson(j.json ?? "(not found)"), () => setJson("(could not load)"))
  }, [entry, thread])
  return (
    <pre className="max-h-[50vh] overflow-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-snug break-all whitespace-pre-wrap">{json ?? "…"}</pre>
  )
}

export default function Records({ name, day, args, onClose }: { name: string; day?: string; args?: string; onClose: () => void }) {
  const [q, setQ] = useState<Q | null>()
  useEffect(() => {
    fetchQ(name, day, true, args).then(setQ, () => setQ(null))
  }, [name, day, args])
  // A row names its entry as entry, e, or id with kind "turn" (cost-items); a job's row shows itself (its record is a
  // file in ~/.rexcel/jobs, already flattened into the row).
  const entryOf = (r: Row) =>
    typeof r.entry === "number" ? r.entry : typeof r.e === "number" ? r.e : r.kind === "turn" && typeof r.id === "number" ? r.id : undefined
  return (
    <Modal title={name} sub={[day, args && [...new URLSearchParams(args)].map(([k, v]) => `${k} ${/^\d{13}$/.test(v) ? new Date(Number(v)).toLocaleString() : v}`).join(", "), q && `${q.rows.length + (q.more ?? 0)} rows`].filter(Boolean).join(" · ") || undefined} onClose={onClose} data-modal="q">
      <div className="flex flex-col gap-5 px-5 pt-3 pb-8">
        {q === null ? (
          <div className="text-sm text-muted-foreground">Couldn't run {name}.</div>
        ) : !q ? (
          <Skeleton className="h-60 rounded-xl bg-muted/60" />
        ) : (
          <>
            {Array.isArray(q.value) ? <Table rows={q.value} /> : <div className="text-3xl font-semibold tracking-tight tabular-nums">{cell(q.value)}</div>}
            <section className="flex flex-col gap-1.5">
              <h3 className="text-meta font-medium tracking-wide text-muted-foreground uppercase">The rows it adds up</h3>
              <Table rows={q.rows} open={(r) => (entryOf(r) ? <EntryJson entry={entryOf(r)!} thread={Number(r.thread) || undefined} /> : null)} />
              {!!q.more && <div className="text-xs text-muted-foreground">{q.more.toLocaleString()} more not shown</div>}
            </section>
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">The query</summary>
              <pre className="mt-1.5 overflow-x-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-snug whitespace-pre">{q.sql}</pre>
              {q.rowsSql && (
                <>
                  <div className="mt-2 text-muted-foreground">Its rows{q.rowsView ? ` (${q.rowsView})` : ""}</div>
                  <pre className="mt-1 overflow-x-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-snug whitespace-pre">{q.rowsSql}</pre>
                </>
              )}
              <div className="mt-2 text-muted-foreground">usage/views.sql · node usage/view.mjs {"<name>"} --rows</div>
            </details>
          </>
        )}
      </div>
    </Modal>
  )
}
