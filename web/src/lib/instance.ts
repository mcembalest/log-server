// This instance's organ threads and time zone (organs.mjs on the server), put into index.html as window.__log. Under
// the Vite dev server or a demo build there is none: every organ is then the main chat and the zone the browser's.
type Instance = { organs: Partial<Record<"log" | "workers" | "todos" | "artifacts" | "ref" | "usage" | "ui" | "memory" | "room", number>>; tz?: string }
const I: Instance = (globalThis as { __log?: Instance }).__log ?? { organs: {} }
export const MAIN = 1
export const organ = (role: keyof Instance["organs"]): number => I.organs[role] ?? MAIN
export const TZ: string = I.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone
