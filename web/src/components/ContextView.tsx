// A thread's context, live: what the model reads on every call, how full it is, and what fills it (context.mjs). The
// button sits beside Raw; the modal polls while open, so a thread filling too fast, or rules piling up, can be felt.
import { Fragment, useEffect, useState } from "react"
import { Gauge } from "lucide-react"
import { Modal } from "@/components/Modal"
import { cn } from "@/lib/utils"

type Part = { key: string; group: "rules" | "tools" | "conversation" | "results"; label: string; tokens: number; n: number; text?: string; sample?: string }
type Ctx = { now: number; estimated: number; compactAt: number; limit: number; parts: Part[]; calls: { at: number; tokens: number }[] }

const GROUPS = [
  { id: "rules", name: "Rules", note: "the system prompt: pinned memory, standing asks, keys, harness text", color: "bg-amber-500", stroke: "#f59e0b" },
  { id: "tools", name: "Tool definitions", note: "what each tool is and takes", color: "bg-slate-400", stroke: "#94a3b8" },
  { id: "conversation", name: "Conversation", note: "messages, replies, thinking and tool calls since the last compaction", color: "bg-sky-500", stroke: "#0ea5e9" },
  { id: "results", name: "Tool output", note: "what tools returned, by tool", color: "bg-violet-500", stroke: "#8b5cf6" },
] as const

const k = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

export function ContextButton({ url }: { url: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="mr-2 inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-sm text-muted-foreground hover:text-foreground"
        title="What fills this thread's context, live"
      >
        <Gauge className="size-4" /> Context
      </button>
      {open && <ContextModal url={url} onClose={() => setOpen(false)} />}
    </>
  )
}

function ContextModal({ url, onClose }: { url: string; onClose: () => void }) {
  const [d, setD] = useState<Ctx | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => {
    let live = true
    const get = () => fetch(url).then((r) => (r.ok ? r.json() : Promise.reject())).then((x) => live && (setD(x), setErr(false)), () => live && setErr(true))
    get()
    const t = setInterval(get, 3000)
    return () => ((live = false), clearInterval(t))
  }, [url])
  return (
    <Modal wide title="Context" sub="What this thread's model reads on every call, live" onClose={onClose}>
      <div className="space-y-6 overflow-y-auto p-4 text-sm">
        {!d ? <div className="text-muted-foreground">{err ? "Couldn't read this thread's context." : "Reading…"}</div> : <Body d={d} />}
      </div>
    </Modal>
  )
}

function Body({ d }: { d: Ctx }) {
  const byGroup = GROUPS.map((g) => ({ ...g, tokens: d.parts.filter((p) => p.group === g.id).reduce((s, p) => s + p.tokens, 0) }))
  const pct = (n: number) => `${(100 * n) / d.limit}%`
  return (
    <>
      <p>
        <b>{k(d.now)}</b> tokens of {k(d.limit)} on the last call. Compaction starts at {k(d.compactAt)}. Rules are{" "}
        <b>{k(byGroup[0].tokens)}</b> of it, sent on every call.
      </p>
      <div>
        <div className="relative h-7 w-full overflow-hidden rounded border">
          <div className="flex h-full">
            {byGroup.map((g) => <div key={g.id} className={g.color} style={{ width: pct(g.tokens) }} title={`${g.name}: ${k(g.tokens)}`} />)}
          </div>
          <div className="absolute inset-y-0 border-l-2 border-dashed border-foreground/60" style={{ left: pct(d.compactAt) }} title="compaction starts" />
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {byGroup.map((g) => (
            <span key={g.id} className="inline-flex items-center gap-1.5">
              <span className={cn("size-2.5 rounded-sm", g.color)} /> {g.name} {k(g.tokens)}
            </span>
          ))}
          <span>┆ compaction</span>
        </div>
      </div>
      <Calls d={d} />
      <Table d={d} />
      <p className="text-xs text-muted-foreground">
        The total is the model's own count. Each part is sized by its characters and scaled to that total, so parts are close, not exact.
      </p>
    </>
  )
}

// The context size of each recent call: a rise is filling, a drop is a compaction.
function Calls({ d }: { d: Ctx }) {
  const c = d.calls
  if (c.length < 2) return null
  const W = 600, H = 120, top = Math.max(d.limit, ...c.map((x) => x.tokens))
  const x = (i: number) => (i * W) / (c.length - 1)
  const y = (t: number) => H - (t * H) / top
  const line = c.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.tokens).toFixed(1)}`).join("")
  const span = (c.at(-1)!.at - c[0].at) / 3600000
  return (
    <div>
      <div className="mb-1 text-xs text-muted-foreground">
        The last {c.length} calls, over {span < 48 ? `${Math.max(1, Math.round(span))} h` : `${Math.round(span / 24)} days`}: each rise is the context filling, each drop a compaction.
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-32 w-full overflow-visible">
        <line x1={0} x2={W} y1={y(d.compactAt)} y2={y(d.compactAt)} stroke="currentColor" strokeOpacity={0.4} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        <path d={`${line}L${W},${H}L0,${H}Z`} fill="#0ea5e9" fillOpacity={0.12} />
        <path d={line} fill="none" stroke="#0ea5e9" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-[11px] text-muted-foreground">
        <span>{new Date(c[0].at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
        <span>compaction at {k(d.compactAt)} ┄</span>
        <span>now</span>
      </div>
    </div>
  )
}

function Table({ d }: { d: Ctx }) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <table className="w-full text-sm">
      <tbody>
        {GROUPS.map((g) => {
          const rows = d.parts.filter((p) => p.group === g.id)
          if (!rows.length) return null
          return (
            <Fragment key={g.id}>
              <tr>
                <td colSpan={3} className="pt-4 pb-1">
                  <span className={cn("mr-2 inline-block size-2.5 rounded-sm", g.color)} />
                  <b>{g.name}</b> <span className="text-xs text-muted-foreground">{g.note}</span>
                </td>
              </tr>
              {rows.map((p) => (
                <Fragment key={p.key}>
                  <tr className="cursor-pointer border-t hover:bg-muted/50" onClick={() => setOpen(open === p.key ? null : p.key)}>
                    <td className="py-1 pr-2">{p.label}</td>
                    <td className="w-24 py-1 pr-2 text-right text-xs text-muted-foreground">{p.n > 1 ? `${p.n} items` : ""}</td>
                    <td className="w-16 py-1 text-right tabular-nums">{k(p.tokens)}</td>
                  </tr>
                  {open === p.key && (
                    <tr>
                      <td colSpan={3}>
                        <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                          {p.text ?? (p.sample ? `…the newest of them, its end:\n\n${p.sample}` : "")}
                        </pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}
