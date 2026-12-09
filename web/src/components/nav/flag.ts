import { organ } from "@/lib/instance"
import { LIBRARY, type Modal } from "@/lib/modals"

// The nav shell: one way to navigate Artifacts, Memory and Library. On by default; a device with localStorage.nav = "0" keeps the old views, exactly as they were.
export const navOn = (() => {
  try {
    // eslint-disable-next-line no-restricted-properties -- a developer switch (lib/preview.ts), per device
    return localStorage.getItem("nav") !== "0"
  } catch {
    return false
  }
})()

// Each organ's own thread (memos/memory.md, memos/library.md). A Memory file opens beside Memory's; a Library item
// beside the thread that mentions it most (nav/Doc), the Library's when none does, and the shelf beside the Library's.
export const OWNER = { memory: organ("memory"), library: organ("ref") } as const

// The thread a modal streams beside it, besides an artifact's own: a file opened in the shell (its owner), and with the
// flag on the Library's shelf (the Library thread). ArtifactCard's follow streams it; Modals draws only the topmost.
// A todo owned by a thread opens in that thread, the todo pinned on top;
// a device with ?preview=todothread:0 keeps the old modal.
export const todoThreadOn = (() => {
  try {
    // eslint-disable-next-line no-restricted-properties -- a developer switch (lib/preview.ts), per device
    return localStorage.getItem("todothread") !== "0"
  } catch {
    return false
  }
})()
// Each todo's owner thread, kept by Modals from the list it has (a todo owned by the main chat stays a modal).
export const todoOwners = new Map<string, number>()

export const threadOf = (m: Modal): number | undefined =>
  m.kind === "todo" ? (todoThreadOn ? todoOwners.get(m.id) : undefined) : m.kind === "artifact" ? m.id : m.kind === "file" ? (m.owner ?? (navOn && m.path === LIBRARY && !m.line ? OWNER.library : undefined)) : undefined
