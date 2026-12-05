// The transcript: messages folded into turns, latent runs folded away, the scroll behaviour (never moves on its own), the
// typing / pending line and the new-message pill. Moved out of App.tsx.
import { plainError } from "@/lib/plainError"
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { openCel } from "@/lib/cels"
import { setFold, useFold } from "@/lib/fold"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ArtifactCards } from "@/components/ArtifactCard"
import { useMobile } from "@/lib/mobile"
import { setRaw } from "@/components/RawView"
import type { Queued, Message } from "@/App"
import { widthOf, measure, Bubble, TurnCost, MessageBubble, QueuedBubble } from "@/components/Message"
import { Prose } from "@/components/Prose"

// Scrolls to a message's bubble and lights it up for a moment (useTranscript's jump finds it, within its transcript).
function flash(el: HTMLElement, smooth = true) {
  el.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "instant" })
  el.classList.remove("flash")
  void el.offsetWidth
  el.classList.add("flash")
  el.addEventListener("animationend", () => el.classList.remove("flash"), { once: true })
}

// Consecutive assistant messages, from one user message (or cel event note) to the next, are one turn.
export type Turn = { role: "user"; message: Message } | { role: "event"; message: Message } | { role: "third"; message: Message } | { role: "assistant"; messages: Message[] }

export function toTurns(messages: Message[]): Turn[] {
  const turns: Turn[] = []
  for (const m of messages) {
    const last = turns.at(-1)
    if (m.role === "user") turns.push({ role: "user", message: m })
    else if (m.role === "event") turns.push({ role: "event", message: m })
    else if (m.role === "third") turns.push({ role: "third", message: m })
    else if (last?.role === "assistant") last.messages.push(m)
    else turns.push({ role: "assistant", messages: [m] })
  }
  return turns
}

// ---- Latent messages (BRIEF-latent.md, preview flag `latent`) ----
// Job and event notes and third-person drop-ins are latent: the model still gets them unchanged, and log's instructions
// (log.mjs, section "latent") have it end a turn that has nothing for the user with a final text of exactly QUIET. Each run of
// consecutive latent messages and their quiet replies folds into one thin row ("6 notes · 19:52–20:03") that opens
// inline to the turns as they render without the flag. The user's own messages, a compaction line, any reply that isn't
// quiet, and a latent message whose reply isn't (or hasn't come yet) show as before.
// On by default since the user's "Turn it on" (11-14 22:31); /?preview=latent:0 turns it off on one client.
// eslint-disable-next-line no-restricted-properties -- a preview switch (lib/preview.ts), per device
export const latentOn = (() => { try { return localStorage.getItem("latent") !== "0" } catch { return true } })()
export const QUIET = "·"
const COMPACTED = "[event · context compacted"
const isLatent = (t: Turn) => t.role === "third" || (t.role === "event" && !t.message.text.startsWith(COMPACTED))
const silent = (ms: Message[]) => ms.every((m) => !m.text.trim() && !m.error && !m.stopped && !m.tools?.some((x) => x.artifact))
export type Fold = { key: string; turns: Turn[]; notes: number; from?: number; to?: number }
export function foldLatent(turns: Turn[]): (Turn | Fold)[] {
  // Quiet, from the end: an assistant turn whose last text is QUIET, or one that said nothing at all and was only cut
  // short by more latent messages before a quiet end (a note steered in mid-run splits a run into two turns).
  const quiet = new Array<boolean>(turns.length).fill(false)
  let next = false // the next assistant turn, past latent ones only, is quiet
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    if (t.role === "assistant") {
      const last = t.messages.at(-1)!
      quiet[i] = (last.text.trim() === QUIET && !last.error && !last.stopped) || (next && silent(t.messages))
      next = quiet[i]
    } else if (isLatent(t)) quiet[i] = next
    else next = false
  }
  const out: (Turn | Fold)[] = []
  let run: Turn[] = []
  const flush = () => {
    const notes = run.filter((t) => t.role !== "assistant") as { message: Message }[]
    if (notes.length) {
      const at = notes.map((n) => n.message.at).filter((a): a is number => a !== undefined)
      out.push({ key: `latent:${notes[0].message.id}`, turns: run, notes: notes.length, from: at[0], to: at.at(-1) })
    } else out.push(...run) // a quiet reply to the user's own message is not hidden
    run = []
  }
  turns.forEach((t, i) => {
    if (quiet[i]) run.push(t)
    else {
      flush()
      out.push(t)
    }
  })
  flush()
  return out
}
const hhmm = (at?: number) => (at === undefined ? "" : new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))
export const foldLabel = (f: Fold) => {
  const [a, b] = [hhmm(f.from), hhmm(f.to)]
  return `${f.notes} ${f.notes === 1 ? "note" : "notes"}${a ? ` · ${a}${b && b !== a ? `–${b}` : ""}` : ""}`
}

// One run of latent turns, folded to a thin centered row; tapping it opens the turns inline (and folds them again).
// The row is a real button, at least 24px tall (40px on a phone), so it works the same with a mouse, a trackpad and a
// finger (UI.md §Rules 9). Open or folded is kept by the run's first message (lib/fold).
export function LatentRun({ fold, children }: { fold: Fold; children: React.ReactNode }) {
  const [open, setOpen] = useFold(fold.key)
  const mobile = useMobile()
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col" data-latent={fold.key}>
      <CollapsibleTrigger
        data-latent-row
        className={cn(
          "mx-auto my-0.5 flex min-h-6 items-center gap-1 rounded-full px-2.5 text-meta text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground active:bg-muted",
          mobile && "min-h-10 px-3.5 text-xs",
        )}
      >
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span>{foldLabel(fold)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-2">{children}</CollapsibleContent>
    </Collapsible>
  )
}

// A turn's tool calls live only in its messages' Info (right-click or long-press, or the hover Info button).
// Memoized, with the turns themselves, so a streamed update re-renders only the turn it lands in.
// retry: given on the newest turn only, so a failed reply there gets a Retry button (older failures just say so).
export const AssistantTurn = memo(function AssistantTurn({ messages, tail, retry }: { messages: Message[]; tail?: React.ReactNode; retry?: () => void }) {
  const mobile = useMobile()
  const stopped = messages.some((m) => m.stopped)
  const failed = messages.at(-1)?.error
  // The turn's model calls, summed: shown only in a bubble's menu (UI.md §Rules 7: pills where you go looking).
  const cost = messages.reduce((s, m) => s + (m.cost ?? 0), 0)
  return (
    <TurnCost.Provider value={tail ? undefined : cost}>
    <div className="flex flex-col gap-1">
      {messages.map((m, i) => (
        <Fragment key={m.id}>
          {m.text.trim() && (
            <div data-log={m.id}>
              <MessageBubble message={m} wide={widthOf(m.text, mobile)}>
                <Prose text={m.text} />
              </MessageBubble>
            </div>
          )}
          {/* An artifact it made or changed: a card that opens it, with its thread. */}
          <ArtifactCards tools={m.tools} later={messages.slice(i + 1).flatMap((n) => n.tools ?? [])} />
        </Fragment>
      ))}
      {tail}
      {stopped && (
        <div className={cn("pl-2 text-meta text-muted-foreground/45", mobile && "text-note text-muted-foreground/75")}>Stopped</div>
      )}
      {failed && !tail && (
        <div data-failed className={cn("flex items-center gap-2 pl-2 text-meta text-destructive", mobile && "text-note")}>
          <span title={failed}>Couldn't reply: {plainError(failed)}</span>
          {retry && (
            <Button variant="outline" size="sm" className="h-7 rounded-full" onClick={retry}>
              Retry
            </Button>
          )}
        </div>
      )}
    </div>
    </TurnCost.Provider>
  )
})

// Third person: someone who is neither you (first person, right) nor this thread (second person, left), such as log
// reaching into an artifact's thread. Centered between the two, with who it is from above it.
export const ThirdTurn = memo(function ThirdTurn({ message }: { message: Message }) {
  return (
    <div className="my-1 flex flex-col items-center gap-1" title={message.at ? new Date(message.at).toLocaleString() : undefined}>
      <span className="text-meta text-muted-foreground">from {message.by ?? "someone else"}</span>
      <div className={cn("rounded-bubble border border-dashed border-border bg-card px-3.5 py-2 text-chat leading-snug break-words text-foreground", measure)}>
        <Prose text={message.text} />
      </div>
    </div>
  )
})

export const MyTurn = memo(function MyTurn({ message }: { message: Message }) {
  return (
    <MessageBubble message={message} title={message.at ? new Date(message.at).toLocaleString() : undefined}>
      {message.text.trim() ? <Prose text={message.text} mine /> : null}
    </MessageBubble>
  )
})

// The transcript shows its last TURNS turns at first, and TURNS more each time Show earlier is tapped, so a long
// conversation doesn't lay out (and keep in memory) every message, markdown tree and live block at once.
const TURNS = 60

// A message sent while log is busy, waiting to be placed. A follow-up waits for the answer; Steer makes it
// join the running work after the current tool round instead.
// A note from the cel event watcher (events.mjs), not from the user: a small grey centered line per event or job report
// ("[job · 23:41:05 · cel(1.0) · BRIEF-x · todo x] done: DONE: …"), its screen excerpt and records hidden until tapped.
// Open or folded is kept by the message's id (lib/fold).
export const EventLine = memo(function EventLine({ id, text, queued }: { id: string; text: string; queued?: boolean }) {
  const [open, setOpen] = useFold(id)
  const mobile = useMobile()
  const body = text.replace(/\n\(Rexcel event watcher, not the user\.\)\s*$/, "").replace(/\n\(Rexcel jobs, not the user\.[^\n]*\)\s*$/, "")
  const heads = body.split("\n").filter((l) => l.startsWith("[event") || l.startsWith("[job"))
  const more = heads.length < body.split("\n").length
  return (
    <Collapsible
      open={more && open}
      onOpenChange={(o) => more && setOpen(o)}
      className={cn("my-1 flex flex-col items-center gap-0.5 px-4 text-center text-meta text-muted-foreground/80", mobile && "text-xs", queued && "opacity-60")}
    >
      <CollapsibleTrigger
        data-fold={more ? id : undefined}
        className={cn("max-w-full break-words", more ? "cursor-pointer hover:text-foreground" : "cursor-default")}
      >
        {heads.map((h, i) => {
          const cel = /\bcel\(([01]*\.[01]*)\)/.exec(h)?.[1]
          const worker = /\bworker=([\w.-]+)/.exec(h)?.[1] ?? /^\[job · [^·]+ · cel\([01]*\.[01]*\) · ([\w.-]+)/.exec(h)?.[1]
          return (
            <div key={i}>
              {h}
              {cel !== undefined && (
                <span
                  role="link"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation()
                    openCel({ label: cel, worker })
                  }}
                  onKeyDown={(e) => e.key === "Enter" && openCel({ label: cel, worker })}
                  className="ml-1.5 cursor-pointer text-brand-text underline-offset-2 hover:underline"
                >
                  watch
                </span>
              )}
            </div>
          )
        })}
        {queued && <div className="italic">queued</div>}
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <pre className="mt-1 max-w-full overflow-x-auto rounded-md bg-muted px-3 py-2 text-left font-mono text-meta whitespace-pre text-muted-foreground">
          {body}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  )
})

export function Typing({ turns }: { turns?: Turn[] }) {
  const a = useActivity(turns)
  const press = useRef<number>(undefined)
  const open = () => setRaw(true)
  const dots = (
    <div className="flex gap-1 py-1.5">
      {[0, 150, 300].map((d) => (
        <span key={d} className="size-2 animate-bounce rounded-full bg-muted-foreground/60" style={{ animationDelay: `${d}ms` }} />
      ))}
    </div>
  )
  if (!a) return <Bubble role="assistant">{dots}</Bubble>
  // The … bubble while log works: elapsed, the current step and the time since anything happened. Tap or hold it
  // for the raw view at its live end; if nothing has moved for a while it says so in plain words.
  return (
    <Bubble role="assistant">
      <button
        type="button"
        title="See what log is doing (raw view)"
        onClick={open}
        onPointerDown={() => (press.current = window.setTimeout(open, 500))}
        onPointerUp={() => clearTimeout(press.current)}
        onPointerLeave={() => clearTimeout(press.current)}
        onContextMenu={(e) => e.preventDefault()}
        className="flex flex-col items-start gap-0.5 py-0.5 text-left select-none max-md:min-h-11"
      >
        <span className="flex items-center gap-2">
          {dots}
          <span className="text-sm tabular-nums">… {a.elapsed}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {a.step}
          {a.since >= 3 && <span className="tabular-nums"> · {a.since}s since the last activity</span>}
        </span>
        {a.since >= 120 && <span className="text-xs text-amber-600 dark:text-amber-400">Quiet for {Math.floor(a.since / 60)} min: it may be stuck. Tap to look.</span>}
      </button>
    </Bubble>
  )
}

// What log is doing while it works, for the bubble: the elapsed time since the run began, the step in words, and
// seconds since anything last happened (a message arrived or the answer grew).
function useActivity(turns?: Turn[]) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const flat = (turns ?? []).slice(-3).flatMap((t) => ("messages" in t ? t.messages : [t.message]))
  const lastMsg = flat.at(-1)
  // The newest thing seen: client time of the last change, as the server's times may differ by the clock.
  const seen = useRef({ key: "", at: Date.now() })
  const key = `${lastMsg?.id}:${lastMsg?.tools?.length}`
  if (seen.current.key !== key) seen.current = { key, at: Date.now() }
  const started = useRef(0)
  if (!started.current) {
    const asked = [...flat].reverse().find((m) => m.role === "user" || m.role === "third")
    started.current = asked?.at && asked.at > Date.now() - 6 * 3600e3 ? asked.at : Date.now()
  }
  if (!turns) return undefined
  const tool = lastMsg?.role === "assistant" && !lastMsg.stopped ? lastMsg.tools?.at(-1) : undefined
  const step = tool ? `running ${tool.name}${tool.summary ? `: ${tool.summary.slice(0, 60)}` : ""}` : lastMsg?.role === "assistant" ? "thinking" : "waiting for the model"
  const sec = (ms: number) => Math.max(0, Math.round(ms / 1000))
  const e = sec(now - started.current)
  return { elapsed: `${Math.floor(e / 60)}:${String(e % 60).padStart(2, "0")}`, step, since: sec(now - seen.current.at) }
}

// ---- The transcript ----
// The main chat's and an artifact thread's scrolling, shared: where the view stays, the "New message" pill, Show
// earlier, and jumping to a message (a quote's original). main is the scrolling element, content what it scrolls.
// more/earlier: older messages still on the server (the main chat's), fetched when Show earlier runs out.
export function useTranscript({ messages, live, queue, more = false, earlier }: { messages: Message[]; live: { busy: boolean; text: string }; queue: Queued[]; more?: boolean; earlier?: (all?: boolean) => Promise<void> }) {
  const main = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // What log adds never moves the view, even at the bottom: a "New message" pill offers the way down instead. Only the user
  // moves it: the first load starts at the bottom, sending scrolls there, a reply's quote and the pill go to their
  // message. Sets scrollTop rather than scrollIntoView, which on iOS also scrolls the page and cuts off a touch scroll
  // in progress (such as in the contact card).
  //
  // Something above the view changing height (an image or live block loading, the view shrinking for the keyboard)
  // would push what the user is reading, and WebKit has no scroll anchoring (overflow-anchor), so do it here: remember an
  // element at the view's top edge (its bottom edge while at the bottom) and where it sat, and after any change put
  // it back there. Chrome's own anchoring is off so the two don't both correct.
  const anchor = useRef<{ els: globalThis.Element[]; offsets: number[]; bottom: boolean }>(undefined)
  const edgeOf = (el: globalThis.Element, view: DOMRect, bottom: boolean) => el.getBoundingClientRect().top - (bottom ? view.bottom : view.top)
  const record = () => {
    const el = main.current
    const box = content.current
    // Hidden (a thread behind the Artifact tab on a phone): nothing to remember.
    if (!el || !box || !el.clientHeight) return
    const view = el.getBoundingClientRect()
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 4
    const y = bottom ? view.bottom - 2 : view.top + 2
    // The innermost element at the edge, then its ancestors, so a change inside a long message above the edge
    // still counts; if React replaces the innermost one, the next still in the page stands in.
    const els: globalThis.Element[] = []
    for (const x of [0.5, 0.25, 0.75]) {
      for (let e = document.elementFromPoint(view.left + view.width * x, y); e && e !== box && box.contains(e); e = e.parentElement) els.push(e)
      if (els.length) break
    }
    if (!els.length) {
      // The edge falls in a gap between messages: the nearest message across it.
      const all = [...box.querySelectorAll("[data-msg],[data-log]")]
      const near = bottom ? all.filter((e) => e.getBoundingClientRect().top < y).at(-1) : all.find((e) => e.getBoundingClientRect().bottom > y)
      if (near) els.push(near)
    }
    anchor.current = els.length ? { els, bottom, offsets: els.map((e) => edgeOf(e, view, bottom)) } : undefined
  }
  const restore = () => {
    const el = main.current
    const a = anchor.current
    if (!el || !a) return
    const i = a.els.findIndex((e) => e.isConnected)
    if (i < 0) return
    const delta = edgeOf(a.els[i], el.getBoundingClientRect(), a.bottom) - a.offsets[i]
    if (Math.abs(delta) >= 1) el.scrollTop += delta
  }
  // The pill: the newest of log's messages (or its answer streaming in) starts below the view and the user hasn't seen it.
  // Seen once its start has been in view. An answer seen while streaming stays seen when it lands as a message.
  const seen = useRef<string>(undefined)
  const [pill, setPill] = useState(false)
  const newest = () => [...(content.current?.querySelectorAll<HTMLElement>("[data-log]") ?? [])].at(-1)
  const check = () => {
    const el = main.current
    const last = newest()
    if (!el || !last) return setPill(false)
    if (!el.clientHeight) return
    const key = last.dataset.log!
    if (seen.current === "live" && key !== "live") seen.current = key
    if (seen.current === key) return setPill(false)
    // Its start in view means a couple of lines of it, not a sliver at the bottom edge.
    const view = el.getBoundingClientRect()
    const below = last.getBoundingClientRect().top > view.bottom - Math.min(120, view.height / 4)
    if (!below) seen.current = key
    setPill(below)
  }
  // A view hidden when it should have gone to the bottom (the first load of a thread behind its tab) goes there once shown.
  const owedBottom = useRef(false)
  const settle = () => {
    if (owedBottom.current && main.current?.clientHeight) return toBottom()
    restore()
    record()
    check()
  }
  const toBottom = () => {
    const el = main.current
    if (!el) return
    owedBottom.current = !el.clientHeight
    el.scrollTop = el.scrollHeight
    record()
    check()
  }
  const toNewest = () => {
    const el = main.current
    const last = newest()
    if (!el || !last) return
    seen.current = last.dataset.log
    setPill(false)
    el.scrollTo({ top: el.scrollTop + last.getBoundingClientRect().top - el.getBoundingClientRect().top - 12, behavior: "smooth" })
  }
  useEffect(() => {
    // Content that changes size on its own (a live block sizing itself, an image loading), and the view itself
    // (the keyboard, rotating the phone).
    const ro = new ResizeObserver(settle)
    ro.observe(main.current!)
    ro.observe(content.current!)
    return () => ro.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // The user's own message: the newest of their, or a new one queued. The first messages to arrive are the first load.
  const mine = messages.filter((m) => m.role === "user").at(-1)?.id
  const queued = queue.map((q) => q.id).join(" ")
  const last = useRef<{ mine?: number; queued: string }>(undefined)
  useLayoutEffect(() => {
    const before = last.current
    if (!messages.length && !queue.length) return
    last.current = { mine, queued }
    const added = before && queue.some((q) => !before.queued.split(" ").includes(q.id))
    if (!before || (mine !== undefined && mine !== before.mine) || added) toBottom()
    else settle()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, live, queue, mine, queued])

  const turns = useMemo(() => toTurns(messages), [messages])
  const [shown, setShown] = useState(TURNS)
  // Showing earlier turns keeps what was on screen where it was: hold the distance from the bottom across the render.
  const fromBottom = useRef<number>(undefined)
  const jumpTo = useRef<number>(undefined)
  const grow = (n: number) => {
    const el = main.current!
    fromBottom.current = el.scrollHeight - el.scrollTop
    setShown(n)
  }
  // Older turns come from the server once the ones the view has run out.
  const loading = useRef(false)
  const showEarlier = async () => {
    if (loading.current) return
    loading.current = true
    try {
      if (more && turns.length < shown + TURNS) await earlier?.()
    } finally {
      loading.current = false
    }
    grow(shown + TURNS)
  }
  const find = (id: number) => content.current?.querySelector<HTMLElement>(`[data-msg="${id}"] [data-bubble]`)
  useLayoutEffect(() => {
    const el = main.current
    const target = jumpTo.current !== undefined && find(jumpTo.current)
    if (target) flash(target, false)
    else if (el && fromBottom.current !== undefined) el.scrollTop = el.scrollHeight - fromBottom.current
    fromBottom.current = undefined
    jumpTo.current = undefined
    // Where the view is now is what to keep.
    record()
    check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown])
  // A message of this transcript: scrolled to and lit up, after showing everything if it is older than what's shown.
  const showAll = useRef<(id: number) => void>(undefined)
  showAll.current = async (id: number) => {
    if (shown === Infinity && !more) return
    if (more) await earlier?.(true)
    jumpTo.current = id
    grow(Infinity)
  }
  // A message inside a folded latent run (foldLatent) opens its run first.
  const openRun = useRef<(id: number) => boolean>(undefined)
  openRun.current = (id: number) => {
    if (!latentOn) return false
    const has = (t: Turn) => (t.role === "assistant" ? t.messages.some((m) => m.id === id) : t.message.id === id)
    const run = foldLatent(turns.slice(-shown)).find((x): x is Fold => "key" in x && x.turns.some(has))
    if (!run) return false
    setFold(run.key, true)
    requestAnimationFrame(() => requestAnimationFrame(() => (find(id) ? flash(find(id)!) : showAll.current?.(id))))
    return true
  }
  const jump = useCallback((id: number) => {
    const el = find(id)
    if (el) flash(el)
    else if (!openRun.current?.(id)) showAll.current?.(id)
  }, [])
  const onScroll = () => {
    record()
    check()
  }
  return { main, content, onScroll, pill, toNewest, turns, shown, hasEarlier: turns.length > shown || more, showEarlier, jump }
}

// The answer still streaming in, shown inside the current turn, above its steps.
export function Pending({ live, turns }: { live: { busy: boolean; text: string }; turns?: Turn[] }) {
  const mobile = useMobile()
  if (!live.busy) return null
  return live.text ? (
    <div data-log="live">
      <Bubble role="assistant" wide={widthOf(live.text, mobile)}>
        <Prose text={live.text} caret />
      </Bubble>
    </div>
  ) : (
    <Typing turns={turns} />
  )
}

// What a transcript shows inside its content: Show earlier, the last `shown` turns, the answer streaming in, and
// what waits in the queue. retry/onSteer: the conversation's own.
export function Transcript({ t, live, queue, retry, onSteer }: { t: ReturnType<typeof useTranscript>; live: { busy: boolean; text: string }; queue: Queued[]; retry: () => void; onSteer?: (id: string) => void }) {
  const mobile = useMobile()
  const { turns, shown } = t
  const pending = live.busy && <Pending live={live} turns={turns} />
  // With the latent flag, runs of latent messages and their quiet replies fold into one row each (foldLatent).
  const items = useMemo(() => (latentOn ? foldLatent(turns.slice(-shown)) : turns.slice(-shown)), [turns, shown])
  // One turn, as it renders without the flag; newest: the transcript's last turn (the one an answer streams into).
  const one = (turn: Turn, newest: boolean) =>
    turn.role === "event" ? (
      <EventLine key={turn.message.id} id={`msg:${turn.message.id}`} text={turn.message.text} />
    ) : turn.role === "third" ? (
      <ThirdTurn key={turn.message.id} message={turn.message} />
    ) : turn.role === "user" ? (
      (turn.message.text.trim() || !!turn.message.images?.length) && <MyTurn key={turn.message.id} message={turn.message} />
    ) : (
      <AssistantTurn key={turn.messages[0].id} messages={turn.messages} tail={newest && pending} retry={newest ? retry : undefined} />
    )
  const last = items.at(-1)
  const folded = !!last && "key" in last
  return (
    <>
      {t.hasEarlier && (
        <Button
          variant="secondary"
          size="xs"
          onClick={() => t.showEarlier()}
          className={cn("mx-auto mb-2 rounded-full px-3 font-normal text-muted-foreground", mobile && "h-11 px-4 text-sm")}
        >
          Show earlier
        </Button>
      )}
      {items.map((item) =>
        "key" in item ? (
          <LatentRun key={item.key} fold={item}>
            {item.turns.map((turn) => one(turn, false))}
          </LatentRun>
        ) : (
          one(item, item === last)
        ),
      )}
      {(turns.at(-1)?.role !== "assistant" || folded) && pending}
      {queue.map((q) =>
        q.event ? (
          <EventLine key={q.id} id={`queued:${q.id}`} text={q.text} queued />
        ) : q.by ? (
          <div key={q.id} className="opacity-60">
            <ThirdTurn message={{ id: -1, role: "third", text: q.text, by: q.by } as Message} />
          </div>
        ) : (
          <QueuedBubble key={q.id} item={q} onSteer={onSteer} />
        ),
      )}
    </>
  )
}

// The "↓ New message" pill, above the composer: the transcript's newest answer starts below the view.
export function NewMessagePill({ t }: { t: ReturnType<typeof useTranscript> }) {
  const mobile = useMobile()
  if (!t.pill) return null
  return (
    <Button
      variant="outline"
      onClick={t.toNewest}
      className={cn(
        "absolute bottom-full left-1/2 mb-2 h-auto -translate-x-1/2 rounded-full bg-background px-3 py-1 text-xs font-normal text-muted-foreground shadow-md animate-in fade-in hover:bg-background dark:border-border dark:bg-background dark:hover:bg-background",
        mobile && "min-h-9 px-4 text-sm active:text-foreground",
      )}
    >
      ↓ New message
    </Button>
  )
}
