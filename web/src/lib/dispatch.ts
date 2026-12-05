// "Something's wrong" from any screen (briefs/BRIEF-dispatch.md): the user's words, plus where they were, go to the thread
// that owns the screen, which answers them and passes it to the Log room when it isn't theirs or spans systems
// (the user, gate dispatch, 2026-11-14 11:51: "Screen's owner first"). Every report but the main chat's also goes to the
// Log room as a one-line copy, so it can watch for repeats and drift; it does not route.
//
// The routing map lives here and only here: a lookup by the top modal's kind, never a judgment. The server (POST
// /api/dispatch in log.mjs) checks the thread exists and delivers. Live since 2026-11-14 (BRIEF-dispatch-2): the ? menu on every
// window and on the main chat.
import { postOnce } from "@/lib/send"
import { type Modal, modals } from "@/lib/modals"

import { MAIN, organ } from "@/lib/instance"

export { MAIN }
export const LOG_ROOM = organ("room")

// Each window's owner thread. An open artifact goes to its own thread (whereOf).
export const OWNERS = {
  sheet: { screen: "Workers", to: organ("workers") },
  todos: { screen: "Todos", to: organ("todos") },
  todo: { screen: "Todos", to: organ("todos") },
  file: { screen: "Ref", to: organ("ref") },
  cost: { screen: "Usage", to: organ("usage") },
  memory: { screen: "Memory", to: organ("memory") },
  artifacts: { screen: "Artifacts", to: organ("artifacts") },
  teach: { screen: "How log works", to: organ("ui") },
  part: { screen: "How log works", to: organ("ui") },
  explore: { screen: "Log explorer", to: organ("ui") },
  q: { screen: "Records behind a number", to: organ("usage") },
  secrets: { screen: "Give log a secret", to: MAIN },
} as const satisfies Record<Exclude<Modal["kind"], "artifact">, { screen: string; to: number }>

export type Where = { screen: string; to: number; item?: string }

export function whereOf(m: Modal | undefined): Where {
  if (!m) return { screen: "the main chat", to: MAIN }
  switch (m.kind) {
    case "artifact":
      return { screen: "an artifact", to: m.id, item: `artifact ${m.id}` }
    case "sheet": {
      const cel = m.cel?.label ?? m.cel?.worker
      return { ...OWNERS.sheet, item: cel ? `cel ${cel}` : undefined }
    }
    case "todo":
      return { ...OWNERS.todo, item: `todo ${m.id}` }
    case "file":
      return { ...OWNERS.file, item: m.path + (m.line ? `:${m.line}` : "") }
    case "cost":
      return { ...OWNERS.cost, item: m.span }
    case "teach":
      return { ...OWNERS.teach, item: m.topic }
    case "part":
      return { ...OWNERS.part, item: m.id }
    case "explore":
      return { ...OWNERS.explore, item: m.id }
    case "q":
      return { ...OWNERS.q, item: m.day ? `${m.name} ${m.day}` : m.name }
    default:
      return OWNERS[m.kind]
  }
}

export type Report = Where & { text: string; tab?: string; title?: string; url: string; at: number }
export type Sent = { to: number; name: string; copy?: number }

// What the report carries without the user typing it: the top window, its open item, the tab and title shown in it, the
// address with the whole modal stack, and the time.
export function reportOf(text: string, card?: Element | null): Report {
  const top = modals().at(-1)
  const tab = card?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() || undefined
  // An artifact's header carries its path as well; the server names an artifact from its own index instead.
  const title = top?.modal.kind === "artifact" ? undefined : card?.querySelector("[data-modal-header] h2")?.textContent?.trim() || undefined
  const stack = modals().map((e) => e.hash).join(" ")
  return { ...whereOf(top?.modal), text, tab, title, url: location.pathname + location.search + (stack ? ` ${stack}` : ""), at: Date.now() }
}

export async function dispatch(r: Report): Promise<Sent> {
  const res = await postOnce("/api/dispatch", r)
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  return res.json()
}

// The Mac shortcut: ⌘⇧E ("error"), ctrl+shift+E elsewhere. Neither Safari, Chrome nor log.app use it.
export const isShortcut = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "e"
