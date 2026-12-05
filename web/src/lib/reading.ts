// Where the user was in each thing under ~/Ref: GET/PUT /api/reading (reading.mjs, log_state in log.sqlite), so the phone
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
export const places = () =>
  (all ??= fetch("/api/reading")
    .then((r) => (r.ok ? r.json() : Promise.reject()))
    .catch(local))

// Only what is read: under ~/Ref (or its old name).
export const readable = (path: string) => /^~\/Ref(erence)?\//.test(path)
// What is read through and finished (papers, not docs or devices): reading/ (research/ is gone).
export const tracked = (path: string) => /^~\/Ref\/reading\//.test(path)

// How far through, 0–1, from the saved label ("p. 5 of 355", "40%"); undefined when it doesn't say.
export const progress = (p?: Place) => {
  const m = p?.label && (/(\d+) of (\d+)/.exec(p.label) ?? /(\d+)%/.exec(p.label))
  return m ? Math.min(1, Number(m[1]) / Number(m[2] ?? 100)) : undefined
}
export const finished = (p?: Place) => !!p && (p.done ?? (progress(p) ?? 0) >= 0.97)

async function record(path: string, place: Place) {
  const map = await places()
  map[path] = place
  try {
    const l = local()
    l[path] = place
    // eslint-disable-next-line no-restricted-properties -- the offline copy of /api/reading's places (reading records, not view state)
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(l).slice(-200))))
  } catch {
    // storage full or off: the server copy is enough
  }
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
