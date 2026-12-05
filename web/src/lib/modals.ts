// Every modal in log's view is an entry on one stack, and every entry is a hash: #sheet, #library, #artifacts,
// #todos (the four systems in the top bar), and #sheet/<cel>, #file/<path>, #artifact/<id>, #todo/<id>,
// #teach/<topic>, #teach/<topic>/<part> (a part of a picture), #cost (#cost/workers), #memory, #doc/<owner>/<path> (a file beside its owner thread). Opening pushes
// a history entry whose hash is the new top, so the address restores the top modal, a reload restores the whole stack
// (it is kept in history.state), and Back, a phone's back gesture or the browser's, closes the top one. A modal
// opened from another stacks on it; closing it returns to the one below.
// Kept tiny: it is in the main bundle; components/Modals renders the stack.
import { useSyncExternalStore } from "react"
import type { CelTarget } from "@/lib/cels"
import { FOLDED, LESSONS, type Topic } from "@/lib/teach"
import { REF } from "@/lib/instance"

export type Modal =
  | { kind: "sheet"; cel?: CelTarget }
  | { kind: "file"; path: string; line?: number; owner?: number } // ~/Ref is the Library; owner: beside that thread (#doc)
  | { kind: "artifacts" }
  | { kind: "artifact"; id: number }
  | { kind: "todos" }
  | { kind: "todo"; id: string }
  | { kind: "teach"; topic: Topic }
  | { kind: "part"; id: string } // "<tab>/<part>": one part of How Log works' pictures (components/teach/parts.ts)
  | { kind: "explore"; id: string } // one name in the Log explorer, in depth (components/explorer/NodeSheet)
  | { kind: "q"; name: string; day?: string; args?: string } // the records behind a number: a named query's rows and its SQL (components/Records)
  | { kind: "cost"; span?: "workers" }
  | { kind: "memory" }
  | { kind: "secrets" }

export const LIBRARY = REF

export function hashOf(m: Modal): string {
  switch (m.kind) {
    case "sheet": {
      const c = m.cel?.label ?? m.cel?.worker
      return c ? `#sheet/${encodeURIComponent(c)}` : "#sheet"
    }
    case "file":
      // A Memory or Library file opened from the nav shell (components/nav, flag nav), beside its organ's owner thread.
      if (m.owner) return `#doc/${encodeURIComponent(`${m.owner}/${m.path}`)}`
      return m.path === LIBRARY && !m.line ? "#library" : `#file/${encodeURIComponent(m.line ? `${m.path}:${m.line}` : m.path)}`
    case "artifact":
      return `#artifact/${m.id}`
    case "todo":
      return `#todo/${encodeURIComponent(m.id)}`
    case "teach":
      return `#teach/${m.topic}`
    case "part":
      return `#teach/${m.id}`
    case "explore":
      return `#explore/${encodeURIComponent(m.id)}`
    case "q":
      return `#q/${encodeURIComponent((m.day ? `${m.name}/${m.day}` : m.name) + (m.args ? `?${m.args}` : ""))}`
    case "cost":
      return m.span ? `#cost/${m.span}` : "#cost"
    default:
      return `#${m.kind}`
  }
}

export function parse(hash: string): Modal | undefined {
  const m = /^#([a-z]+)(?:\/(.+))?$/.exec(hash)
  if (!m) return undefined
  let arg: string | undefined
  try {
    arg = m[2] && decodeURIComponent(m[2])
  } catch {
    return undefined
  }
  switch (m[1]) {
    case "sheet":
      return { kind: "sheet", cel: arg ? (/^[01.]+$|^macro$/.test(arg) ? { label: arg } : { worker: arg }) : undefined }
    case "library":
      return { kind: "file", path: LIBRARY }
    case "file": {
      if (!arg) return undefined
      const line = /:(\d+)$/.exec(arg)
      return line ? { kind: "file", path: arg.slice(0, line.index), line: Number(line[1]) } : { kind: "file", path: arg }
    }
    case "cost":
      return !arg ? { kind: "cost" } : arg === "workers" ? { kind: "cost", span: "workers" } : undefined
    case "artifacts":
    case "todos":
    case "memory":
    case "secrets":
      return arg ? undefined : { kind: m[1] }
    case "artifact":
      return arg && /^\d+$/.test(arg) ? { kind: "artifact", id: Number(arg) } : undefined
    case "todo":
      return arg ? { kind: "todo", id: arg } : undefined
    case "explore":
      return arg ? { kind: "explore", id: arg } : undefined
    case "q": {
      // #q/<name>[/<day>][?thread=&todo=&from=&to=], the view's parameters as /api/q takes them
      const q = arg ? /^([\w-]+)(?:\/(\d{4}-\d\d-\d\d))?(?:\?([\w=&.-]+))?$/.exec(arg) : null
      return q ? { kind: "q", name: q[1], day: q[2], args: q[3] } : undefined
    }
    case "doc": {
      const d = arg ? /^(\d+)\/(.+)$/.exec(arg) : null
      return d ? { kind: "file", path: d[2], owner: Number(d[1]) } : undefined
    }
    case "about":
      return { kind: "teach", topic: "log" }
    case "teach": {
      const part = arg && /^([a-z]+)\/[a-z0-9-]+$/.exec(arg)
      // An old part link (#teach/rex/land) opens the same slug under the tab it moved to.
      if (part) return LESSONS.some((l) => l.topic === part[1]) ? { kind: "part", id: arg! } : FOLDED[part[1]] ? { kind: "part", id: `${FOLDED[part[1]]}/${arg!.split("/")[1]}` } : undefined
      return LESSONS.some((l) => l.topic === arg) ? { kind: "teach", topic: arg as Topic } : arg && FOLDED[arg] ? { kind: "teach", topic: FOLDED[arg] } : undefined
    }
  }
}

// ---- The stack ----
// history.state: { modals: the stack's hashes, base: how many of them were there before this run of pushes }. Every
// entry at or above base was pushed (one history entry each), so closing it is history.back(); one below base (a
// link opened in a fresh tab, a reload) is closed by replacing the entry.
export type Entry = { key: number; hash: string; modal: Modal }
type State = { modals: string[]; base: number }

let stack: Entry[] = []
let base = 0
let key = 0
const subs = new Set<() => void>()

const stateOf = (): State | undefined => {
  const s = history.state as Partial<State> | null
  return Array.isArray(s?.modals) ? { modals: s.modals.filter((h) => parse(h)), base: s.base ?? 0 } : undefined
}

// The entries for these hashes, keeping each one that stays where it was (so it isn't remounted).
function show(hashes: string[]) {
  const next = hashes.map((h, i) => (stack[i]?.hash === h ? stack[i] : { key: ++key, hash: h, modal: parse(h)! }))
  if (next.length === stack.length && next.every((e, i) => e === stack[i])) return
  stack = next
  subs.forEach((fn) => fn())
}

const url = (hashes: string[]) => location.pathname + location.search + (hashes.at(-1) ?? "")

function write(hashes: string[], b: number, push: boolean) {
  base = b
  const s: State = { modals: hashes, base }
  if (push) history.pushState(s, "", url(hashes))
  else history.replaceState(s, "", url(hashes))
  show(hashes)
}

// Back or forward: the stack that entry had. A link to a hash (a click, or the address typed): it opens on the stack.
window.addEventListener("popstate", () => {
  const s = stateOf()
  if (s) {
    base = s.base
    return show(s.modals)
  }
  const m = parse(location.hash)
  const hashes = stack.map((e) => e.hash)
  if (m) write([...hashes, hashOf(m)], base, false)
  else write([], 0, false)
})

// On load: the stack from before a reload, or the modal the address names.
{
  const s = stateOf()
  const m = parse(location.hash)
  if (s && s.modals.at(-1) === (m && hashOf(m))) write(s.modals, Math.min(s.base, s.modals.length), false)
  else write(m ? [hashOf(m)] : [], m ? 1 : 0, false)
}

// A modal already on the stack isn't opened twice: the ones over it close instead.
export function openModal(m: Modal) {
  const h = hashOf(m)
  const hashes = stack.map((e) => e.hash)
  const i = hashes.lastIndexOf(h)
  if (i >= 0) return closeModal(hashes.length - 1 - i)
  write([...hashes, h], base, true)
}

// The top modal becomes this one, in place (a lesson's link to another lesson).
export function replaceTop(m: Modal) {
  const hashes = stack.map((e) => e.hash)
  if (!hashes.length) return openModal(m)
  write([...hashes.slice(0, -1), hashOf(m)], base, false)
}

// A lesson opens over whatever is open; from a lesson, another lesson takes its place, back at the top.
export const openTeach = (topic: Topic) => (stack.at(-1)?.modal.kind === "teach" ? replaceTop : openModal)({ kind: "teach", topic })

// A part of a picture opens over whatever is open (a tab, or another part), so Back steps out one level.
export const openPart = (id: string) => openModal({ kind: "part", id })

// Close the parts open over a tab: every part modal on top of the stack.
export function closeParts() {
  let n = 0
  while (n < stack.length && stack[stack.length - 1 - n].modal.kind === "part") n++
  closeModal(n)
}

// Close the top n modals (default 1).
export function closeModal(n = 1) {
  n = Math.min(n, stack.length)
  if (n <= 0) return
  const hashes = stack.map((e) => e.hash)
  const left = hashes.length - n
  if (left >= base) history.go(-n)
  else write(hashes.slice(0, left), left, false)
}

export const closeAll = () => closeModal(stack.length)

// Close down to the entry with this key (it stays).
export function closeTo(k: number) {
  const i = stack.findIndex((e) => e.key === k)
  if (i >= 0) closeModal(stack.length - 1 - i)
}

// Close one entry wherever it is (normally the top: only the top one gets Esc, a click outside or close).
export function closeEntry(k: number) {
  const i = stack.findIndex((e) => e.key === k)
  if (i < 0) return
  if (i === stack.length - 1) return closeModal()
  const hashes = stack.map((e) => e.hash).filter((_, j) => j !== i)
  write(hashes, Math.min(base, i), false)
}

export const modals = () => stack
export const onModals = (fn: () => void) => {
  subs.add(fn)
  return () => void subs.delete(fn)
}
export const useModals = () => useSyncExternalStore(onModals, modals)

// For the menu bar app: its count opens the todo that waits on the user.
;(window as unknown as { logOpenTodo: (id: string) => void }).logOpenTodo = (id: string) => openModal({ kind: "todo", id })
