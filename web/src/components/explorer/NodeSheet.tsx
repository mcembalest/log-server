// One name in the Log explorer, in depth (#explore/<id>): its week as a line, its standing asks (its goals), its open
// todos, who it talked to (moves in and out, by the other end), its last turns and its cost. The moves come from the
// explorer's own data (lib/explorer); the rest from GET /api/explorer/node.
import { useEffect, useState } from "react"
import { Modal } from "@/components/Modal"
import { buckets, depthOf, explorerData, talk, type XData, type XDepth } from "@/lib/explorer"
import { openModal } from "@/lib/modals"
import { Num } from "@/components/Num"
import { fetchQ } from "@/components/Records"

const BINS = 56

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-meta font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  )
}

export default function NodeSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<XData>()
  const [depth, setDepth] = useState<XDepth>({})
  useEffect(() => {
    explorerData().then(setData, () => {})
    depthOf(id).then(setDepth)
  }, [id])
  // Its week's messages and cost, read from the named views (usage/views.sql) over the explorer's own window, so each
  // figure opens the rows it adds up (UI.md rule 14).
  const [week, setWeek] = useState<{ messages?: number; usd?: number; hours?: number; toolHours?: number }>({})
  const args = data && /^\d+$/.test(id) ? { thread: id, from: String(data.since) } : undefined
  // the cels: Claude Code's model time over the same window
  const cels = data && id === "cels" ? { from: String(data.since) } : undefined
  useEffect(() => {
    setWeek({})
    if (cels)
      fetchQ("cc-model-hours", undefined, false, cels).then((q) => {
        const v = q.value
        if (Array.isArray(v)) setWeek({ hours: Number(v[0]?.hours ?? 0) })
      }, () => {})
    if (!args) return
    const one = (name: string, key: "messages" | "usd" | "hours" | "toolHours", col: string = key) =>
      fetchQ(name, undefined, false, args).then((q) => {
        const v = q.value
        if (Array.isArray(v)) setWeek((w) => ({ ...w, [key]: Number(v[0]?.[col] ?? 0) }))
      }, () => {})
    one("thread-message-count", "messages")
    one("thread-cost-window", "usd")
    one("model-hours", "hours")
    one("tool-hours", "toolHours", "hours")
  }, [args?.thread, args?.from, cels?.from]) // eslint-disable-line react-hooks/exhaustive-deps
  const node = data?.nodes.find((n) => String(n.id) === id)
  const name = (x: string) => data?.nodes.find((n) => n.id === x)?.name ?? x
  const rows = data ? talk(data, id) : []
  const b = data ? buckets(data, id, BINS) : []
  const peak = Math.max(1, ...b)
  const sub = [
    week.messages !== undefined && args && (
      <Num key="m" q="thread-message-count" args={args}>
        {week.messages.toLocaleString()} messages in this week
      </Num>
    ),
    week.usd !== undefined && args && (
      <Num key="c" q="thread-cost-window" args={args}>
        ${week.usd.toFixed(2)}
      </Num>
    ),
    week.hours !== undefined && args && (
      <Num key="h" q="model-hours" args={args}>
        {week.hours.toFixed(1)} h on the model
      </Num>
    ),
    week.hours !== undefined && cels && (
      <Num key="ch" q="cc-model-hours" args={cels}>
        {week.hours.toFixed(1)} h on the model
      </Num>
    ),
    week.toolHours !== undefined && args && (
      <Num key="t" q="tool-hours" args={args}>
        {week.toolHours.toFixed(1)} h in tools
      </Num>
    ),
  ].filter(Boolean)
  return (
    <Modal title={node?.name ?? id} sub={sub.length ? sub.flatMap((s, i) => (i ? [" · ", s] : [s])) : undefined} onClose={onClose} data-modal="explore">
      <div className="flex flex-col gap-5 px-5 pt-3 pb-8">
        {b.length > 0 && (
          <svg viewBox={`0 0 ${BINS - 1} 12`} preserveAspectRatio="none" className="h-8 w-full" aria-label="Its week">
            <polyline points={b.map((v, i) => `${i},${(11.5 - 11 * Math.sqrt(v / peak)).toFixed(2)}`).join(" ")} fill="none" strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-muted-foreground" />
          </svg>
        )}
        {!!depth.asks?.length && (
          <Section title={`Goals · ${depth.asks.length} standing ask${depth.asks.length === 1 ? "" : "s"}`}>
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {depth.asks.slice(0, 4).map((a) => (
                <li key={a.quote}>
                  {a.topic}: “{a.quote.length > 110 ? `${a.quote.slice(0, 110)}…` : a.quote}”
                </li>
              ))}
              {depth.asks.length > 4 && <li className="text-muted-foreground">{depth.asks.length - 4} more</li>}
            </ul>
          </Section>
        )}
        {!!depth.todos?.length && (
          <Section title="Open todos">
            <ul className="flex flex-col gap-1">
              {depth.todos.map((t) => (
                <li key={t.id}>
                  <button className="text-left text-brand-text" onClick={() => openModal({ kind: "todo", id: t.id })}>
                    {t.text}
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        )}
        {rows.length > 0 && (
          <Section title="Who it talks to this week">
            <table className="w-full tabular-nums">
              <tbody>
                {rows.slice(0, 8).map(([other, r]) => (
                  <tr key={other} className="border-b last:border-0">
                    <td className="py-1">
                      <button className="text-left" onClick={() => openModal({ kind: "explore", id: other })}>
                        {name(other)}
                      </button>
                    </td>
                    <td className="py-1 text-right text-muted-foreground">{r.in ? `${r.in} in` : ""}</td>
                    <td className="py-1 text-right text-muted-foreground">{r.out ? `${r.out} out` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        )}
        {!!depth.last?.length && (
          <Section title="Last turns">
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {depth.last.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </Section>
        )}
        {depth.thread !== undefined && depth.thread !== 1 && (
          <button className="self-start text-brand-text" onClick={() => openModal({ kind: "artifact", id: depth.thread! })}>
            Open its thread →
          </button>
        )}
      </div>
    </Modal>
  )
}
