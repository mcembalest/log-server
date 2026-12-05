// The holdup line: what a todo is waiting on, worded from the server's records (todos.mjs liveLines), never written by
// an AI. Pure: no React, so node can run it. <HoldupLine /> draws the model this returns.
//   <label> · cel(<addr>) · <model> · <dur> · <doing> · <then/since>     (absent fields skipped)

export type HoldupState = "failed" | "tap" | "blocked" | "restart" | "restarting" | "checking" | "running" | "waiting" | "idle"
export type HoldupTone = "brand" | "amber" | "destructive" | "muted"

// Each open item's live record, from GET /api/todos. An older server sends only the first fields (no `state`).
export type Live = {
  live: boolean
  cel?: string
  block?: string
  doing?: string
  outcome?: string
  at: number
  since?: number
  state?: HoldupState
  why?: string
  tries?: number
  model?: string
  builderDoneAt?: number
  queuedCheck?: boolean
  waits?: string
  landed?: number | unknown[]
}

export type HoldupModel = {
  state: HoldupState | "plan"
  tone: HoldupTone
  label: string
  cel?: string
  block?: string
  parts: string[]
  waits?: string
}

export type HoldupTodo = {
  next?: string
  waits?: string
  gate?: string
  gateAt?: number
  parked?: boolean
  pending?: unknown
  error?: { why: string; at: number; attempts?: unknown[] }
}

// "<1m", "8m", "2h 10m", "2h", "3d".
export function compactDur(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60000))
  if (m < 1) return "<1m"
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
  return `${Math.floor(h / 24)}d`
}

const clean = (xs: (string | undefined | false)[]) => xs.filter((x): x is string => !!x && x !== "n/a")

export function formatHoldup(live: Live | undefined, todo: HoldupTodo | undefined, now: number, variant: "row" | "modal" | "sheet"): HoldupModel | null {
  const dur = (at?: number) => compactDur(now - (at ?? now))
  // A server without `state` (or no record at all): derive what the old line knew.
  let state: HoldupState | undefined = live?.state ?? (live ? (live.live ? "running" : "idle") : undefined)
  if (!live?.state && todo?.error) state = "failed"
  else if (!live && todo?.waits) state = "waiting"
  if (!state) return todo?.next && variant === "row" ? { state: "plan", tone: "muted", label: "plan", parts: [todo.next] } : null
  const l = live
  const cel = l?.cel
  const at = l?.at
  switch (state) {
    case "failed": {
      const rawWhy = l?.why ?? todo?.error?.why
      const why = rawWhy ? rawWhy.replace(/^(?:FAILED|ERROR):\s*/i, "").trim() || undefined : undefined
      const tries = l?.tries ?? (todo?.error?.attempts?.length ?? 0)
      const when = todo?.error?.at ?? at
      return { state, tone: "destructive", label: "failed", cel, block: l?.block, parts: clean([why, when ? `${dur(when)}\u00A0ago` : undefined, tries > 1 ? `tried ${tries} times` : undefined]) }
    }
    case "tap": {
      const when = l?.at ?? todo?.gateAt
      return { state, tone: "amber", label: "waiting on your tap", parts: clean([when ? dur(when) : undefined]) }
    }
    case "blocked":
      return { state, tone: "amber", label: "blocked", cel, block: l?.block, parts: clean([l?.why, dur(at)]) }
    case "restart": {
      const ld = l?.landed
      const n = Array.isArray(ld) ? ld.length : ld
      return { state, tone: "muted", label: "waiting on restart", parts: clean([n ? `${n} landed` : undefined, l?.since ? dur(l.since) : undefined]) }
    }
    case "restarting":
      return { state, tone: "muted", label: "restarting", cel, block: l?.block, parts: clean([dur(at)]) }
    case "checking":
      return { state, tone: "brand", label: "checking", cel, block: l?.block, parts: clean([l?.model, dur(l?.since ?? at), l?.doing, l?.builderDoneAt ? `builder done ${dur(l.builderDoneAt)}\u00A0ago` : undefined]) }
    case "running":
      return { state, tone: "brand", label: "running", cel, block: l?.block, parts: clean([l?.model, dur(l?.since ?? at), l?.doing, l?.queuedCheck ? "then checker" : undefined]) }
    case "waiting": {
      const waits = l?.waits ?? todo?.waits
      return { state, tone: "muted", label: "waiting on", waits, parts: clean([at ? dur(at) : undefined]) }
    }
    case "idle": {
      // Quiet planned rows say the plan; only a row with neither live work nor a plan says idle. The modal's Plan has its own part.
      if (variant === "row" && todo?.next) return { state: "plan", tone: "muted", label: "plan", parts: [todo.next] }
      if (!l) return null
      return { state, tone: "muted", label: "idle", parts: [`quiet ${dur(at)}`] }
    }
  }
}
