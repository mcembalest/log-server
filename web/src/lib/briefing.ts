// The Todos header sentence (briefs/BRIEF-todo-briefing.md), worked out from the list: no model writes it. At most three
// parts, in this order: what is late, what waits on the user (the oldest named), what a worker is running. Pure and
// dependency-free (types only), so node can run it straight.
import type { Todo } from "@/components/TodoModal"

// A piece of the sentence: plain text, or a named todo (id: opens its modal), or a count (group: scrolls to its list).
export type Piece = { text: string; id?: string; group?: "late" | "mine" | "working"; late?: boolean; bold?: boolean }
export type Part = { kind: "late" | "mine" | "due" | "running"; pieces: Piece[] }

const DAY = 86_400_000
const open = (t: Todo) => t.status !== "done"
// Someday items are Quiet, not the user's, unless they carry an open gate.
export const isMine = (t: Todo) => open(t) && !t.pending && ((!!t.gate && !t.parked) || (t.who === "max" && !t.gate && !t.someday))
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
const at = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number)
  return new Date(y, m - 1, d).getTime()
}
const midnight = (ms: number) => new Date(new Date(ms).setHours(0, 0, 0, 0)).getTime()
// A todo's name for the sentence: its text cut at a word, 60 characters at most, so a name wraps rather than truncates.
export const nameOf = (t: Todo) => {
  const s = t.text.replace(/\s+/g, " ").trim()
  if (s.length <= 60) return s
  const cut = s.slice(0, 60)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30))}…`
}

// live: each open item's live line (GET /api/todos); when given, only an item a worker is on right now counts as running
// (an item can keep a worker's name after the worker has gone).
export function briefing(todos: Todo[], now = Date.now(), live?: Record<string, { live: boolean }>): { parts: Part[]; empty: string } {
  const parts: Part[] = []
  const today = day(now)
  const named = (t: Todo, extra: Partial<Piece> = {}): Piece => ({ text: nameOf(t), id: t.id, bold: true, ...extra })

  const late = todos.filter((t) => open(t) && t.due && t.due < today)
  if (late.length === 1) {
    const n = Math.round((midnight(now) - at(late[0].due!)) / DAY)
    parts.push({ kind: "late", pieces: [named(late[0], { late: true }), { text: ` ${n === 1 ? "is 1 day late" : `is ${n} days late`}`, late: true }] })
  } else if (late.length > 1) parts.push({ kind: "late", pieces: [{ text: `${late.length} things are late`, group: "late", late: true }] })

  // Due soon: with nothing late, the next due date within 3 days comes first.
  if (!late.length) {
    const soon = todos
      .filter((t) => open(t) && t.due && t.due >= today && at(t.due) - midnight(now) <= 3 * DAY)
      .sort((a, b) => a.due!.localeCompare(b.due!))[0]
    if (soon) {
      const d = Math.round((at(soon.due!) - midnight(now)) / DAY)
      const when = d === 0 ? "today" : d === 1 ? "tomorrow" : new Date(at(soon.due!)).toLocaleDateString([], { weekday: "long" })
      parts.push({ kind: "due", pieces: [named(soon), { text: ` is due ${when}` }] })
    }
  }

  const mine = todos.filter(isMine)
  if (mine.length) {
    const first = [...mine].sort((a, b) => (a.gateAt ?? a.created ?? 0) - (b.gateAt ?? b.created ?? 0))[0]
    const tail: Piece[] = mine.length === 1 ? [{ text: "is waiting on you" }] : [{ text: "has waited longest of " }, { text: `your ${mine.length}`, group: "mine" }]
    const prev = parts[parts.length - 1]
    const same = prev && (prev.kind === "late" || prev.kind === "due") && prev.pieces[0].id === first.id
    if (same) {
      // The same todo is due (or late) and oldest: one part, "<name> is due tomorrow and has waited longest of N".
      const late = prev.kind === "late"
      prev.pieces.push({ text: " and ", late }, { ...tail[0], late }, ...tail.slice(1))
    } else parts.push({ kind: "mine", pieces: [named(first), { ...tail[0], text: ` ${tail[0].text}` }, ...tail.slice(1)] })
  }

  const running = todos.filter((t) => open(t) && t.status === "active" && t.worker && (!live || live[t.id]?.live))
  if (running.length === 1) parts.push({ kind: "running", pieces: [named(running[0]), { text: " is running" }] })
  else if (running.length > 1) parts.push({ kind: "running", pieces: [{ text: `${running.length} things are running`, group: "working" }] })

  const openN = todos.filter(open).length
  const doneToday = todos.filter((t) => t.status === "done" && (t.done ?? 0) >= midnight(now)).length
  return { parts: parts.slice(0, 3), empty: `Nothing waits on you. ${openN} open, ${doneToday} done today.` }
}

// The sentence as plain text (the bench reads this): parts end in a full stop and are joined by a space.
export const plain = (b: ReturnType<typeof briefing>) =>
  b.parts.length ? b.parts.map((p) => p.pieces.map((x) => x.text).join("").replace(/^./, (c) => c.toUpperCase()) + ".").join(" ") : b.empty

// Parked gates (apart from active Your move).
export const parkedOf = (todos: Todo[]) => todos.filter((t) => t.gate && t.status !== "done" && t.parked && !t.pending)

// The latest sign of life of a todo's own: touched, created, done, or its spans' edges.
export const lastSeen = (t: Todo) => Math.max(t.touched ?? 0, t.created ?? 0, t.done ?? 0, ...(t.spans ?? []).flat().filter((x): x is number => x != null))

type LiveHint = { live?: boolean; at?: number }

// The list's groups. Exported for TodoModal, header and menu bar, and directly testable under Node.
export function groupTodos(todos: Todo[], now = Date.now(), _live: Record<string, LiveHint> = {}) {
  const ids = new Map(todos.map((t) => [t.id, t]))
  // A part folds under its parent while the parent is open; the user's parts are also listed under Your move.
  const top = (t: Todo) => !(t.parent && ids.get(t.parent) && open(ids.get(t.parent)!))
  const mine = todos.filter(isMine)
  const due = (t: Todo) => (t.due ? at(t.due) : Infinity)
  mine.sort((a, b) => Number(!!b.priority) - Number(!!a.priority) || due(a) - due(b))
  const handling = todos.filter((t) => open(t) && t.pending)
  const parked = parkedOf(todos)
  const rest = todos.filter((t) => open(t) && top(t) && !mine.includes(t) && !t.pending && !(t.gate && t.parked))
  const someday = rest.filter((t) => t.someday && !t.priority && t.status !== "active")
  const later = rest.filter((t) => !someday.includes(t))
  // Done: a done part of a done parent counts in its parent's row; a done part of an open parent hides.
  const done = todos.filter((t) => t.status === "done" && top(t) && !(t.parent && ids.get(t.parent)?.status === "done")).sort((a, b) => (b.done ?? 0) - (a.done ?? 0))
  const start = midnight(now)
  const doneToday = done.filter((t) => (t.done ?? 0) >= start)
  const days = new Map<number, Todo[]>()
  for (const t of done.filter((t) => (t.done ?? 0) < start)) {
    const d = midnight(t.done ?? 0)
    days.set(d, [...(days.get(d) ?? []), t])
  }
  return { mine, handling, parked, later, someday, doneToday, logbook: [...days.entries()] }
}

// The list's groups, one question each: whose move it is. Your move is g.mine (priority & due first) with the parked gates
// at its end; Log's move is every other open item that isn't someday (priority first, then running, then newest seen).
export function simpleGroups(g: ReturnType<typeof groupTodos>, todos: Todo[], now = Date.now(), live: Record<string, LiveHint> = {}) {
  const seen = (t: Todo) => Math.max(lastSeen(t), live[t.id]?.at ?? 0)
  // Flat: an open part of an open parent is not a row of its own (it lives in its parent's modal).
  const ids = new Map(todos.map((t) => [t.id, t]))
  const flat = (t: Todo) => !(t.parent && ids.get(t.parent) && open(ids.get(t.parent)!))
  const log = [...g.handling, ...g.later].filter(flat).sort((a, b) => Number(!!b.priority) - Number(!!a.priority) || Number(!!live[b.id]?.live) - Number(!!live[a.id]?.live) || seen(b) - seen(a))
  // Urgent apart: starred, due today or late, due tomorrow, or a gate with a worker waiting on it. g.mine is already priority/due-first.
  const tomorrow = day(now + DAY)
  const urgent = (t: Todo) => !!t.priority || (!!t.due && t.due.slice(0, 10) <= tomorrow) || (!!t.gate && !!live[t.id]?.live)
  return { today: g.mine.filter(urgent), wait: g.mine.filter((t) => !urgent(t)), parked: g.parked, log, someday: g.someday, doneToday: g.doneToday, logbook: g.logbook }
}
