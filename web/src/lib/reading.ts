// Where the user was in each thing under ~/Ref: GET/PUT /api/reading (reading.ts, log_state in log.sqlite), so the phone
// and the Mac share it. localStorage keeps a copy, and stands in when the server doesn't answer.
export type Pos = Record<string, number>
export type Place = { pos: Pos; label?: string; t: number; done?: boolean }

const KEY = "log-reading"
const local = (): Record<string, Place> => {
  try {
    // eslint-disable-next-line no-restricted-properties -- the offline copy of /api/reading's places (reading records, not view state)
    return JSON.parse(localStorage.getItem(KEY) ?? "{}")
  } catch {
    return {}
  }
}

let all: Promise<Record<string, Place>> | undefined
let currentPlaces: Record<string, Place> | undefined
let refreshing: Promise<Record<string, Place>> | undefined

export function mergePlaces(localMap: Record<string, Place>, remoteMap: Record<string, Place>): Record<string, Place> {
  const out: Record<string, Place> = { ...remoteMap }
  for (const [k, v] of Object.entries(localMap)) {
    const r = out[k]
    if (!r || (v.t ?? 0) >= (r.t ?? 0)) out[k] = v
  }
  return out
}

const saveLocal = (map: Record<string, Place>) => {
  try {
    // eslint-disable-next-line no-restricted-properties -- the offline copy of /api/reading's places (reading records, not view state)
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(map).slice(-200))))
  } catch {
    // storage full or off: the server copy is enough
  }
}

export const places = () =>
  (all ??= fetch("/api/reading")
    .then((r) => (r.ok ? (r.json() as Promise<Record<string, Place>>) : Promise.reject()))
    .then((remote) => {
      const merged = mergePlaces(currentPlaces ?? local(), remote)
      currentPlaces = merged
      saveLocal(merged)
      return merged
    })
    .catch(() => {
      currentPlaces ??= local()
      return currentPlaces
    }))

// Re-fetch reading places from the server so another device's progress shows up without a page reload.
export const refreshPlaces = (): Promise<Record<string, Place>> => {
  if (typeof fetch === "undefined") return places()
  if (refreshing) return refreshing
  const req = fetch("/api/reading")
    .then((r) => (r.ok ? (r.json() as Promise<Record<string, Place>>) : Promise.reject()))
    .then((remote) => {
      const merged = mergePlaces(currentPlaces ?? local(), remote)
      currentPlaces = merged
      all = Promise.resolve(merged)
      saveLocal(merged)
      return merged
    })
    .catch(() => places())
    .finally(() => {
      if (refreshing === req) refreshing = undefined
    })
  refreshing = req
  return req
}

// Library roots: configured places.library (default ~/.log-server/library), plus legacy ~/Ref aliases.
const trimSlash = (p: string) => p.replace(/\/+$/, "")
const configuredLibrary = (): string | undefined => {
  const p = (globalThis as { __log?: { places?: { library?: string; ref?: string } } }).__log?.places
  return p?.library ?? p?.ref
}
const libraryRoots = (): string[] => {
  const cfg = configuredLibrary()
  return [...new Set([...(cfg ? [trimSlash(cfg)] : []), "~/.log-server/library", "~/Ref", "~/Reference"])]
}
export const isLibraryRoot = (path: string) => libraryRoots().includes(trimSlash(path))
export const stripLibraryPrefix = (path: string): string => {
  for (const root of libraryRoots()) {
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1)
  }
  return path
}
// Only what is read: under the Library root (or its legacy ~/Ref alias).
export const readable = (path: string) => libraryRoots().some((root) => path.startsWith(`${root}/`))
// Any concrete file under the Library root (not the root directory itself), eligible for Library's last-opened state.
export const isRefFile = (path: string) => readable(path) && !isLibraryRoot(path)
// What is read through and finished (papers, not docs or devices): reading/ (research/ is gone).
export const tracked = (path: string) => libraryRoots().some((root) => path.startsWith(`${root}/reading/`))

// Library's last-opened file state (view store key "ref.open"): remembers the last file opened under ~/Ref so the
// Library shelf can offer Resume, and tracks whether the file was left open (auto-reopen on fresh #library) vs.
// explicitly closed back to the shelf (stay on the shelf with Resume at the top).
export const REF_OPEN = "ref.open"
export type RefOpen = { path: string; title?: string; open?: boolean; at?: number }

export function parseRefOpen(v: unknown): RefOpen | undefined {
  if (!v || typeof v !== "object") return undefined
  const rec = v as Partial<RefOpen>
  if (typeof rec.path !== "string" || !isRefFile(rec.path)) return undefined
  return {
    path: rec.path,
    title: typeof rec.title === "string" ? rec.title : undefined,
    open: typeof rec.open === "boolean" ? rec.open : undefined,
    at: typeof rec.at === "number" ? rec.at : undefined,
  }
}

export function openRefState(prev: RefOpen | undefined, path: string, title?: string, now = Date.now()): RefOpen {
  return {
    path,
    title: title ?? (prev?.path === path ? prev.title : undefined),
    open: true,
    at: now,
  }
}

export function retitleRefState(prev: RefOpen | undefined, path: string, title: string): RefOpen | undefined {
  if (!prev || prev.path !== path) return undefined
  if (prev.title === title) return undefined
  return { ...prev, title }
}

export function closeRefState(prev: RefOpen | undefined, path?: string, now = Date.now()): RefOpen | undefined {
  if (!prev) return undefined
  if (path && prev.path !== path) return undefined
  if (prev.open === false) return undefined
  return { ...prev, open: false, at: now }
}

export const shouldAutoReopen = (k: RefOpen | undefined): k is RefOpen => !!k && k.open === true && isRefFile(k.path)

// How far through, 0–1, from the saved label ("p. 5 of 355", "40%"); undefined when it doesn't say.
export const progress = (p?: Place) => {
  const m = p?.label && (/(\d+) of (\d+)/.exec(p.label) ?? /(\d+)%/.exec(p.label))
  return m ? Math.min(1, Number(m[1]) / Number(m[2] ?? 100)) : undefined
}
export const finished = (p?: Place) => !!p && (p.done ?? (progress(p) ?? 0) >= 0.97)

async function record(path: string, place: Place) {
  const map = await places()
  map[path] = place
  currentPlaces = map
  saveLocal(map)
  const { pos, label, done } = place
  fetch("/api/reading", { method: "PUT", body: JSON.stringify({ path, pos, label, done }), keepalive: true }).catch(() => {})
}

export async function remember(path: string, pos: Pos, label?: string) {
  const old = (await places())[path]
  await record(path, { pos, label, t: Date.now(), done: old?.done })
}

// Mark finished (or not), keeping the place; the pos/label go along so an older server keeps them too.
export async function markDone(path: string, done: boolean) {
  const old = (await places())[path]
  await record(path, { pos: old?.pos ?? {}, label: old?.label, t: Date.now(), done })
}
