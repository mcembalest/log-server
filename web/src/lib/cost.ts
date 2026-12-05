// Opening the Cost explorer (components/CostExplorer) from the contact card's Usage: a modal at #cost (lib/modals).
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { openModal } from "@/lib/modals"
export const openCost = () => openModal({ kind: "cost" })

// Formatting and chart helpers shared by the cost views (CostToday, CostExplorer, ClaudeCode, Workers).

export const usd = (n?: number) =>
  n === undefined || !Number.isFinite(n) ? "–" : n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : n > 0 ? `$${n.toFixed(4)}` : "$0"
export const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)))
export const fmtHour = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric" })

export const useWidth = () => {
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.round(el.getBoundingClientRect().width)))
    ro.observe(el)
    setW(Math.round(el.getBoundingClientRect().width))
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

export const niceTicks = (max: number, n = 4) => {
  if (max <= 0) return [0]
  const raw = max / n
  const p = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw
  const out = []
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(v)
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step)
  return out
}
export const axisUsd = (v: number) => (v === 0 ? "$0" : v >= 1 ? `$${+v.toFixed(v >= 10 ? 0 : 1)}` : `$${+v.toFixed(v >= 0.1 ? 2 : 3)}`)

// Overall cost: log's own calls plus Claude Code's (Rexcel workers and every other session), for any bucket, day or
// window of /api/cost/daily. The one figure every cost view shows; the split stays inside "What it was spent on".
export const overall = (b?: { total: number; claudeCode?: { total: number } | null } | null) => (b ? b.total + (b.claudeCode?.total ?? 0) : 0)
// Tokens (fresh in, cache read and write, out) of the same bucket, log's plus Claude Code's.
type Toks = { input: number; output: number; cacheRead: number; cacheWrite: number }
export const overallTokens = (b?: { tokens?: Toks; claudeCode?: { tokens?: Toks } | null } | null) => {
  const sum = (t?: Toks) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0)
  return b ? sum(b.tokens) + sum(b.claudeCode?.tokens) : 0
}
export type Metric = "usd" | "tokens"
export const axisTokens = (v: number) => (v === 0 ? "0" : tokens(v))
export const cents = (n: number) => `$${n.toFixed(2)}`

// A bar with 2px rounded top corners (square on the baseline).
export const barPath = (x: number, top: number, w: number, base: number) => {
  const r = Math.max(0, Math.min(2, w / 2, (base - top) / 2))
  return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${base}Z`
}

// Cost marks, Google Maps style: one glyph per band, roughly a 1-2.5-5-10 step per decade.
// ¢ <10¢ · ¢¢ 10-24¢ · ¢¢¢ 25-49¢ · ¢¢¢¢ 50-99¢ · $ $1-9.99 · $$ $10-24 · $$$ $25-49 · $$$$ $50-99 · ! $100+ (an alert:
// worth re-deciding). Containers (a todo, an artifact, a room) are marked by the sum of what they hold. 0 or unknown: none.
export const costMark = (n?: number): string | null => {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return null
  if (n >= 100) return "!"
  const [unit, v] = n >= 1 ? ["$", n] : ["¢", n * 100]
  const k = v < 10 ? 1 : v < 25 ? 2 : v < 50 ? 3 : 4
  return unit.repeat(k)
}

// ---- Acknowledged ! (briefs/BRIEF-cost-ack.md) ----
// The user acknowledges a row's ! from its popover (components/CostAlert) or by answering its todo's "Still worth it?" gate.
// Held on the server (GET /api/cost/acks, POST /api/cost/ack; costhistory.mjs), so every client agrees: refetched every
// 15 s while a ! is on screen and whenever the page comes back into view. It shows again at the next $100 above the
// acknowledged figure; an artifact or room whose week dips below $100 loses its acknowledgement on the server.
export type CostKind = "job" | "todo" | "artifact" | "room"
export type CostAcks = Record<string, { usd: number; at: number }>
export const costKey = (kind: CostKind, id: string | number) => `${kind}:${id}`
export const ackReturnsAt = (usd: number) => (Math.floor(usd / 100) + 1) * 100
// Whether a row shows ! for this cost, given its acknowledgement.
export const alertShown = (cost: number | undefined, ack?: { usd: number }) => costMark(cost) === "!" && (!ack || (cost ?? 0) >= ackReturnsAt(ack.usd))
// The window a kind is marked by (UI.md §Rules 7): things that go on by their last 7 days, things that end by lifetime.
export const costWindow = (kind: CostKind) => (kind === "artifact" || kind === "room" ? "in 7 days" : "lifetime")

let acks: CostAcks = {}
let acksAt = 0
const ackSubs = new Set<() => void>()
const emitAcks = () => ackSubs.forEach((f) => f())
const loadAcks = (force = false) => {
  if (!force && Date.now() - acksAt < 10_000) return
  acksAt = Date.now()
  fetch("/api/cost/acks")
    .then((r) => (r.ok && r.headers.get("content-type")?.includes("json") ? r.json() : undefined))
    .then((d) => {
      if (!d || typeof d !== "object" || Array.isArray(d)) return
      acks = d
      emitAcks()
    })
    .catch(() => {})
}
const onShow = () => document.visibilityState === "visible" && loadAcks(true)
const subscribeAcks = (f: () => void) => {
  if (!ackSubs.size) {
    document.addEventListener("visibilitychange", onShow)
    window.addEventListener("focus", onShow)
  }
  ackSubs.add(f)
  loadAcks()
  const t = setInterval(loadAcks, 15_000)
  return () => {
    ackSubs.delete(f)
    clearInterval(t)
    if (!ackSubs.size) {
      document.removeEventListener("visibilitychange", onShow)
      window.removeEventListener("focus", onShow)
    }
  }
}
export const useCostAcks = (): CostAcks => useSyncExternalStore(subscribeAcks, () => acks)
// Acknowledge key at usd: hidden here at once, then on the server for every other client. Resolves to whether it held.
export const ackCost = async (key: string, usd: number): Promise<boolean> => {
  const prev = acks
  acks = { ...acks, [key]: { usd, at: Date.now() } }
  emitAcks()
  const r = await fetch("/api/cost/ack", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, usd }) }).catch(() => undefined)
  if (r?.ok) return true
  acks = prev
  emitAcks()
  return false
}
