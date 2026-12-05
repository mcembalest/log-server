// Open or folded, for every collapsible thing in log's view (a room in the Artifacts list, a gate's why, a job line's
// record, a step's script): one store, keyed by what the thing is (room:<id>, todo:<id>:why, msg:<id>, tool:<id>:code),
// never by where it sits in a list. It lives outside React, so re-renders, data refreshes, remounts (a modal closed
// and reopened, the stream reconnecting) don't touch it, and in view state (lib/view.ts), so a reload (after a build)
// doesn't either, on this device or another, like the Library's sort. Only what was changed from its default is kept,
// newest last, capped.
import { useCallback, useSyncExternalStore } from "react"
import { adopt, getView, onView, setView } from "@/lib/view"

// One view-state key, "fold" (lib/view.ts); a value is at most 2 KB, so the newest toggles that fit are kept.
const KEY = "fold"
const MAX = 1900
type Folds = Record<string, boolean>
// The newest that fit (oldest first, so the oldest go).
const fit = (f: Folds): Folds => {
  const next = { ...f }
  const ids = Object.keys(next)
  while (ids.length > 1 && JSON.stringify(next).length > MAX) delete next[ids.shift()!]
  return next
}
adopt(KEY, "log.folds", (s) => fit(JSON.parse(s) ?? {}))
const folds = (): Folds => getView<Folds>(KEY, {})

export function setFold(id: string, open: boolean) {
  const next = { ...folds() }
  delete next[id] // re-added last: newest last
  next[id] = open
  setView(KEY, fit(next))
}

// [open, setOpen] for the thing with this id; byDefault when it was never toggled here.
export function useFold(id: string, byDefault = false): [boolean, (open: boolean) => void] {
  const kept = useSyncExternalStore(onView, () => folds()[id])
  const set = useCallback((open: boolean) => setFold(id, open), [id])
  return [kept ?? byDefault, set]
}
