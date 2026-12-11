// How Log works, the Log tab: what is happening now and where the user's attention is well spent (live, each number opening
// its records), then the journeys everything in Log is made of (a message, a job, a fact, a change, a reader's note), each drawn by ELK
// from ./graphs.ts with its dot playing the order, and last the whole: the user, the main chat, the organs, Workers.
// Every name in a picture opens its part (./parts.ts), which cites the code it rests on; check.ts fails when one drifts.
import { useEffect, useRef, useState } from "react"
import { shownStates, type Sheet } from "@/components/cel"
import { cn } from "@/lib/utils"
import { Num } from "@/components/Num"
import { LIBRARY, openModal } from "@/lib/modals"
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

const today = () => new Date().toLocaleDateString("en-CA")
const q = (name: string, args = "") => json(`/api/q/${name}${args}`)
const json = (u: string) => fetch(u).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined)

// What's happening now, from the views Log already serves: decisions waiting on the user, cels working or stuck on them,
// today's spend, reader notes open on their shares, and Ref's works still to fetch. The last answer is kept (on this
// device), so the line never shows a zero it hasn't read; until the first ever answer, each clause waits as a dash.
type NowData = { mine?: number; working?: number; needs?: number; usd?: number; notes?: number; behind?: number; ref?: number; fetch?: number }
const KEPT = "teach.now"
const kept = (): NowData => {
  try {
    return JSON.parse(localStorage.getItem(KEPT) ?? "{}")
  } catch {
    return {}
  }
}

function useNow() {
  const [now, setNow] = useState<NowData & { fresh?: boolean }>(kept)
  useEffect(() => {
    let live = true
    const load = async () => {
      const [counts, sheet, cost, shares, ref] = await Promise.all([q("todo-counts"), json("/api/sheet"), q("cost-today", `?day=${today()}`), json("/api/shares"), json("/api/ref/check")])
      if (!live) return
      const states = sheet?.windows ? shownStates(sheet as Sheet) : undefined
      const list = Array.isArray(shares) ? (shares as { open?: number; live?: number; newest?: number }[]) : undefined
      setNow((was) => {
        // a view that didn't answer keeps its last value
        const next: NowData = {
          mine: counts?.value?.find((r: { grp: string }) => r.grp === "mine")?.n ?? (counts ? 0 : was.mine),
          working: states ? states.filter((s) => s === "working").length : was.working,
          needs: states ? states.filter((s) => s === "needs").length : was.needs,
          usd: cost?.value?.[0]?.usd ?? was.usd,
          notes: list ? list.reduce((a, s) => a + (s.open ?? 0), 0) : was.notes,
          behind: list ? list.filter((s) => (s.live ?? 0) < (s.newest ?? 0)).length : was.behind,
          ref: ref?.entries ?? was.ref,
          fetch: ref?.noFile ?? was.fetch,
        }
        try {
          localStorage.setItem(KEPT, JSON.stringify(next))
        } catch {}
        return { ...next, fresh: true }
      })
    }
    load()
    const t = setInterval(load, 30_000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [])
  return now
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
// One item and the dot after it never part, so a line ends on a dot rather than starting with one.
const Item = ({ children }: { children: React.ReactNode }) => (
  <>
    <span className="inline-flex items-baseline">
      {children}
      <span className="text-muted-foreground">{"\u00a0·"}</span>
    </span>{" "}
  </>
)
const link = "inline underline decoration-muted-foreground/40 decoration-dotted underline-offset-4"

function Now() {
  const n = useNow()
  const has = (v?: number) => v !== undefined
  return (
    <p className={`text-chat leading-relaxed text-balance transition-colors duration-500 ${n.fresh ? "" : "text-muted-foreground"}`} data-teach-now>
      Right now:{" "}
      <Item>
        <Num q="todo-counts" className="inline font-medium">
          {has(n.mine) ? `${plural(n.mine!, "decision")} wait${n.mine === 1 ? "s" : ""} on you` : "– decisions wait on you"}
        </Num>
      </Item>
      <Item>
        <button type="button" className={link} onClick={() => openModal({ kind: "sheet" })}>
          {has(n.working) ? `${plural(n.working!, "cel")} working${n.needs ? `, ${n.needs} stuck on you` : ""}` : "– cels working"}
        </button>
      </Item>
      {has(n.notes) && (
        <Item>
          <button type="button" className={link} onClick={() => openModal({ kind: "artifacts" })}>
            {plural(n.notes!, "reader note")} open{n.behind ? `, ${n.behind} ${n.behind === 1 ? "share" : "shares"} behind` : ""}
          </button>
        </Item>
      )}
      {has(n.ref) && (
        <Item>
          <button type="button" className={link} onClick={() => openModal({ kind: "file", path: LIBRARY })}>
            {n.ref} works in Ref{n.fetch ? `, ${n.fetch} to fetch` : ""}
          </button>
        </Item>
      )}
      Log has spent{" "}
      <Num q="cost-today" day={today()} className="inline">
        {has(n.usd) ? `$${n.usd!.toFixed(2)}` : "$–"}
      </Num>{" "}
      today.
    </p>
  )
}

const JOURNEYS = [
  { id: "message", name: "A message", pic: <Diagram id="message" /> },
  { id: "job", name: "A job", pic: <Diagram id="job" /> },
  { id: "fact", name: "A fact", pic: <Diagram id="fact" /> },
  { id: "change", name: "A change to Log", pic: <Diagram id="change" /> },
  { id: "note", name: "A reader's note", pic: <Diagram id="note" /> },
]

// The journeys: wider than a phone, a grid; on a phone, one at a time across the full width (a narrower one would scroll
// inside itself to keep its type legible), swiped or picked by name from the row above, which follows the swipe.
function Journeys() {
  const row = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState(0)
  useEffect(() => {
    const el = row.current
    if (!el) return
    const seen = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && setAt(Number((e.target as HTMLElement).dataset.i))), { root: el, threshold: 0.6 })
    el.querySelectorAll("[data-i]").forEach((s) => seen.observe(s))
    return () => seen.disconnect()
  }, [])
  const go = (i: number) => row.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" })
  return (
    <div>
      <nav className="mb-3 flex flex-wrap gap-1 sm:hidden" aria-label="Journeys">
        {JOURNEYS.map((j, i) => (
          <button key={j.id} type="button" onClick={() => go(i)} aria-current={i === at || undefined} className={cn("shrink-0 rounded-full px-3 py-1 text-sm whitespace-nowrap transition-colors duration-200", i === at ? "bg-foreground text-background" : "text-muted-foreground")}>
            {j.name}
          </button>
        ))}
      </nav>
      <div ref={row} className="-mx-4 flex snap-x snap-mandatory gap-8 overflow-x-auto overscroll-x-contain px-4 pb-2 sm:mx-0 sm:grid sm:grid-cols-2 sm:gap-x-8 sm:gap-y-10 sm:overflow-visible sm:px-0 lg:grid-cols-3">
        {JOURNEYS.map((j, i) => (
          <section key={j.id} data-i={i} className="w-full min-w-0 shrink-0 snap-start sm:w-auto sm:shrink">
            <h3 className="mb-2 hidden text-sm font-medium tracking-wide text-muted-foreground uppercase sm:block">{j.name}</h3>
            {j.pic}
          </section>
        ))}
      </div>
    </div>
  )
}

export default function LogLesson() {
  return (
    <Surface tab="log">
      <Now />
      <Journeys />
      <section className="border-t pt-6" data-journey="whole">
        <h3 className="mb-2 text-sm font-medium tracking-wide text-muted-foreground uppercase">The whole</h3>
        <div className="max-w-[460px]">
          <Diagram id="log" />
        </div>
      </section>
    </Surface>
  )
}
