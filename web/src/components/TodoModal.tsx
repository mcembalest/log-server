// The Todos system: the list (its top-bar icon, #todos), grouped by whose move it is (Your move, Log's move with
// each item's live line, Someday folded; done folded into Done today and a Logbook), and one todo's own modal (#todo/<id>): what
// was done (log's outcome line) first, then the gate (the question; the buttons from the gate's record; then, under a quiet "written by a thread" rule, the thread's why and options, folded, with no live blocks), its status and next step, its sub-todos (each a modal stacked on it), its
// worker's cel live, the user's [todo <id>] messages, and "Work done": a row per job (cel, brief, when, its result line), then
// the commits whose Todo: trailer names it (unlanded ones folded). Steering never edits the list: a gate's answer
// or the text box sends an ordinary chat message as the user, tagged "[todo <id>] …", and log updates the list with its todo
// tool. (No Do this next / Pause / Drop / Split / Edit row.)
// Safety (todos.mjs, events.mjs): a todo whose worker kept failing shows a quiet #ERR in its row and modal, with the why
// and the attempts in the modal. Gates parked after
// parkDays are listed under Parked, after the others, still answerable, and not counted.
// A tap shows at once: the server writes the user's word onto the todo as `pending` the moment
// it gets it, and the Todos thread's next write clears it. A pending gate no longer waits on them (not amber, not
// counted); its row shows a spinner in place of its mark and "✓ X · time · being handled", the same line the
// modal shows. Left 30 min, it turns into `unhandled` ("not handled") and the gate waits on him again.
import { lazy, Suspense, useEffect, useState } from "react"
import { Check, ChevronDown, ChevronRight, Info, LoaderCircle, SendHorizontal, Star, User } from "lucide-react"
import Markdown from "react-markdown"
import type { MarkdownSetup } from "@/components/FileViewer"
import { Fold } from "@/components/Fold"
import { Modal } from "@/components/Modal"
import { SystemIcon } from "@/components/systems"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { HoldupLine, useTodosLive } from "@/components/HoldupLine"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Input } from "@/components/ui/input"
import { fileTarget, openFile } from "@/lib/files"
import { REVIEW, reviewAnswer, type ReviewPick } from "@/lib/review"
import { useMobile } from "@/lib/mobile"
import { closeAll, openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"
import { gateView, tapLabel } from "@/lib/tap"
import { groupTodos, isMine, lastSeen, parkedOf, simpleGroups } from "@/lib/briefing"
import { compactDur, formatHoldup, type Live } from "@/lib/holdup"
export type { Live }
export { groupTodos, isMine, parkedOf, simpleGroups }
import { Num } from "@/components/Num"
import { CostPill } from "@/components/CostPill"
import { CostAlert } from "@/components/CostAlert"
import { ackCost, costKey, usd } from "@/lib/cost"
import { useTodoCostJobs, useTodoCosts } from "@/lib/todoCost"
import { Item } from "@/components/ui/item"
import { toast } from "sonner"

const WorkerCel = lazy(() => import("@/components/Sheet").then((m) => ({ default: m.WorkerCel })))

export type Todo = {
  id: string
  text: string
  status: "pending" | "active" | "done"
  parent?: string
  next?: string
  worker?: string
  gate?: string
  choices?: string[]
  outcome?: string
  detail?: string // a gate's why and options, markdown, behind a tap
  spans?: [number, number | null][]
  gateAt?: number // when the gate opened (server-held)
  parked?: boolean // a gate left longer than parkDays: listed apart, out of the counts
  error?: { why: string; at: number; attempts: { at: number; cel: string; result: "ok" | "fail"; why: string }[] } // #ERR
  pending?: Tap // the user's word, sent and not yet acted on by the Todos thread
  unhandled?: Tap // a pending tap left 30 min with no change
  // all optional, so an older server's list still reads
  who?: "max" | "log" // whose move it is; an open gate is the user's anyway
  due?: string // YYYY-MM-DD
  someday?: boolean // kept, folded under Quiet
  priority?: boolean // the user's star (modal header): floats to Today / the top of Log's move; server clears it when done
  reviewed?: number // when the weekly review last covered it
  review?: string[] // on the weekly review gate: the ids it asks keep / someday / drop about
  created?: number
  done?: number
  touched?: number // when it last changed (server-held)
  // the "Still worth it?" gate the server opens at $100 (once) and at a cap
  costAlertAt?: number // when the $100 gate opened (server-held; never twice)
  costGate?: boolean // this gate is the cost gate
  cap?: number // dollars: after "Cap at $N", gates again when the cost reaches it
  owner?: number | "main" // briefs/BRIEF-coord.md: the thread that answers for it (a thread id, or the main chat)
  waits?: string // the id of the todo this one waits on (todos.mjs; may be absent)
  retry?: { why: string; n: number } // a gate that re-requests after a failed land or job (the server may add it; may be absent)
}
type Tap = { text: string; at: number }
type Message = { id: number; role: "user" | "assistant"; at?: number; text: string }
type Commit = { repo: string; hash: string; at: number; subject: string; files: string[]; copies?: number; landed?: boolean }
type Job = { id: string; cel?: string; brief?: string; start?: number; end?: number; outcome?: string; result?: string; verdict?: { outcome?: string; result?: string } }
type Detail = {
  messages: Message[]
  jobs?: Job[]
  commits: Commit[]
  worker?: { name: string; block?: string }
}

export function Mark({ status }: { status: Todo["status"] }) {
  if (status === "done")
    return (
      <span className="grid size-4 shrink-0 place-items-center rounded-full bg-brand text-white">
        <Check className="size-2.5" strokeWidth={3.5} />
      </span>
    )
  return (
    <span className={cn("grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]", status === "active" ? "border-brand" : "border-muted-foreground/40")}>
      {status === "active" && <span className="size-1.5 animate-pulse rounded-full bg-brand" />}
    </span>
  )
}

// #ERR: its worker failed again and again (events.mjs); the modal says why. Quiet, in the destructive tone.
export function Err({ error }: { error?: Todo["error"] }) {
  if (!error) return null
  return (
    <span title={error.why} className="ml-1.5 inline-block rounded-full border border-destructive/40 px-1.5 align-[1px] font-mono text-[11px] leading-4 font-normal text-destructive">
      #ERR
    </span>
  )
}

// The status mark, or while the user's tap is being handled a spinner in its place.
export function TodoMark({ t }: { t: Todo }) {
  if (t.pending) return <LoaderCircle aria-label="being handled" className="size-4 shrink-0 animate-spin text-brand" />
  return <Mark status={t.status} />
}

// The user's last tap on a todo, in one line: "✓ Keep · 9:02 · being handled" (or "not handled" after 30 min). The gate in the
// modal and the list row say it the same way.
export function Tapped({ t, className, tap = t.pending ?? t.unhandled, handled = !!t.pending }: { t: Todo; className?: string; tap?: Tap; handled?: boolean }) {
  if (!tap) return null
  return (
    <span data-tap={handled ? "pending" : "unhandled"} className={cn("text-note text-muted-foreground", className)}>
      ✓ <strong className="font-medium text-foreground">{tapLabel(tap.text)}</strong> · {clock(tap.at)} ·{" "}
      {handled ? "being handled" : <span className="text-destructive">not handled</span>}
    </span>
  )
}

export const openTodo = (id: string) => openModal({ kind: "todo", id })

function clock(at?: number) {
  return at ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""
}

// What was done: one row per job (cel, brief, its result line), then the landed commits; unlanded ones fold away.
function Work({ todo, detail }: { todo: Todo; detail?: Detail }) {
  if (!detail) return null
  const jobs = detail.jobs ?? []
  const landed = detail.commits.filter((c) => c.landed !== false)
  const unlanded = detail.commits.filter((c) => c.landed === false)
  return (
    <Part label="Work done">
      {!jobs.length && !detail.commits.length && <div className="text-note text-muted-foreground">No recorded work yet.</div>}
      {jobs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {jobs.map((j) => {
            const line = (j.result ?? j.verdict?.result ?? j.outcome ?? "")
            const failed = /^FAILED/.test(line) || j.outcome === "FAILED"
            return (
              <div key={j.id} className="text-note">
                <div className="flex flex-wrap gap-x-2">
                  {j.cel && <span className="font-mono text-xs leading-5">cel({j.cel})</span>}
                  {j.brief && <span className="font-mono text-xs leading-5 text-muted-foreground">{j.brief}</span>}
                  {j.start && (
                    <span className="text-xs leading-5 whitespace-nowrap text-muted-foreground tabular-nums">
                      {dayName(j.start)}, {clock(j.start)}
                    </span>
                  )}
                </div>
                {line && <div className={cn("min-w-0 break-words", failed && "text-destructive")}>{line}</div>}
              </div>
            )
          })}
        </div>
      )}
      {landed.length > 0 && <Commits commits={landed} />}
      {unlanded.length > 0 && (
        <Fold id={`todo:${todo.id}:unlanded`} label={`${unlanded.length} not landed`}>
          <div className="mt-1.5">
            <Commits commits={unlanded} />
          </div>
        </Fold>
      )}
    </Part>
  )
}

function useNow() {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(t)
  }, [])
  return now
}

// The single-todo modal's Now (the holdup: what it waits on) and Plan (its next step), open todos only.
function Now({ todo, live }: { todo: Todo; live?: Live }) {
  const now = useNow()
  const shown = formatHoldup(live, todo, now, "modal")
  if (!shown && !todo.next) return null
  return (
    <>
      {shown && (
        <Part label="Now">
          <HoldupLine live={live} todo={todo} now={now} variant="modal" />
        </Part>
      )}
      {todo.next && (
        <Part label="Plan">
          <div className="text-note text-muted-foreground">{todo.next}</div>
        </Part>
      )}
    </>
  )
}

function Part({ label, group, children }: { label: string; group?: string; children: React.ReactNode }) {
  return (
    <section data-group={group} className="flex flex-col gap-1.5">
      <div className="text-meta font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      {children}
    </section>
  )
}

// A commit: repo, short hash and subject; its files open in the viewer.
function Commits({ commits }: { commits: Commit[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {commits.map((c) => (
        <div key={c.repo + c.hash} className="text-note">
          <div className="flex gap-2">
            <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground">{c.hash}</span>
            <span className="line-clamp-2 min-w-0">
              {c.subject} <span className="text-xs text-muted-foreground">{c.repo.split("/").pop()}</span>
            </span>
          </div>
          <div className="flex flex-wrap gap-x-2 pl-[3.75rem] text-xs">
            {c.files.map((f) => (
              <button key={f} onClick={() => openFile(`${c.repo}/${f}`)} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                {f.split("/").pop()}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// Messages; tapping one closes every modal and jumps to it in the chat.
function Messages({ messages, open }: { messages: Message[]; open: (id: number) => void }) {
  return (
    <div className="-mx-1.5 flex flex-col">
      {messages.map((m) => (
        <Item asChild key={m.id} className="flex-nowrap items-start gap-2 rounded-lg border-0 px-1.5 py-1 text-note! transition-none hover:bg-muted">
        <button onClick={() => open(m.id)} className="text-left">
          <span className={cn("w-7 shrink-0 font-medium", m.role === "user" ? "text-brand-text" : "text-muted-foreground")}>{m.role === "user" ? "me" : "log"}</span>
          <span className="line-clamp-2 min-w-0 flex-1">{m.text}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{clock(m.at)}</span>
        </button>
        </Item>
      ))}
    </div>
  )
}

// A gate's detail is markdown; a thread may also write <details><summary>…</summary>…</details> for a section hidden by default
// (shown raw, they read as tags). react-markdown shows raw HTML as text and we add no rehype-raw, so each block becomes
// a Fold, the same collapsed section as the detail itself. Anything else HTML-shaped stays text.
const DETAILS = /<details>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>/g
// Pictures in a detail are drawn for a 390px phone, so on a laptop they would fill the panel: there, at most half the screen high;
// on a phone, full width as drawn. Centred; a tap opens the full image in the file viewer (Back returns).
function DetailImg({ src, alt }: { src?: string; alt?: string }) {
  const target = typeof src === "string" ? fileTarget(src) : undefined
  const img = <img src={src} alt={alt ?? ""} className="mx-auto block h-auto w-auto max-w-full rounded-lg sm:max-h-[50vh]" />
  if (!target) return img
  return (
    <button type="button" className="my-1 block w-full cursor-zoom-in" title="Open full size" aria-label={`Open ${alt || "the picture"} full size`} onClick={() => openFile(target)} data-detail-img>
      {img}
    </button>
  )
}

// No live blocks here: a ```live fence in a gate's or todo's detail is plain code, never a
// frame, so nothing a thread wrote can run, grow or lie over the gate. Qcards stay in chat replies and artifacts.
function Detail({ text, md, id }: { text: string; md: MarkdownSetup; id: string }) {
  const out: React.ReactNode[] = []
  const components = {
    ...md.components,
    pre: ({ node, ...props }: React.ComponentProps<"pre"> & { node?: unknown }) => <pre {...props} data-inert />,
    img: ({ src, alt }: React.ComponentProps<"img">) => <DetailImg src={typeof src === "string" ? src : undefined} alt={alt} />,
  }
  let at = 0
  let n = 0
  const prose = (s: string) => s.trim() && (
    <Markdown key={`m${n++}`} components={components} remarkPlugins={md.plugins}>
      {s}
    </Markdown>
  )
  for (const m of text.matchAll(DETAILS)) {
    out.push(prose(text.slice(at, m.index)))
    const k = n++
    out.push(
      <Fold key={`f${k}`} id={`${id}:${k}`} label={(m[1] ?? "More").replace(/<[^>]+>/g, "").trim()} className="my-1">
        <Detail text={m[2]} md={md} id={`${id}:${k}`} />
      </Fold>,
    )
    at = m.index + m[0].length
  }
  out.push(prose(text.slice(at)))
  return <>{out}</>
}

// The owning thread's name, for a todo's detail only (GET /api/rooms: the rooms and artifacts the thread ids name).
function useOwnerName(owner: Todo["owner"]) {
  const [name, setName] = useState<string>()
  useEffect(() => {
    if (owner === undefined) return setName(undefined)
    if (owner === "main") return setName("the main chat")
    let alive = true
    fetch("/api/rooms")
      .then((r) => (r.ok ? r.json() : undefined))
      .then((d: { rooms?: { id: number; title: string }[]; artifacts?: { id: number; title: string }[] } | undefined) => {
        const t = [...(d?.rooms ?? []), ...(d?.artifacts ?? [])].find((x) => x.id === owner)
        if (alive) setName(t?.title ?? `thread ${owner}`)
      })
      .catch(() => alive && setName(`thread ${owner}`))
    return () => {
      alive = false
    }
  }, [owner])
  return name
}

// inThread: pinned above its owner's thread (TodoPin), whose composer is how the user talks about it, so no field of its own.
function Body({ todo, todos, live, md, mobile, send, jump, close, inThread }: { todo: Todo; todos: Todo[]; live?: Live; md: MarkdownSetup; mobile: boolean; send: (text: string) => Promise<unknown>; jump: (id: number) => void; close: () => void; inThread?: boolean }) {
  const [detail, setDetail] = useState<Detail>()
  const [text, setText] = useState("")
  // Refetched when the todo changes (log's tool rewrote it), and every 15s while open for the time and cost.
  const key = JSON.stringify(todo)
  useEffect(() => {
    let alive = true
    const load = () =>
      fetch(`/api/todos/${encodeURIComponent(todo.id)}`)
        .then((r) => (r.ok ? r.json() : undefined))
        .then((d) => alive && d && setDetail(d))
        .catch(() => {})
    load()
    const t = setInterval(load, 15000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [todo.id, key])
  const tag = `[todo ${todo.id}]`
  const costs = useTodoCosts()
  // The user's answer to the gate as this view knows it before the server's broadcast: set the instant they tap (optimistic),
  // dropped if the request fails. `changing`: "Change answer" was pressed, so the buttons are back. `busy`: a request is out.
  const [local, setLocal] = useState<Tap>()
  const [changing, setChanging] = useState(false)
  const [busy, setBusy] = useState(false)
  // A new gate, or the thread clearing the tap, starts the gate over.
  useEffect(() => {
    setLocal(undefined)
    setChanging(false)
  }, [todo.gate, !!todo.pending])
  // One tap: the ✓ shows at once, every button is dead until the request settles, and a failure puts it all back.
  const tap = async (word: string, go: () => Promise<unknown>) => {
    if (busy) return
    const was = changing
    setBusy(true)
    setLocal({ text: word, at: Date.now() })
    setChanging(false)
    const r = await go().catch(() => undefined)
    setBusy(false)
    if (!(r instanceof Response && r.ok)) {
      setLocal(undefined)
      setChanging(was)
    }
  }
  const say = async (s: string) => {
    // The server marks the todo pending at once, so the list itself shows the tap; a toast only when it failed.
    const r = await send(`${tag} ${s}`).catch(() => undefined)
    if (!(r instanceof Response && r.ok)) toast.error("Not sent")
    // Answering "Still worth it?" with Keep going or Cap acknowledges the todo's ! too.
    else if (todo.costGate && /^(Keep going|Cap at)/.test(s) && costs[todo.id]) void ackCost(costKey("todo", todo.id), costs[todo.id])
    return r
  }
  const children = todos.filter((t) => t.parent === todo.id)
  const big = mobile ? "h-9" : undefined
  const open = (id: number) => {
    close()
    setTimeout(() => jump(id), 300)
  }
  const owner = useOwnerName(todo.owner)
  const server = todo.pending ?? todo.unhandled
  const shown = local && (!server || local.at >= server.at) ? local : server
  const view = gateView(todo, shown, changing, busy)
  const buttons = (
    <div className="flex flex-wrap gap-1.5">
      {view.buttons?.map((c) => (
        <Choice key={c.label} {...c} big={big} onClick={() => void tap(c.word, () => say(c.word))} />
      ))}
    </div>
  )
  // What the thread wrote.
  const threadDetail = (todo.detail ?? "").trim()
  return (
    <div className="flex flex-col gap-5 px-4 pt-3 pb-5">
      {todo.outcome && <div className="text-chat leading-snug">{todo.outcome}</div>}
      {todo.outcome && <Work todo={todo} detail={detail} />}
      {owner && !inThread && <div className="-mt-3 text-note text-muted-foreground">Owner: {owner}</div>}
      {todo.status === "done" && todo.done && (
        <div className="-mt-3 text-note text-muted-foreground">
          {todo.text} · done {dayName(todo.done)}, {clock(todo.done)}
        </div>
      )}
      {todo.error && (
        <div className="flex flex-col gap-1.5 rounded-xl border border-destructive/30 px-3 py-2 text-note">
          <div>
            <span className="font-mono text-xs text-destructive">#ERR</span> {todo.error.why}
          </div>
          <div className="flex flex-col gap-0.5 text-xs text-muted-foreground tabular-nums">
            {todo.error.attempts.map((a) => (
              <div key={a.at} className="flex gap-2">
                <span className="shrink-0">{clock(a.at)}</span>
                <span className="shrink-0">cel({a.cel})</span>
                <span className="min-w-0 break-words">{a.why}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {!todo.gate && threadDetail && (
        <Part label="Detail">
          <div className={cn(md.className, "max-w-none text-note")}>
            <Detail text={threadDetail} md={md} id={`todo:${todo.id}:why`} />
          </div>
        </Part>
      )}
      {todo.gate && (
        <div data-gate={todo.pending ? "pending" : "open"} className={cn("flex flex-col gap-2 rounded-xl border px-3 py-2 text-note", todo.pending ? "border-border bg-muted/40" : "border-amber-500/50 bg-amber-500/5")}>
          <div>{todo.gate}</div>
          {view.answered && shown ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Tapped t={todo} tap={shown} handled={shown !== todo.unhandled} />
              <Button size="sm" variant="ghost" className={cn("h-7 px-2 text-muted-foreground", big)} onClick={() => setChanging(true)}>
                Change answer
              </Button>
            </div>
          ) : view.buttons ? (
            buttons
          ) : (
            <Review gate={todo} todos={todos} big={big} send={(s) => send(s)} />
          )}
          {threadDetail && (
            // The thread's words: after the buttons, under a quiet rule, folded, and drawn only inside their own box.
            <div data-thread-detail className="relative isolate flex flex-col gap-1 overflow-hidden [contain:paint]">
              <div className="flex items-center gap-2 text-meta text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                <span>written by a thread</span>
                <span className="h-px flex-1 bg-border" />
              </div>
              <Fold id={`todo:${todo.id}:why`} label="Why this, and the options">
                <div className={cn(md.className, "mt-1.5 max-w-none text-note")}>
                  <Detail text={threadDetail} md={md} id={`todo:${todo.id}:why`} />
                </div>
              </Fold>
            </div>
          )}
        </div>
      )}
      {todo.status !== "done" && <Now todo={todo} live={live} />}
      {!todo.outcome && <Work todo={todo} detail={detail} />}
      {!todo.gate && <Tapped t={todo} className="-mt-2" />}
      {!inThread && <form
        className="flex items-center gap-2"
        onSubmit={async (e) => {
          e.preventDefault()
          if (!text.trim()) return
          const r = await say(text.trim())
          if (r instanceof Response && r.ok) setText("")
        }}
      >
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{tag}</span>
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Tell log about this todo" enterKeyHint="send" className="h-9 rounded-full text-base md:text-sm" />
        <Button type="submit" size="icon" aria-label="Send" className="shrink-0 rounded-full bg-brand text-white hover:bg-brand/90">
          <SendHorizontal />
        </Button>
      </form>}
      {children.length > 0 && (
        <Part label="Parts">
          <div className="-mx-1.5 flex flex-col">
            {children.map((c) => (
              <Item asChild key={c.id} className="flex-nowrap items-start gap-2.5 rounded-lg border-0 px-1.5 py-1.5 text-note! transition-none hover:bg-muted">
              <button onClick={() => openTodo(c.id)} className="text-left">
                <span className="pt-px">
                  <TodoMark t={c} />
                </span>
                <span>
                  <span className={cn(c.status === "done" && "text-muted-foreground line-through decoration-muted-foreground/40")}>{c.text}</span>
                  <Err error={c.error} />
                </span>
              </button>
              </Item>
            ))}
          </div>
        </Part>
      )}
      {(todo.worker || (todo.status === "active" && detail?.worker?.block)) && (
        <Part label="Worker">
          <Suspense fallback={null}>
            <WorkerCel worker={todo.worker ?? detail?.worker?.name ?? ""} block={detail?.worker?.block} />
          </Suspense>
        </Part>
      )}
      <Cost todo={todo} parts={children.length > 0} />
      {!!detail?.messages.length && (
        <Part label="Said about it">
          <Messages messages={detail.messages} open={open} />
        </Part>
      )}
    </div>
  )
}

// What the todo has cost (its jobs and its parts', each once; GET /api/cost/items): the pill beside the exact dollars,
// and one folded line per job (cel, brief, cost), biggest first. Nothing at all when it has no cost.
function Cost({ todo, parts }: { todo: Todo; parts: boolean }) {
  const cost = useTodoCosts()[todo.id]
  const jobs = useTodoCostJobs(todo.id, cost)
  if (!(cost > 0)) return null
  return (
    <Part label="Cost">
      <div data-cost className="flex flex-wrap items-center gap-x-2 gap-y-1 text-note">
        <CostPill cost={cost} />
        <Num q="todo-cost" args={{ todo: todo.id }} className="font-medium tabular-nums">{usd(cost)}</Num>
        <span className="text-muted-foreground">
          at API list price{parts ? ", parts included" : ""}
          {todo.cap ? ` · capped at ${usd(todo.cap)}` : ""}
        </span>
      </div>
      {!!jobs?.length && (
        <Fold id={`todo:${todo.id}:cost`} trigger="text-note" label={jobs.length === 1 ? "1 job" : `${jobs.length} jobs`}>
          <div className="mt-1 flex flex-col gap-0.5 text-note">
            {jobs.map((j) => (
              <div key={j.id} data-cost-job={j.id} className="flex gap-2">
                <span className="shrink-0 text-brand-text">{j.cel ? `cel(${j.cel})` : "job"}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground" title={j.brief}>
                  {j.name ?? j.id}
                </span>
                <span className="shrink-0 tabular-nums">{usd(j.usd)}</span>
              </div>
            ))}
          </div>
        </Fold>
      )}
    </Part>
  )
}

// A gate's answer button. A pressed one (a check, a ring) is inert, as is every one while a tap is in flight; only
// "Change answer" brings the others back. Not now is always an outline, never the brand fill.
function Choice({ label, pressed, quiet, disabled, big, className, onClick }: { label: string; pressed: boolean; quiet: boolean; disabled?: boolean; big?: string; className?: string; onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant={quiet ? "outline" : "default"}
      aria-pressed={pressed}
      disabled={disabled}
      className={cn(!quiet && "bg-brand text-white hover:bg-brand/90", pressed && "shadow-inner ring-2 ring-brand/40 ring-offset-1 ring-offset-background", big, className)}
      onClick={disabled ? undefined : onClick}
    >
      {pressed && <Check />}
      {label}
    </Button>
  )
}

// The weekly review gate (pick 6): each item it asks about with its own keep / someday / drop (keep to start), and one
// Send that answers them all in one message (lib/review). An id no longer on the list is shown by its id.
function Review({ gate, todos, big, send }: { gate: Todo; todos: Todo[]; big?: string; send: (text: string) => Promise<unknown> }) {
  const ids = gate.review ?? []
  const [picks, setPicks] = useState<Record<string, ReviewPick>>({})
  const sent = async () => {
    const r = await send(reviewAnswer(gate.id, ids, picks)).catch(() => undefined)
    if (!(r instanceof Response && r.ok)) toast.error("Not sent")
  }
  return (
    <div data-review className="flex flex-col gap-2">
      {ids.map((id) => {
        const t = todos.find((x) => x.id === id)
        return (
          <div key={id} data-review-item={id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <button onClick={() => t && openTodo(id)} className="min-w-0 flex-1 basis-40 text-left hover:underline">
              {t?.text ?? id}
              {t && <span className="ml-1.5 text-xs text-muted-foreground">quiet {ago(Date.now() - lastSeen(t))}</span>}
            </button>
            <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={picks[id] ?? "keep"} onValueChange={(v) => v && setPicks((p) => ({ ...p, [id]: v as ReviewPick }))} aria-label={`Keep, someday or drop: ${t?.text ?? id}`}>
              {REVIEW.map((c) => (
                <ToggleGroupItem key={c} value={c} className={cn("px-2.5 text-xs data-[state=on]:bg-brand data-[state=on]:text-white", big)}>
                  {c}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        )
      })}
      <Button size="sm" className={cn("self-start bg-brand text-white hover:bg-brand/90", big)} onClick={sent} data-review-send>
        <SendHorizontal />
        Send
      </Button>
    </div>
  )
}

// Open gates: todos that wait on the user. The menu bar counts the same ones (/api/needs). Parked ones are apart.
// Ones they have just answered (pending) don't wait on them: they sit with Log's move.
export const gatesOf = (todos: Todo[]) => todos.filter((t) => t.gate && t.status !== "done" && !t.parked && !t.pending)

// ---- The list's groups ----
// Waiting on you: open gates and items whose move is the user's (who: "max"), due dates first, soonest first.
// log is on it: active items, each with its live line. Next: pending items with a next step, touched in the last
// 3 days. Quiet: pending with no next step, or
// untouched 3+ days; Someday folded inside it. Done today and the Logbook fold away. Parts sit under their parent.
const DAY = 86_400_000
const open = (t: Todo) => t.status !== "done"
const midnight = (ms: number) => new Date(new Date(ms).setHours(0, 0, 0, 0)).getTime()
const localDate = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number)
  return new Date(y, m - 1, d).getTime()
}
const today = (now: number) => {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
export const overdueOf = (todos: Todo[], now = Date.now()) => todos.filter((t) => open(t) && t.due && t.due < today(now))

// "4m", "9h", "3d": how long ago.
export function ago(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`
}
// "Wed Jan 2"
const dayName = (ms: number) => {
  const d = new Date(ms)
  return `${d.toLocaleDateString([], { weekday: "short" })} ${d.toLocaleDateString([], { month: "short" })} ${d.getDate()}`
}

// The due chip: "by Wed Jan 2 · 2 days", "· today", "· 1 day late" (red once passed).
export function Due({ due, now = Date.now() }: { due?: string; now?: number }) {
  if (!due || !/^\d{4}-\d{2}-\d{2}/.test(due)) return null
  const at = localDate(due)
  const days = Math.round((at - midnight(now)) / DAY)
  const left = days === 0 ? "today" : days === 1 ? "tomorrow" : days > 0 ? `${days} days` : `${-days} ${days === -1 ? "day" : "days"} late`
  return (
    <Badge variant="outline" data-due={days < 0 ? "overdue" : "due"} className={cn("ml-1.5 align-[1px] font-normal", days < 0 ? "border-destructive/50 text-destructive" : "border-amber-500/50 text-amber-700 dark:text-amber-400")}>
      by {dayName(at)} · {left}
    </Badge>
  )
}

// The user's move, in place of the status mark: a person in the gate's amber.
function You() {
  return (
    <span title="Your move" className="grid size-4 shrink-0 place-items-center rounded-full border-[1.5px] border-amber-500/70 text-amber-700 dark:text-amber-400">
      <User className="size-2.5" strokeWidth={2.5} />
    </span>
  )
}

type RowProps = { t: Todo; todos: Todo[]; mobile: boolean; now: number; live: Record<string, Live>; costs: Record<string, number>; waiting?: boolean; faint?: boolean }

// One row of the list: its mark, text and chips, and one line under it (a gate's question or its retry, the live line,
// what it waits on, or the next step). A todo with parts says "1 of 2 parts" in a chip; the parts live in its modal
// (done parts hide; the parent is never marked done).
// No cost pill on a row (UI.md §Rules 7 v16), except ! at $100+, an alert, at its right end.
function Row({ t, todos, mobile, now, live, costs, waiting, faint }: RowProps) {
  const parts = todos.filter((c) => c.parent === t.id)
  const openParts = parts.filter(open)
  const mine = waiting && !t.gate && t.who === "max"
  const partOf = waiting && t.parent && todos.some((x) => x.id === t.parent) ? t.parent : undefined
  const choice = t.choices?.[0] ?? "Approve"
  const line = waiting && t.gate && !t.pending && t.retry ? (
    <span data-retry className={cn("text-note", t.parked ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400")}>
      Asked {t.retry.n} {t.retry.n === 1 ? "time" : "times"} · last time: {t.retry.why} · this tap: {choice} tries again
    </span>
  ) : waiting && !(t.gate && !t.pending) ? (
    t.pending ? null : t.next ? <span className="line-clamp-2 text-note text-muted-foreground">{t.next}</span> : null
  ) : !waiting ? (
    t.pending || t.unhandled ? null : <HoldupLine live={live[t.id]} todo={t} now={now} variant="row" />
  ) : (
    <span className={cn("text-note", t.parked ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400")}>
      {t.gate}
      {t.detail && <Info aria-label="has the why and options" className="ml-1 inline size-3.5 align-[-2px] opacity-70" />}
      {t.gateAt ? <span className="text-muted-foreground"> · {compactDur(now - t.gateAt)}</span> : null}
    </span>
  )
  return (
    <div className="flex flex-col">
      <Item asChild className={cn("flex-nowrap items-start gap-2.5 rounded-xl border-0 px-2 py-1.5 text-note! leading-snug transition-none hover:bg-muted", mobile && "py-2 text-chat!")}>
      <button onClick={() => openTodo(t.id)} data-todo={t.id} className="text-left">
        <span className={mobile ? "pt-0.5" : "pt-px"}>{mine ? <You /> : <TodoMark t={t} />}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span>
            {t.priority && <Star data-priority-star aria-label="Priority" className="mr-1 inline size-3 shrink-0 fill-amber-500 text-amber-500 align-[-1.5px] dark:fill-amber-400 dark:text-amber-400" />}
            <span className={cn(t.status === "active" && "font-medium", faint && "text-muted-foreground")}>{t.text}</span>
            <Due due={t.due} now={now} />
            {parts.length > 0 && (
              <Badge variant="outline" className="ml-1.5 align-[1px] font-normal text-muted-foreground">
                {parts.length - openParts.length} of {parts.length} {parts.length === 1 ? "part" : "parts"}
              </Badge>
            )}
            <span data-todo-id className="ml-1.5 font-mono text-meta text-muted-foreground whitespace-nowrap">{t.id}</span>
            {partOf && <span data-part-of className="ml-1.5 text-meta text-muted-foreground">part of {partOf}</span>}
          </span>
          <Tapped t={t} />
          {line}
        </span>
        <CostAlert cost={costs[t.id]} item={{ kind: "todo", id: t.id }} className="mt-0.5 shrink-0" />
      </button>
      </Item>
    </div>
  )
}

// A done item in Done today and the Logbook: what was done first (its outcome), its name and time under it.
function DoneRow({ t, todos }: { t: Todo; todos: Todo[] }) {
  const parts = todos.filter((c) => c.parent === t.id).length
  return (
    <Item asChild className="flex-nowrap items-start gap-2.5 rounded-xl border-0 px-2 py-1.5 text-note! leading-snug transition-none hover:bg-muted">
    <button onClick={() => openTodo(t.id)} data-todo={t.id} data-done className="text-left">
      <span className="pt-px">
        <Mark status="done" />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span>
          {t.outcome ?? t.text}
          <span data-todo-id className="ml-1.5 font-mono text-meta text-muted-foreground whitespace-nowrap">{t.id}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {t.outcome ? `${t.text} · ` : ""}
          {clock(t.done)}
          {parts ? ` · ${parts} ${parts === 1 ? "part" : "parts"}` : ""}
        </span>
      </span>
    </button>
    </Item>
  )
}

function Group({ label, n, card, group, children }: { label: string; n: number; card?: "amber" | "border"; group?: string; children: React.ReactNode }) {
  if (!n) return null
  return (
    <Part group={group} label={n === 1 ? label : `${label} · ${n}`}>
      <div className={cn("flex flex-col", card === "amber" ? "-mx-0.5 rounded-xl border border-amber-500/40 bg-amber-500/5 p-0.5" : card === "border" ? "-mx-0.5 rounded-xl border border-border p-0.5" : "-mx-1.5")}>{children}</div>
    </Part>
  )
}

// The list: whose move it is (Your move, with Parked folded in it; Log's move; Someday folded), then Done today and
// the Logbook, folded.
export function TodosModal({ todos, onClose }: { todos: Todo[]; onClose: () => void }) {
  const mobile = useMobile()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(t)
  }, [])
  const live = useTodosLive(JSON.stringify(todos.map((t) => [t.id, t.status, t.worker])))
  const g = groupTodos(todos, now, live)
  const costs = useTodoCosts()
  const p = { todos, mobile, now, live, costs }
  const s = simpleGroups(g, todos, now, live)
  const folded = (
    <>
      {(g.doneToday.length > 0 || g.logbook.length > 0) && (
        <div className="flex flex-col gap-2 border-t px-1 pt-3">
          {g.doneToday.length > 0 && (
            <Fold id="todos:done-today" trigger="text-meta font-medium tracking-wide uppercase" label={<>Done today · {g.doneToday.length}</>}>
              <div className="-mx-1 mt-1.5 flex flex-col">
                {g.doneToday.map((t) => (
                  <DoneRow key={t.id} t={t} todos={todos} />
                ))}
              </div>
            </Fold>
          )}
          {g.logbook.length > 0 && (
            <Fold id="todos:logbook" trigger="text-meta font-medium tracking-wide uppercase" label={<>Logbook · {g.logbook.reduce((n, [, ts]) => n + ts.length, 0)}</>}>
              <div className="mt-1.5 flex flex-col gap-1.5 pl-3">
                {g.logbook.map(([day, ts]) => (
                  <Fold key={day} id={`todos:logbook:${day}`} trigger="text-note" label={`${dayName(day)} · ${ts.length}`}>
                    <div className="-mx-1 mt-1 flex flex-col">
                      {ts.map((t) => (
                        <DoneRow key={t.id} t={t} todos={todos} />
                      ))}
                    </div>
                  </Fold>
                ))}
              </div>
            </Fold>
          )}
        </div>
      )}
    </>
  )
  return (
      <Modal title="Todos" icon={<SystemIcon name="Todos" />} lesson="todos" onClose={onClose} data-modal="todos">
        <div className="flex flex-col gap-5 px-3 pt-3 pb-5">
          <Group label="Your move" n={s.today.length + s.wait.length + s.parked.length} card="amber" group="mine">
            {s.today.length > 0 && s.wait.length > 0 && <div data-half="today" className="px-2 pt-1 text-meta font-medium tracking-wide text-amber-700 uppercase dark:text-amber-400">Today</div>}
            {s.today.map((t) => (
              <Row key={t.id} t={t} {...p} waiting />
            ))}
            {s.wait.length > 0 && <div data-half="wait" className="px-2 pt-1.5 text-meta font-medium tracking-wide text-muted-foreground uppercase">Can wait</div>}
            {s.wait.map((t) => (
              <Row key={t.id} t={t} {...p} waiting />
            ))}
            {s.parked.length > 0 && (
              <Fold id="todos:parked" className="px-2 pt-1" trigger="text-note" label={`Parked · ${s.parked.length}`}>
                <div className="-mx-2 mt-1 flex flex-col">
                  {s.parked.map((t) => (
                    <Row key={t.id} t={t} {...p} waiting />
                  ))}
                </div>
              </Fold>
            )}
          </Group>
          <Group label="Log's move" n={s.log.length} group="working">
            {s.log.map((t) => (
              <Row key={t.id} t={t} {...p} />
            ))}
          </Group>
          {s.someday.length > 0 && (
            <Fold id="todos:someday" className="px-0.5" trigger="text-note" label={`Someday · ${s.someday.length}`}>
              <div className="-mx-1.5 mt-1 flex flex-col">
                {s.someday.map((t) => (
                  <Row key={t.id} t={t} {...p} faint />
                ))}
              </div>
            </Fold>
          )}
          {folded}
          {!todos.length && <div className="py-8 text-center text-note text-muted-foreground">No todos. log writes its plan here when a task has steps.</div>}
        </div>
      </Modal>
    )
}

// One todo. Its sub-todos open on top of it; "Said about it" closes every modal and jumps to the message.
export function TodoModal({ id, todos, md, send, jump, onClose }: { id: string; todos: Todo[]; md: MarkdownSetup; send: (text: string) => Promise<unknown>; jump: (id: number) => void; onClose: () => void }) {
  const mobile = useMobile()
  const todo = todos.find((t) => t.id === id)
  const live = useTodosLive(id)
  const [local, setLocal] = useState<boolean | undefined>() // optimistic star until SSE catches up
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    setLocal(undefined)
  }, [id])
  useEffect(() => {
    if (local !== undefined && !!todo?.priority === local) setLocal(undefined)
  }, [todo?.priority, local])
  const starred = local ?? !!todo?.priority
  const toggle = async () => {
    if (saving) return
    const next = !starred
    setLocal(next)
    setSaving(true)
    try {
      const res = await fetch(`/api/todos/${encodeURIComponent(id)}/priority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ priority: next }) })
      if (!res.ok) throw new Error(String(res.status))
    } catch {
      setLocal(undefined)
      toast.error("Couldn't save priority")
    } finally {
      setSaving(false)
    }
  }
  if (!todo)
    return (
      <Modal compact title="Todo" lesson="todos" onClose={onClose} data-modal="todo">
        <div className="px-4 py-8 text-center text-note text-muted-foreground">This todo is no longer in log's list.</div>
      </Modal>
    )
  return (
    <Modal
      title={todo.text}
      sub={
        <>
          <span data-todo-id className="font-mono">{todo.id}</span> · {todo.status}
          {todo.parked ? " · parked" : ""}
          <Err error={todo.error} />
        </>
      }
      icon={<TodoMark t={todo} />}
      actions={
        todo.status !== "done" ? (
          <Button
            variant="ghost"
            size="icon"
            data-todo-priority={starred ? "on" : "off"}
            aria-pressed={starred}
            title={starred ? "Remove priority" : "Mark as priority"}
            aria-label={starred ? "Remove priority" : "Mark as priority"}
            onClick={toggle}
            className={cn("shrink-0 rounded-full", mobile && "size-10", starred ? "text-amber-500 hover:text-amber-600 dark:text-amber-400" : "text-muted-foreground")}
          >
            <Star className={cn(mobile ? "size-5" : "size-4", starred && "fill-current")} />
          </Button>
        ) : undefined
      }
      lesson="todos"
      onClose={onClose}
      data-modal="todo"
    >
      <Body key={todo.id} todo={todo} todos={todos} live={live[todo.id]} md={md} mobile={mobile} send={send} jump={jump} close={closeAll} />
    </Modal>
  )
}

// A todo held above its owner's thread (components/Modals): the same body as its modal, folded to
// its title line on demand and capped in height, so the conversation under it stays the main thing.
export function TodoPin({ id, todos, md, send, jump }: { id: string; todos: Todo[]; md: MarkdownSetup; send: (text: string) => Promise<unknown>; jump: (id: number) => void }) {
  const mobile = useMobile()
  const todo = todos.find((t) => t.id === id)
  const live = useTodosLive(id)
  // open while it waits on the user (a gate), folded to its title otherwise
  const [open, setOpen] = useState<boolean>()
  if (!todo) return null
  const shown = open ?? !!todo.gate
  return (
    <div className="mx-3 mb-2 shrink-0 overflow-hidden rounded-xl border bg-card" data-todo-pin={todo.id}>
      <button className="flex w-full items-start gap-2 px-3 py-2 text-left" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <span className="pt-0.5"><TodoMark t={todo} /></span>
        <span className="min-w-0 flex-1 text-note font-medium">
          {todo.text} <span className="font-mono text-xs font-normal text-muted-foreground">{todo.id}</span>
        </span>
        {shown ? <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
      </button>
      {shown && (
        <div className="max-h-[45dvh] overflow-y-auto overscroll-contain border-t px-3 pb-3 [&>*:first-child]:pt-3">
          <Body todo={todo} todos={todos} live={live[todo.id]} md={md} mobile={mobile} send={send} jump={jump} close={closeAll} inThread />
        </div>
      )}
    </div>
  )
}
