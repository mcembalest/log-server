import { organ } from "@/lib/instance"
import { LIBRARY, type Modal } from "@/lib/modals"

// The nav shell (BRIEF-nav.md): one way to navigate Artifacts, Memory and Library. On since the user's "Turn it on" (gate nav,
// 2026-11-14 12:50); a device with localStorage.nav = "0" keeps the old views, exactly as they were.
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
export const threadOf = (m: Modal): number | undefined =>
  m.kind === "artifact" ? m.id : m.kind === "file" ? (m.owner ?? (navOn && m.path === LIBRARY && !m.line ? OWNER.library : undefined)) : undefined
