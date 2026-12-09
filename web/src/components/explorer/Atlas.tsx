// The atlas: all of the user's work in Log at once, as small multiples. One window of time (a day, the week, a month) from
// GET /api/explorer/atlas (explorer/atlas.ts). Each room is a group, its threads under it, busiest first; each thread
// is a row: its name, its activity across the window (model calls per hour, quarter day or day,
// each on its own scale, so it shows when, while the spend column says how much),
// its spend, and a mark per open todo (filled when it waits on the user). Mail is not drawn as wires: tapping a thread lights
// the threads it mailed or heard from, with the counts, and opens its sheet below (todos, the user's words, standing asks,
// keys, the memory its entries are cited in, jobs), each opening its source.
import { useEffect, useMemo, useState } from "react"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Num } from "@/components/Num"
import { openModal } from "@/lib/modals"
import { useView } from "@/lib/view"
import { cn } from "@/lib/utils"

type Todo = { id: string; text: string; gate?: true }
type Thread = {
  id: number; title: string; home: number | null; room: boolean; type?: string; path?: string
  todos: Todo[]; asks: number; keys: number; jobs: { n: number; usd: number }; usd: number; said: number; knows: string[]; spark: number[]
}
type Atlas = { since: number; days: number; threads: Thread[]; edges: { from: number; to: number; n: number }[]; topics: number }

const cache = new Map<number, Atlas>() // the last atlas per window: reopening draws at once while it refreshes
const usd = (n: number) => (n >= 10 ? `$${Math.round(n)}` : n >= 0.05 ? `$${n.toFixed(2)}` : "")
const moved = (t: Thread) => t.usd >= 0.05 || t.said > 0 || t.todos.length > 0

// Rooms in order (the main chat first, then by what moved in them), each with its own threads, busiest first.
function groups(a: Atlas, all: boolean) {
  const byId = new Map(a.threads.map((t) => [t.id, t]))
  const path = (id: number): string[] => {
    const out: string[] = []
    for (let r = byId.get(id); r && out.length < 4; r = r.home != null && r.home !== r.id ? byId.get(r.home) : undefined) out.unshift(r.title)
    return out
  }
  const rooms = a.threads.filter((t) => t.room)
  return rooms
    .map((r) => {
      const own = a.threads.filter((t) => !t.room && t.home === r.id && (all || moved(t))).sort((x, y) => y.usd - x.usd)
      const total = own.reduce((s, t) => s + t.usd, r.usd)
      return { room: r, path: path(r.id), own, total }
    })
    .filter((g) => g.own.length || moved(g.room))
    .sort((x, y) => (x.room.home === null ? -1 : y.room.home === null ? 1 : y.total - x.total))
}

function Spark({ v, lit }: { v: number[]; lit?: boolean }) {
  if (!v.length) return <svg className="h-4 w-full" />
  const top = Math.max(1, ...v)
  const w = 100
  const h = 14
  const d = v.map((n, i) => `${i ? "L" : "M"}${(i / Math.max(1, v.length - 1)) * w},${h - (h * Math.sqrt(n)) / Math.sqrt(top)}`).join(" ")
  return (
    <svg viewBox={`0 -1 ${w} ${h + 2}`} preserveAspectRatio="none" className="h-4 w-full overflow-visible">
      <path d={`${d} L${w},${h} L0,${h} Z`} className={lit ? "fill-brand/15" : "fill-foreground/[0.06]"} />
      <path d={d} fill="none" vectorEffect="non-scaling-stroke" strokeWidth={1.25} className={lit ? "stroke-brand" : "stroke-foreground/60"} />
    </svg>
  )
}

export function Atlas() {
  const [days, setDays] = useView<string>("explorer.atlas.days", "7")
  const [quiet, setQuiet] = useView<boolean>("explorer.atlas.quiet", false)
  const span = Number(days) || 7
  const [data, setData] = useState<Atlas | undefined>(cache.get(span))
  const [pick, setPick] = useState<number>()
  useEffect(() => {
    let live = true
    setData(cache.get(span))
    fetch(`/api/explorer/atlas?days=${span}`).then((r) => r.json()).then((a: Atlas) => { if (live) cache.set(span, a), setData(a) }).catch(() => {})
    return () => { live = false }
  }, [span])
  const gs = useMemo(() => (data ? groups(data, quiet) : []), [data, quiet])
  const byId = useMemo(() => new Map((data?.threads ?? []).map((t) => [t.id, t])), [data])
  const mail = useMemo(() => {
    const m = new Map<number, number>()
    for (const e of data?.edges ?? []) {
      if (e.from === pick) m.set(e.to, (m.get(e.to) ?? 0) + e.n)
      if (e.to === pick) m.set(e.from, (m.get(e.from) ?? 0) + e.n)
    }
    return m
  }, [data, pick])
  const picked = pick === undefined ? undefined : byId.get(pick)
  const quietN = data ? data.threads.filter((t) => !t.room && !moved(t)).length : 0
  const label = span === 1 ? ["−24 h", "now"] : [`−${span} d`, "today"]

  const row = (t: Thread, room?: boolean) => {
    const lit = pick === t.id
    const n = mail.get(t.id)
    const dim = pick !== undefined && !lit && !n
    return (
      <button
        key={t.id}
        type="button"
        onClick={() => setPick(lit ? undefined : t.id)}
        className={cn(
          "grid w-full grid-cols-[minmax(0,11rem)_minmax(3rem,1fr)_3.25rem] items-center gap-x-3 rounded-sm px-1 py-0.5 text-left transition-opacity duration-200 hover:bg-muted/60 sm:grid-cols-[minmax(0,15rem)_minmax(4rem,1fr)_3.5rem_minmax(0,6rem)]",
          dim && "opacity-30",
          lit && "bg-muted",
        )}
        data-atlas-node={t.id}
      >
        <span className={cn("truncate", room ? "font-semibold" : "pl-3", lit && "text-brand")}>
          {t.title}
          {n ? <span className="ml-1.5 text-note text-brand tabular-nums">↔ {n}</span> : null}
        </span>
        <Spark v={t.spark} lit={lit} />
        <span className="text-right text-note tabular-nums text-muted-foreground">{usd(t.usd)}</span>
        <span className="hidden gap-[3px] sm:flex" aria-label={`${t.todos.length} open todos`}>
          {t.todos.slice(0, 12).map((x) => <span key={x.id} className={cn("size-[7px] rounded-full border", x.gate ? "border-brand bg-brand" : "border-muted-foreground/60")} />)}
        </span>
      </button>
    )
  }

  return (
    <div className="flex flex-col gap-3" data-atlas>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-note text-muted-foreground">
        <ToggleGroup type="single" variant="outline" size="sm" value={String(span)} onValueChange={(v) => v && (setDays(v), setPick(undefined))}>
          <ToggleGroupItem value="1">Day</ToggleGroupItem>
          <ToggleGroupItem value="7">Week</ToggleGroupItem>
          <ToggleGroupItem value="30">Month</ToggleGroupItem>
        </ToggleGroup>
        {data ? (
          <span className="text-pretty">
            Each room and the threads that moved in it. A line is when a thread worked (its own scale; spend says how much); a dot is an open todo, filled when it waits on you. Tap one for who it talked to.
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-3 text-chat" data-atlas-table>
        {data ? (
          <>
            <div className="grid grid-cols-[minmax(0,11rem)_minmax(3rem,1fr)_3.25rem] gap-x-3 px-1 text-note text-muted-foreground sm:grid-cols-[minmax(0,15rem)_minmax(4rem,1fr)_3.5rem_minmax(0,6rem)]">
              <span />
              <span className="flex justify-between"><span>{label[0]}</span><span>{label[1]}</span></span>
              <span className="text-right">spent</span>
              <span className="hidden sm:block">todos</span>
            </div>
            {gs.map((g) => (
              <section key={g.room.id} className="flex flex-col animate-in fade-in duration-300">
                {g.path.length > 2 && <span className="px-1 pt-1 text-note text-muted-foreground">{g.path.slice(1, -1).join(" › ")}</span>}
                {row(g.room, true)}
                {g.own.map((t) => row(t))}
              </section>
            ))}
            {quietN > 0 && (
              <button type="button" onClick={() => setQuiet(!quiet)} className="self-start px-1 text-note text-muted-foreground underline decoration-dotted underline-offset-4">
                {quiet ? "Hide the quiet ones" : `${quietN} more were quiet`}
              </button>
            )}
          </>
        ) : (
          <div className="flex flex-col gap-2">{Array.from({ length: 12 }, (_, i) => <div key={i} className="h-5 animate-pulse rounded-sm bg-muted/60" style={{ width: `${90 - (i % 4) * 12}%` }} />)}</div>
        )}
      </div>
      {picked && <Sheet t={picked} days={span} byId={byId} mail={mail} />}
    </div>
  )
}

function Sheet({ t, days, byId, mail }: { t: Thread; days: number; byId: Map<number, Thread>; mail: Map<number, number> }) {
  const link = "underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:decoration-foreground"
  const open = () => (t.id === 1 ? (location.hash = "") : openModal({ kind: "artifact", id: t.id }))
  const talks = [...mail].sort((a, b) => b[1] - a[1])
  const from = useMemo(() => String(Date.now() - days * 864e5), [days])
  return (
    <section className="sticky bottom-0 flex flex-col gap-2 border-t bg-background pt-3 dark:bg-card pb-1 text-chat leading-relaxed animate-in fade-in slide-in-from-bottom-1 duration-200" data-atlas-sheet>
      <h3 className="font-semibold">
        <button type="button" className={link} onClick={open}>{t.title}</button>{" "}
        <span className="font-normal text-muted-foreground">{t.room ? "room" : "thread"}{t.home != null && byId.get(t.home) && t.home !== t.id ? ` in ${byId.get(t.home)!.title}` : ""}</span>
      </h3>
      <p className="text-pretty">
        In the last {days === 1 ? "day" : `${days} days`}:{" "}
        <Num q="thread-cost-window" args={{ thread: String(t.id), from, to: String(Date.now()) }} className="inline">{usd(t.usd) || "$0"}</Num> spent
        {t.jobs.n ? `, ${t.jobs.n} jobs (${usd(t.jobs.usd) || "$0"})` : ""}, {t.said} {t.said === 1 ? "message" : "messages"} from you.
        {talks.length ? ` Talked with ${talks.slice(0, 6).map(([id, n]) => `${byId.get(id)?.title ?? `#${id}`} (${n})`).join(", ")}.` : ""}
      </p>
      {t.todos.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {t.todos.map((x) => (
            <li key={x.id} className="flex gap-2">
              <span className={cn("mt-[0.55em] size-[7px] shrink-0 rounded-full border", x.gate ? "border-brand bg-brand" : "border-muted-foreground/60")} />
              <button type="button" className={cn("text-left", link)} onClick={() => openModal({ kind: "todo", id: x.id })}>{x.text}</button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground text-pretty">
        Keeps {t.asks} standing asks and {t.keys} keys{t.knows.length ? "; your words in it are cited in memory " : "."}
        {t.knows.map((k, i) => <span key={k}>{i ? ", " : ""}<button type="button" className={link} onClick={() => openModal({ kind: "memory" })}>{k}</button></span>)}
        {t.knows.length ? "." : ""}
      </p>
    </section>
  )
}
