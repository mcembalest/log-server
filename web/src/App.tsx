import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { ChatArea, Dress, PlainToggle, Region, useRootId, useWear } from "@/components/Clothes"
import { AppWindowMac, ChevronRight, Maximize2, Minimize2, Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { Toaster } from "@/components/ui/sonner"
import { openAbout } from "@/lib/about"
import { MainHelp } from "@/components/Dispatch"
import { gatesOf, overdueOf, type Todo } from "@/components/TodoModal"
import { Notifications } from "@/components/Notifications"
import { eventsUrl } from "@/lib/push"
import { artifactEvent } from "@/components/ArtifactCard"
import { ModalStack } from "@/components/Modals"
import { SYSTEMS } from "@/components/systems"
import { useMobile } from "@/lib/mobile"
import { RawBar, RawLog, useRaw } from "@/components/RawView"
import { type Modal, openModal, useModals } from "@/lib/modals"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { initialDraft, draftNow, submit, stop, Composer } from "@/components/Composer"
import { Replies } from "@/components/Message"
import { viewerMarkdown } from "@/components/Prose"
import { InfoHost, Section } from "@/components/InfoModal"
import { useTranscript, Transcript, NewMessagePill } from "@/components/Transcript"

export { draftKey, readDraft, Composer } from "@/components/Composer"
export { widthOf, Bubble, Replies, QueuedBubble } from "@/components/Message"
export { type LiveSender, Sender, CodeBlock, Prose, viewerMarkdown, CopyButton } from "@/components/Prose"
export { type Turn, toTurns, latentOn, QUIET, type Fold, foldLatent, foldLabel, LatentRun, AssistantTurn, ThirdTurn, MyTurn, EventLine, Typing, useTranscript, Pending, Transcript, NewMessagePill } from "@/components/Transcript"
export { InfoHost } from "@/components/InfoModal"


export type Tool = { id?: string; name: string; summary: string; artifact?: { action?: string; id?: number | string; text?: string; call: string } }
export type ToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
  result?: { isError: boolean; durationMs?: number; content: ({ type: "text"; text: string } | { type: "image"; src: string })[] }
}
// The message a reply answers, as the server recorded it: its id in the view, who said it, its first line.
export type ReplyTo = { id: number; author: "log" | "me" | "event"; excerpt: string }
// images: the /media URLs of what the user attached.
export type Queued = { id: string; mode: "steer" | "followUp"; text: string; replyTo?: ReplyTo; event?: boolean; by?: string; images?: string[] }
// from: the device the user sent it from (iPhone, MacBook…).
export type Message = { id: number; role: "user" | "assistant" | "event" | "third"; text: string; at?: number; from?: string; by?: string; tools?: Tool[]; stopped?: boolean; error?: string; replyTo?: ReplyTo; images?: string[]; cost?: number }
type Event =
  | { type: "reset"; build?: string; messages: Message[]; more?: boolean; model?: string; models?: string[]; neonPlan?: string; busy?: boolean; text?: string; todos?: Todo[]; queue?: Queued[] }
  | { type: "message"; message: Message }
  | { type: "live"; busy: boolean; text: string }
  | { type: "todos"; todos: Todo[] }
  | { type: "queue"; queue: Queued[] }
  | { type: "model"; model: string }
  | { type: "neon"; plan: string }
  | { type: "reload" }

const updated = new Set<() => void>()
let updatePending = false
// What holds a reload: typing (a draft in any composer, or text in the focused field), unsaved edits (data-dirty), and
// what a reload can't bring back (a card, a popover, a confirm). Modals don't: the stack comes back from history
// (lib/modals), drafts from localStorage, and readers' scroll from sessionStorage (saveReading), so the user stays in
// their thread across an update.
const busyForReload = () => {
  const a = document.activeElement as HTMLElement | null
  return (
    !!draftNow.text?.trim() ||
    !!draftNow.images?.length ||
    [...document.querySelectorAll<HTMLTextAreaElement>("textarea[data-composer]")].some((t) => t.value.trim()) ||
    // a field being typed in (an empty composer that only has focus loses nothing: autofocus brings it back)
    (!!a && (((a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && !["button", "checkbox", "radio", "range"].includes((a as HTMLInputElement).type))) && !!(a as HTMLInputElement).value.trim()) || a.isContentEditable)) ||
    !!document.querySelector("[data-card]:not([data-modal]), [data-dirty], [role=alertdialog], :popover-open")
  )
}
// Readers' scroll positions (FileViewer and others marked data-scroll data-reading), kept for the next load.
const READING = "log.reading"
function reload() {
  try {
    const scrolls = [...document.querySelectorAll<HTMLElement>("[data-scroll][data-reading]")].map((e) => e.scrollTop)
    if (scrolls.some((y) => y > 0)) sessionStorage.setItem(READING, JSON.stringify({ hash: location.hash, scrolls }))
  } catch {}
  location.reload()
}
;(function restoreReading() {
  let saved: { hash: string; scrolls: number[] } | undefined
  try {
    saved = JSON.parse(sessionStorage.getItem(READING) ?? "null") ?? undefined
    sessionStorage.removeItem(READING)
  } catch {}
  if (!saved || saved.hash !== location.hash) return
  const until = Date.now() + 8000
  const tick = () => {
    const els = [...document.querySelectorAll<HTMLElement>("[data-scroll][data-reading]")]
    const done = els.length >= saved.scrolls.length && saved.scrolls.every((y, i) => y === 0 || (els[i].scrollHeight - els[i].clientHeight >= y && ((els[i].scrollTop = y), true)))
    if (!done && Date.now() < until) window.setTimeout(tick, 250)
  }
  window.setTimeout(tick, 250)
})()
function requestReload() {
  if (!busyForReload()) return reload()
  if (updatePending) return
  updatePending = true
  updated.forEach((fn) => fn())
  const check = window.setInterval(() => {
    if (!busyForReload()) {
      window.clearInterval(check)
      reload()
    }
  }, 1000)
}
function useUpdatePending() {
  return useSyncExternalStore(
    (on) => {
      updated.add(on)
      return () => void updated.delete(on)
    },
    () => updatePending,
  )
}
// inline: in an artifact thread, above its composer; otherwise under the main chat's header.
export function UpdatePill({ inline }: { inline?: boolean }) {
  const pending = useUpdatePending()
  if (!pending) return null
  return (
    <Button
      variant="outline"
      onClick={reload}
      className={cn(inline ? "mx-auto mb-2 flex" : "absolute top-full left-1/2 mt-2 -translate-x-1/2", "h-auto animate-in rounded-full bg-background px-3 py-1 text-xs font-normal text-muted-foreground shadow-md fade-in hover:bg-background dark:border-border dark:bg-background dark:hover:bg-background")}
    >
      Updated · tap to reload
    </Button>
  )
}

// Whether the events stream is up, for views outside App's own tree (an artifact thread's status line).
let streamUp = false
const streamWatchers = new Set<() => void>()
const setStreamUp = (up: boolean) => {
  if (up === streamUp) return
  streamUp = up
  streamWatchers.forEach((w) => w())
}
export const useConnected = () =>
  useSyncExternalStore(
    (w) => (streamWatchers.add(w), () => void streamWatchers.delete(w)),
    () => streamUp,
  )

function useLog() {
  const [messages, setMessages] = useState<Message[]>([])
  const [live, setLive] = useState({ busy: false, text: "" })
  const [model, setModel] = useState("")
  const [models, setModels] = useState<string[]>([])
  const [neonPlan, setNeonPlan] = useState("")
  const [todos, setTodos] = useState<Todo[]>([])
  const [queue, setQueue] = useState<Queued[]>([])
  const [connected, setConnectedState] = useState(false)
  const setConnected = useCallback((up: boolean) => (setStreamUp(up), setConnectedState(up)), [])
  // A new view gets only the latest turns; more says older messages are still on the server.
  const [more, setMore] = useState(false)
  const first = useRef<number>(undefined)
  first.current = messages[0]?.id
  // Fetches the turns before the earliest message the view has (all of them with all), and puts them in front.
  const earlier = useCallback(async (all = false) => {
    const before = first.current
    if (before === undefined) return
    const res = await fetch(`/api/messages?before=${before}${all ? "&turns=all" : ""}`)
    if (!res.ok) return
    const older: { messages: Message[]; more: boolean } = await res.json()
    // Unless a reset has replaced the transcript meanwhile.
    if (first.current !== before) return
    setMessages((m) => [...older.messages, ...m])
    setMore(older.more)
  }, [])
  useEffect(() => {
    let source: EventSource
    let retry: number | undefined
    // EventSource retries a dropped stream by itself, but gives up for good on an error response (a proxy's 502
    // while the Mac sleeps, say); then start over every few seconds until log answers again.
    const connect = () => {
      source = new EventSource(eventsUrl())
      source.onopen = () => setConnected(true)
      source.onerror = () => {
        setConnected(false)
        if (source.readyState === EventSource.CLOSED) retry = window.setTimeout(connect, 3000)
      }
      source.onmessage = onMessage
    }
    const onMessage = (e: MessageEvent) => {
      const event: Event = JSON.parse(e.data)
      // Artifacts' list and the open artifact's thread ride this stream (components/ArtifactCard).
      if (event.type.startsWith("artifact:")) return artifactEvent(event as unknown as Parameters<typeof artifactEvent>[0])
      if (event.type === "reload") {
        requestReload()
      } else if (event.type === "reset") {
        // Missed a rebuild while asleep: the server's build differs from the script this page runs.
        const own = document.querySelector<HTMLScriptElement>('script[type=module][src*="/assets/index-"]')?.src
        if (event.build && own && !own.endsWith(event.build)) return requestReload()
        setMessages(event.messages)
        setMore(event.more ?? false)
        if (event.model) setModel(event.model)
        if (event.models) setModels(event.models)
        if (event.neonPlan) setNeonPlan(event.neonPlan)
        // A reset after the transcript shrinks carries only messages; keep the rest.
        if (event.busy !== undefined) setLive({ busy: event.busy, text: event.text ?? "" })
        if (event.todos) setTodos(event.todos)
        if (event.queue) setQueue(event.queue)
      } else if (event.type === "message") {
        setMessages((m) => [...m, event.message])
        if (event.message.role === "assistant") setLive((l) => ({ ...l, text: "" }))
      } else if (event.type === "live") {
        setLive({ busy: event.busy, text: event.text })
      } else if (event.type === "todos") {
        setTodos(event.todos)
      } else if (event.type === "queue") {
        setQueue(event.queue)
      } else if (event.type === "model") {
        setModel(event.model)
      } else if (event.type === "neon") {
        setNeonPlan(event.plan)
      }
    }
    // A phone suspends a page in the background, and the stream it comes back with can still say it is open while
    // nothing arrives. Back after more than a few seconds away, start over; the new stream begins with a reset.
    let hiddenAt = 0
    const onVisibility = () => {
      if (document.hidden) hiddenAt = Date.now()
      else if (hiddenAt && Date.now() - hiddenAt > 5000) {
        clearTimeout(retry)
        source.close()
        connect()
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    connect()
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      clearTimeout(retry)
      source.close()
    }
  }, [])
  return { messages, more, earlier, live, model, models, neonPlan, connected, todos, queue }
}

// The two driver rows of the card (drivers.mjs): Threads (what log's threads run on) and Workers (what a job's agent runs
// on when its formula doesn't say). The server sends each option as one finished phrase (model · harness · payer); a
// Threads choice is the existing POST /api/model, plus POST /api/neon for a Neon row, and a Workers choice is POST
// /api/drivers. Refetched when the model or the Neon plan changes, so it follows a switch made elsewhere.
type DriverRow = { label: string; current: string; options: { id: string; label: string; model?: string; plan?: string }[]; unlisted?: string }
type Drivers = { threads: DriverRow; workers: DriverRow }
const post = (url: string, body: object) => fetch(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } })

// Each option's plan state (Usage's GET /api/usage/quota `plans`), by the option's plan: a Neon row's own, else Claude's.
type Plans = Record<string, string>
const planKey = (o: { plan?: string }) => (o.plan === "pro" ? "ai-pro" : o.plan === "key" ? "api-key" : "claude")

// The plan state goes on its own line, under the select and under each option, so at 390 it wraps instead of being cut.
function DriverSelect({ row, plans, onChoose }: { row: DriverRow; plans?: Plans; onChoose: (id: string) => void }) {
  const mobile = useMobile()
  const current = row.options.find((o) => o.id === row.current)
  const state = current && plans?.[planKey(current)]
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-(length:--text-meta) text-muted-foreground">{row.label}</span>
      <Select value={row.current} onValueChange={(v) => v !== row.current && onChoose(v)}>
        <SelectTrigger aria-label={row.label} className={cn("w-full min-w-0", mobile && "min-h-10")}>
          <SelectValue placeholder={row.unlisted || "Not set"}>{current?.label}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {row.options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              <span className="flex min-w-0 flex-col">
                {o.label}
                {plans?.[planKey(o)] && <span className="text-(length:--text-meta) text-muted-foreground">{plans[planKey(o)]}</span>}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {state && <span className="text-(length:--text-meta) text-muted-foreground">{state}</span>}
    </div>
  )
}

function DriverRows({ model, neonPlan }: { model: string; neonPlan: string }) {
  const [drivers, setDrivers] = useState<Drivers>()
  const [plans, setPlans] = useState<Plans>()
  const load = () => {
    fetch("/api/drivers")
      .then((r) => r.json())
      .then(setDrivers)
      .catch(() => {})
    fetch("/api/usage/quota")
      .then((r) => r.json())
      .then((q) => setPlans(q.plans))
      .catch(() => setPlans(undefined))
  }
  useEffect(() => {
    load()
  }, [model, neonPlan])
  if (!drivers) return null
  const thread = (id: string) => {
    const o = drivers.threads.options.find((x) => x.id === id)
    if (!o?.model) return
    // Plan first, so the thread's next turn doesn't start on the old plan.
    Promise.resolve(o.plan ? post("/api/neon", { plan: o.plan }) : undefined)
      .then(() => post("/api/model", { model: o.model }))
      .then(load)
  }
  const worker = (id: string) => post("/api/drivers", { workers: id }).then(load)
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <DriverSelect row={drivers.threads} plans={plans} onChoose={thread} />
      <DriverSelect row={drivers.workers} plans={plans} onChoose={worker} />
    </div>
  )
}

// Fills the screen with the log and back. In the menu bar app the panel belongs to the app, so ask it through its
// `log` message handler; it reports changes (such as the panel closing) with a `log:expanded` event. A plain
// browser uses the Fullscreen API.
type Bridge = { postMessage: (m: unknown) => void }
const app = (window as { webkit?: { messageHandlers?: { log?: Bridge } } }).webkit?.messageHandlers?.log

export { useMobile }

// A phone on its side, with little height to spare.
const shortQuery = window.matchMedia("(max-height: 500px)")

function useShort() {
  return useSyncExternalStore(
    (onChange) => {
      shortQuery.addEventListener("change", onChange)
      return () => shortQuery.removeEventListener("change", onChange)
    },
    () => shortQuery.matches,
  )
}

// The keyboard. iOS Safari doesn't resize the page for it (100dvh stays full height, and it ignores the viewport's
// interactive-widget), so the app takes its height from the visual viewport, the part the keyboard leaves uncovered:
// --app-height, set on each resize and cleared once the keyboard is down. iOS also scrolls the page to show the caret;
// rather than fight that, the app moves down with it (--app-top), so it stays on screen with the composer at the bottom.
// A Drawer (components/Modal) sits on the same visible part: its bottom at --app-bottom, its height from --app-height.
function useKeyboard(on: boolean) {
  useEffect(() => {
    const vv = window.visualViewport
    if (!on || !vv) return
    const root = document.documentElement
    const fit = () => {
      const up = window.innerHeight - vv.height > 120
      root.style.setProperty("--app-height", up ? `${Math.round(vv.height)}px` : "")
      root.style.setProperty("--app-top", up ? `${Math.round(vv.offsetTop)}px` : "")
      root.style.setProperty("--app-bottom", up ? `${Math.max(0, Math.round(window.innerHeight - vv.offsetTop - vv.height))}px` : "")
    }
    fit()
    vv.addEventListener("resize", fit)
    vv.addEventListener("scroll", fit)
    return () => {
      vv.removeEventListener("resize", fit)
      vv.removeEventListener("scroll", fit)
      root.style.removeProperty("--app-height")
      root.style.removeProperty("--app-top")
      root.style.removeProperty("--app-bottom")
    }
  }, [on])
}

// In the menu bar app the same page shows either in the panel or in a window; log.swift sets window.logInWindow (and
// <html data-window>) and says when it changes with a `log:window` event. In the window the header is the title bar:
// it clears the traffic lights, drags the window, and has no expand or window button.
function useInWindow() {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener("log:window", onChange)
      return () => window.removeEventListener("log:window", onChange)
    },
    () => !!(window as { logInWindow?: boolean }).logInWindow,
  )
}

// A mouse down on the header's empty space moves the window; a double click zooms it (or what the system says).
const onTitleBar = (e: import("react").MouseEvent) => {
  if (!app || !(window as { logInWindow?: boolean }).logInWindow || e.button !== 0) return
  if ((e.target as globalThis.Element).closest("button, a, input, textarea, select, [role], [contenteditable]")) return
  app.postMessage({ type: e.type === "dblclick" ? "titleDoubleClick" : "drag" })
}

function WindowButton() {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      onClick={() => app?.postMessage({ type: "window" })}
      title="Open in a window"
      aria-label="Open in a window"
      className="text-muted-foreground/60"
    >
      <AppWindowMac className="size-3.5" />
    </Button>
  )
}

function ExpandButton() {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (app) {
      const onExpanded = (e: globalThis.Event) => setOn((e as CustomEvent<boolean>).detail)
      // Esc collapses, unless something else (an expanded live block, a menu) takes it.
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(":popover-open")) return
        app.postMessage({ type: "expand", on: false })
      }
      window.addEventListener("log:expanded", onExpanded)
      window.addEventListener("keydown", onKey)
      return () => {
        window.removeEventListener("log:expanded", onExpanded)
        window.removeEventListener("keydown", onKey)
      }
    }
    const onChange = () => setOn(!!document.fullscreenElement)
    document.addEventListener("fullscreenchange", onChange)
    return () => document.removeEventListener("fullscreenchange", onChange)
  }, [])
  if (!app && !document.fullscreenEnabled) return null
  const toggle = () => {
    if (app) app.postMessage({ type: "expand", on: !on })
    else if (on) document.exitFullscreen()
    else document.documentElement.requestFullscreen()
  }
  const Icon = on ? Minimize2 : Maximize2
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={toggle}
          aria-label={on ? "Restore" : "Fill the screen"}
          aria-pressed={on}
          className="text-muted-foreground/60"
        >
          <Icon className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{on ? "Restore (Esc)" : "Fill the screen"}</TooltipContent>
    </Tooltip>
  )
}

const retry = () => void fetch("/api/retry", { method: "POST" })
// The four systems' icons in the top bar (components/systems), each opening its modal. Todos carries the number of
// gates waiting on the user and overdue items (the menu bar's count, /api/needs), or while log works through its plan, a ring of its progress.
const sameModal = (a: Modal, b: Modal) => a.kind === b.kind && ("id" in a ? "id" in b && a.id === b.id : true) && ("path" in a ? "path" in b && a.path === b.path : true)
// the system a window belongs to: its own button, else a todo's is Todos and an artifact's Artifacts
const lights = (top: Modal, x: (typeof SYSTEMS)[number]) =>
  SYSTEMS.some((y) => sameModal(top, y.modal)) ? sameModal(top, x.modal) : (top.kind === "todo" && x.name === "Todos") || (top.kind === "artifact" && x.name === "Artifacts")

function SystemButton({ name, todos }: { name: (typeof SYSTEMS)[number]["name"]; todos: Todo[] }) {
  const s = SYSTEMS.find((x) => x.name === name)!
  // Overdue items (a due date passed) count with the gates, as /api/needs counts them.
  const gates = name === "Todos" ? gatesOf(todos).length + overdueOf(todos).filter((t) => !gatesOf([t]).length).length : 0
  const done = todos.filter((t) => t.status === "done").length
  const working = name === "Todos" && !gates && todos.length > 0 && done < todos.length
  const label = gates ? `${name}: ${gates} waiting on you` : working ? `${name}: ${done} of ${todos.length} done` : name
  return (
    <Button variant="ghost" size="icon" onClick={() => openModal(s.modal)} title={label} aria-label={label} data-system={name} className="relative shrink-0 rounded-full text-muted-foreground">
      <s.Icon />
      {gates > 0 && (
        <span className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-amber-500 px-1 text-[10px] leading-none font-semibold text-white tabular-nums ring-2 ring-background">
          {gates}
        </span>
      )}
      {working && (
        <span className="absolute -top-0.5 -right-1 grid place-items-center rounded-full bg-background p-px">
          <Ring value={done / todos.length} />
        </span>
      )}
    </Button>
  )
}

// The transcript's and composer's column: nearly the whole window, with side margins that grow with it, capped at
// 1600px (max-w-400) so a very wide display doesn't stretch it absurdly. A phone keeps 16px.
export const column = "mx-auto w-full max-w-400 px-4 sm:px-6 lg:px-10 xl:px-12"

// Says so when log can't be reached (the Mac asleep, the tailnet off), after a moment so a reconnect doesn't flash it.
export function Offline({ connected, inline }: { connected: boolean; inline?: boolean }) {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (connected) return setShown(false)
    const t = setTimeout(() => setShown(true), 1500)
    return () => clearTimeout(t)
  }, [connected])
  if (!shown) return null
  return (
    <div
      role="status"
      className={cn(
        "animate-in rounded-full bg-muted px-3 py-1 text-note whitespace-nowrap text-muted-foreground shadow-sm fade-in slide-in-from-top-1",
        inline ? "mx-auto mb-2 w-fit" : "absolute top-full left-1/2 mt-2 -translate-x-1/2",
      )}
    >
      Can't reach log · reconnecting…
    </div>
  )
}

function Ring({ value }: { value: number }) {
  const c = 2 * Math.PI * 6
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 -rotate-90">
      <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.5" className="stroke-muted-foreground/25" />
      <circle
        cx="8" cy="8" r="6" fill="none" strokeWidth="2.5" strokeLinecap="round"
        className="stroke-brand transition-[stroke-dashoffset] duration-500"
        strokeDasharray={c} strokeDashoffset={c * (1 - value)}
      />
    </svg>
  )
}

// What log is doing while busy: the newest assistant step's last tool call, and when that step began. Without a tool
// (an answer streaming) there is no step, and the card says "thinking".
export type Step = { name: string; summary: string; at?: number }
export function currentStep(messages: Message[]): Step | undefined {
  const last = [...messages].reverse().find((m) => m.role === "assistant")
  const tool = last?.tools?.at(-1)
  return tool && !last?.stopped ? { name: tool.name, summary: tool.summary, at: last?.at } : undefined
}

// A ticking "1m 40s" since `at`.
function useElapsed(at?: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (at === undefined) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [at])
  if (at === undefined) return ""
  const s = Math.max(0, Math.round((now - at) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

// The server, from the contact card: what log is doing now and Stop for the run.
export function StepLine({ busy, step, className }: { busy: boolean; step?: Step; className?: string }) {
  const elapsed = useElapsed(busy ? step?.at : undefined)
  if (!busy) return null
  return (
    <div className={cn("rounded-lg border px-3 py-2 text-note", className)} data-step-line>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{step ? step.name : "thinking"}</span>
        {elapsed && <span className="text-muted-foreground tabular-nums">{elapsed}</span>}
      </div>
      {step?.summary && <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{step.summary}</div>}
    </div>
  )
}

function ServerRow({ busy, step }: { busy: boolean; step?: Step }) {
  if (!busy) return null
  return (
    <div className="flex flex-col gap-2">
      <StepLine busy={busy} step={step} />
      <Button size="sm" variant="outline" onClick={() => stop()}>
        <Square className="size-3.5" /> Stop run
      </Button>
    </div>
  )
}

// Restart for the server itself, kept out of the way: a quiet "More…" at the bottom of the card, hidden by default.
// Restart asks first while a run is going (it would cut off the running tool; the conversation and queue are kept),
// then waits for the server to come back; the page reconnects on its own. When the server is down this can't reach
// it: log.app's menu bar item (right-click → Restart log server) restarts it from outside. How log works moved from
// here to the ? in the top bar (MainHelp).
function CardMore({ connected, step }: { connected: boolean; step?: Step }) {
  const [more, setMore] = useState(false)
  const [state, setState] = useState<"idle" | "confirm" | "restarting">("idle")
  // Back to idle once the server has gone and come back (or after 30s, whatever happened).
  const wentDown = useRef(false)
  useEffect(() => {
    if (state !== "restarting") return
    if (!connected) wentDown.current = true
    else if (wentDown.current) setState("idle")
    const t = setTimeout(() => setState("idle"), 30000)
    return () => clearTimeout(t)
  }, [state, connected])
  const restart = async (force: boolean) => {
    const r = await fetch("/api/restart", { method: "POST", body: JSON.stringify({ force }), headers: { "content-type": "application/json" } }).catch(() => undefined)
    if (r?.status === 409) return setState("confirm")
    wentDown.current = false
    setState("restarting")
  }
  const link = "h-auto p-0 text-xs font-normal text-muted-foreground hover:text-foreground"
  return (
    <div className="flex flex-col items-start gap-2 min-[560px]:col-span-2">
      {state === "confirm" ? (
        <div className="flex w-full flex-col gap-2 rounded-lg border border-amber-500/40 px-3 py-2 text-note">
          <div>log is working. Restarting cuts off the running {step?.name ?? "step"}; the conversation and queued messages are kept.</div>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" onClick={() => restart(true)}>Restart anyway</Button>
            <Button size="sm" variant="outline" onClick={() => setState("idle")}>Cancel</Button>
          </div>
        </div>
      ) : state === "restarting" ? (
        <span className="text-xs text-muted-foreground">Restarting server…</span>
      ) : more ? (
        <div className="flex items-center gap-3">
          <Button variant="link" className={link} disabled={!connected} onClick={() => restart(false)}>
            Restart server
          </Button>
          <Button variant="link" className={link} onClick={() => openModal({ kind: "secrets" })}>
            Give log a secret…
          </Button>
          <Button variant="link" className={link} onClick={() => setMore(false)}>
            Less
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <Button variant="link" className={link} aria-expanded={false} onClick={() => setMore(true)}>
            More…
          </Button>
        </div>
      )}
    </div>
  )
}

// Like the contact at the top of an iMessage thread: the mark, its name beneath, presence on the avatar. Tapping it
// opens log's card, which is about log itself: what its threads and its workers run on (two compact selects), notifications and the server. The systems log drives,
// Usage and Memory among them, have their own icons in the top bar. A stock
// Popover in the panel, a stock Drawer (drag down to close) on a phone. Compact (a short phone screen, e.g. on its
// side), it is one small row: the avatar beside the name.
function Contact({ connected, model, neonPlan, compact, busy, step }: { connected: boolean; model: string; neonPlan: string; compact?: boolean; busy: boolean; step?: Step }) {
  const [open, setOpen] = useState(false)
  const mobile = useMobile()
  const short = useShort()

  const body = (
    // Short and wide (a phone on its side): two columns. Only with room for both, since large text zoom also makes the
    // view short.
    <div className={cn("flex flex-col gap-5", short && "min-[560px]:grid min-[560px]:grid-cols-[auto_1fr] min-[560px]:items-start min-[560px]:gap-x-8")}>
      <Section label="Runs on">
        <DriverRows model={model} neonPlan={neonPlan} />
      </Section>
      <Section label="Notifications">
        <Notifications />
      </Section>
      <Section label="Server" detail={<span className="normal-case">{connected ? (busy ? "working" : "idle") : "down"}</span>}>
        <ServerRow busy={busy} step={step} />
      </Section>
      <CardMore connected={connected} step={step} />
    </div>
  )

  const trigger = (
    <button
      title="log"
      className={cn(
        "flex flex-col items-center gap-0.5 rounded-xl px-2 outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        compact && "min-h-11 flex-row gap-2",
      )}
    >
      <div className="relative">
        <img src="/log.svg" alt="" className={cn("size-10 rounded-full shadow-sm ring-1 ring-black/5 dark:ring-white/10", compact && "size-8")} />
        <span
          title={connected ? "connected" : "disconnected"}
          className={cn("absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-background", connected ? "bg-green-500" : "bg-red-500")}
        />
      </div>
      <div className="flex items-center text-note font-medium tracking-tight lowercase">
        log
        <ChevronRight className={cn("size-3 text-muted-foreground/50 transition-transform duration-200", open && "rotate-90")} />
      </div>
    </button>
  )

  if (mobile)
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent data-card aria-describedby={undefined} className="max-h-[85dvh] rounded-t-3xl dark:bg-card">
          <div className="overflow-y-auto overscroll-contain px-5 pt-3 pb-[max(env(safe-area-inset-bottom),1.25rem)]">
            <div className={cn("mb-5 flex flex-col items-center gap-1", compact && "mb-3 flex-row justify-center gap-2.5")}>
              <img src="/log.svg" alt="" className={cn("size-16 rounded-full shadow-sm ring-1 ring-black/5 dark:ring-white/10", compact && "size-9")} />
              <DrawerTitle className="text-lg font-semibold tracking-tight lowercase">log</DrawerTitle>
            </div>
            {body}
          </div>
        </DrawerContent>
      </Drawer>
    )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent data-card aria-label="log" sideOffset={8} collisionPadding={8} className={cn("max-h-[70vh] w-72 lg:w-96 2xl:w-[28rem] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-2xl p-4", short && "max-h-(--radix-popover-content-available-height) min-[560px]:w-xl")}>
        {body}
      </PopoverContent>
    </Popover>
  )
}

export default function App() {
  const { messages, more, earlier, live, model, neonPlan, connected, todos, queue } = useLog()
  const mobile = useMobile()
  useKeyboard(mobile)
  const short = useShort()
  const compact = mobile && short
  // the system whose window is on top lights up in the rail (with pages, the page beside it)
  const stack = useModals()
  const top = stack.at(-1)?.modal
  const tabBar = mobile && !short
  const rail = !mobile
  const inWindow = useInWindow()
  const input = useRef<HTMLTextAreaElement>(null)
  const t = useTranscript({ messages, live, queue, more, earlier })
  const rawOn = useRaw()
  const { main, content, turns } = t
  const [replying, setReplying] = useState<Message | undefined>(initialDraft.replyTo)
  const cancelReply = useCallback(() => setReplying(undefined), [])
  // Focus in the same gesture, so a phone's keyboard comes up.
  const [info, setInfo] = useState<{ id: number; steps?: boolean }>()
  const replies = useMemo(
    () => ({
      reply: (m: Message) => {
        setReplying(m)
        input.current?.focus()
      },
      info: (id: number, steps?: boolean) => setInfo({ id, steps }),
      jump: t.jump,
    }),
    [t.jump],
  )

  useEffect(() => {
    document.documentElement.toggleAttribute("data-mobile", mobile)
  }, [mobile])

  useEffect(() => {
    const dark = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () => document.documentElement.classList.toggle("dark", dark.matches)
    apply()
    dark.addEventListener("change", apply)
    return () => dark.removeEventListener("change", apply)
  }, [])


  const wear = useWear(useRootId(), todos)
  return (
    <>
    <Replies.Provider value={replies}>
      <Toaster position="top-center" />
      {/* The main chat wears what its thread puts on (components/Clothes); nothing on, today's look. */}
      <Dress
        wear={wear}
        className={cn(
          "flex h-(--app-height,100dvh) translate-y-(--app-top,0) flex-col bg-background text-foreground",
          // touch-action: no pinch-zoom on the chat itself (the reader and sheet are portaled outside and keep theirs)
          mobile && "touch-pan-x touch-pan-y pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]",
        )}
      >
        <header
          onMouseDown={onTitleBar}
          onDoubleClick={onTitleBar}
          className={cn(
            "relative z-10 flex flex-col items-center gap-0.5 border-b bg-background/80 px-4 pt-2.5 pb-2 backdrop-blur",
            mobile && "pt-[calc(env(safe-area-inset-top)+0.5rem)]",
            compact && "pt-[calc(env(safe-area-inset-top)+0.25rem)] pb-1",
          )}
        >
          {/* The six systems, three each side of log, in order; in the window, level with the traffic lights. A phone
              held upright has them in a tab bar under the composer instead (thumb reach), hidden while typing; a
              desktop, in a labeled rail down the left. */}
          {!tabBar && !rail && (
            <div className={cn("absolute top-[env(safe-area-inset-top)] bottom-0 left-2 flex items-center", inWindow && "bottom-auto left-20 h-10")}>
              <SystemButton name="Workers" todos={todos} />
              <SystemButton name="Ref" todos={todos} />
              <SystemButton name="Memory" todos={todos} />
            </div>
          )}
          <Contact connected={connected} model={model} neonPlan={neonPlan} compact={compact} busy={live.busy} step={live.busy ? currentStep(messages) : undefined} />
          <Offline connected={connected} />
          <UpdatePill />
          <div className={cn("absolute top-[env(safe-area-inset-top)] right-2 bottom-0 flex items-center", inWindow && "bottom-auto h-10")}>
            {!tabBar && !rail && (
              <>
                <SystemButton name="Artifacts" todos={todos} />
                <SystemButton name="Todos" todos={todos} />
                <SystemButton name="Usage" todos={todos} />
                <SystemButton name="UI" todos={todos} />
              </>
            )}
            {/* How log works and Something's wrong… (components/Dispatch); ⌘⇧E with no window open. */}
            <MainHelp onAbout={openAbout} />
            {!mobile && !inWindow && app && <WindowButton />}
            {!mobile && !inWindow && <ExpandButton />}
          </div>
        </header>
        <div className="flex min-h-0 flex-1">
        {rail && (
          <nav aria-label="Systems" className="flex w-19 shrink-0 flex-col items-center gap-3 border-r pt-4">
            {SYSTEMS.map((x) => (
              <div key={x.name} data-on={(top && lights(top, x)) || undefined} className="flex flex-col items-center text-[11px] text-muted-foreground transition-colors data-on:font-medium data-on:text-foreground [&[data-on]_button]:bg-muted [&[data-on]_button]:text-foreground">
                <SystemButton name={x.name} todos={todos} />
                {x.name}
              </div>
            ))}
          </nav>
        )}
        <div className="relative flex min-w-0 flex-1 flex-col">
        {/* the pages' place (Modal.tsx Page, ?preview=pages): a window beside the rail, over the chat */}
        <div id="log-pages" className="pointer-events-none absolute inset-0 z-40" />
        <RawBar before={<PlainToggle />} context="/api/context" />
        {rawOn && <RawLog base="/api/raw" />}
        {!rawOn && <Region where="top" className={column} />}
        <ChatArea>
        <main
          ref={main}
          onScroll={t.onScroll}
          className={cn("flex-1 overflow-y-auto [overflow-anchor:none]", mobile && "overscroll-contain", rawOn && "hidden")}
        >
          <div ref={content} className={cn(column, "flex flex-col gap-2 py-4")}>
            <Transcript t={t} live={live} queue={queue} retry={retry} />
          </div>
        </main>
        </ChatArea>
        <footer
          className={cn(
            column,
            "group/foot relative pb-4",
            mobile && "px-3 pt-2 pb-[max(env(safe-area-inset-bottom),0.75rem)]",
            tabBar && "has-[textarea:focus]:pb-2 pb-0",
          )}
        >
          <NewMessagePill t={t} />
          {!rawOn && <Region where="bottom" />}
          <Composer input={input} busy={live.busy} replying={replying} onCancelReply={cancelReply} />
          {tabBar && (
            <nav aria-label="Systems" className="mt-1 flex justify-around pb-[max(env(safe-area-inset-bottom),0.25rem)] group-has-[textarea:focus]/foot:hidden">
              {SYSTEMS.map((x) => <SystemButton key={x.name} name={x.name} todos={todos} />)}
            </nav>
          )}
        </footer>
        </div>
        </div>
      </Dress>
      <InfoHost target={info} turns={turns} onClose={() => setInfo(undefined)} />
    </Replies.Provider>
    {/* Outside Replies: an artifact's thread has its own Reply and Info. */}
    <ModalStack md={viewerMarkdown} todos={todos} send={submit} jump={t.jump} />
    </>
  )
}
