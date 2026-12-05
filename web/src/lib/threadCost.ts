// What an artifact or room has cost, this week (rolling 7 days) and lifetime. Pills mark the week, since a lifetime
// total only grows (UI.md §Rules 7); the window shows both. Refetched at most once a minute while something shows it.
// Source: GET /api/cost/items (Usage's one definition: artifact = its thread + the jobs made for it; room = its thread
// + everything homed in it; .artifacts[id] / .rooms[id] = {week, lifetime}; main chat = artifacts["1"]). Until that
// route answers, per-thread totals from GET /api/cost/daily (with ?from= for the week), rooms summed here, no jobs.
import { useEffect, useSyncExternalStore } from "react"
import type { ArtifactItem, RoomItem } from "@/components/ArtifactCard"

type Costs = Record<string, number>
// whole: the totals already include a room's contents (from /api/cost/items).
let costs: { week: Costs; life: Costs; whole?: boolean } = { week: {}, life: {} }
let fetched = 0
let whole = false
const threadsOf = (q: string) =>
  fetch(`/api/cost/daily${q}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => (j?.threads as Costs) ?? {})
type Item = { week?: number; lifetime?: number }
const fromItems = () =>
  fetch("/api/cost/items")
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j?.artifacts) return null
      const all: Record<string, Item> = { ...j.artifacts, ...j.rooms }
      const pick = (k: keyof Item) => Object.fromEntries(Object.entries(all).map(([id, v]) => [id, v?.[k] ?? 0]))
      return { week: pick("week"), life: pick("lifetime"), whole: true }
    })
    .catch(() => null)
const subs = new Set<() => void>()
const refresh = () => {
  if (Date.now() - fetched < 60_000) return
  fetched = Date.now()
  fromItems()
    .then((c) => c ?? Promise.all([threadsOf(`?from=${Date.now() - 7 * 864e5}`), threadsOf("")]).then(([week, life]) => ({ week, life })))
    .then((c) => {
      costs = c
      whole = "whole" in c
      subs.forEach((f) => f())
    })
    .catch(() => {})
}
// Refetched every minute while something shows a cost, and on coming back to the page: a view left open (the laptop's
// AAF window, 16 Nov) otherwise kept the figure from when it opened while the phone, opened fresh, showed today's.
let timer: ReturnType<typeof setInterval> | undefined
const onVisible = () => document.visibilityState === "visible" && refresh()
const subscribe = (f: () => void) => {
  subs.add(f)
  if (!timer) {
    timer = setInterval(() => document.visibilityState === "visible" && refresh(), 60_000)
    document.addEventListener("visibilitychange", onVisible)
  }
  return () => {
    subs.delete(f)
    if (!subs.size && timer) {
      clearInterval(timer)
      timer = undefined
      document.removeEventListener("visibilitychange", onVisible)
    }
  }
}

export const useThreadCosts = () => {
  useEffect(refresh, [])
  return useSyncExternalStore(subscribe, () => costs)
}

// A thing's cost: its own thread, plus (for a room) everything homed in it, all the way down. References don't count.
// From /api/cost/items the server has already summed it.
export const costIn = (id: number, costs: Costs, list: ArtifactItem[], rooms: RoomItem[]): number => {
  const own = costs[id] ?? 0
  if (whole || !rooms.some((r) => r.id === id)) return own
  const kids = [...list, ...rooms].filter((x) => x.home === id && x.id !== id)
  return kids.reduce((s, x) => s + costIn(x.id, costs, list, rooms), own)
}
