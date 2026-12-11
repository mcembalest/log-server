// The background services' last day, live from /api/services (server/services.ts): one row per service, the requests
// log.server heard it make as a hairline histogram across the day, a tick at each restart or deploy, its state at the
// right. A chart, not a diagram, so it lives here rather than in How Log works' graphs (the Services tab draws it).
import { useEffect, useState } from "react"

type Svc = { name: string; state: string; pid?: number; runs?: number; lastExit?: string; interval?: number; ports: number[]; upS?: number; health?: { ok: boolean; ms: number } }
type Data = { at: number; services: Svc[]; deploys: { at: number; line: string }[]; history: { at: number; name: string; what: string }[]; requests?: Record<string, [number, number][]> } // requests: [ms, n]

const KEPT = "services.day.v2"
export function useServices() {
  const [d, setD] = useState<Data | undefined>(() => {
    try {
      return JSON.parse(localStorage.getItem(KEPT) ?? "null") ?? undefined
    } catch {
      return undefined
    }
  })
  useEffect(() => {
    let live = true
    const load = () =>
      fetch("/api/services")
        .then((r) => (r.ok ? r.json() : undefined))
        .then((v) => {
          if (!live || !v) return
          setD(v)
          try {
            localStorage.setItem(KEPT, JSON.stringify(v))
          } catch {}
        })
        .catch(() => {})
    load()
    const t = setInterval(load, 15_000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [])
  return d
}

const ago = (s?: number) => (s === undefined ? "" : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`)
const DAY = 86400_000
const BINS = 96 // 15 minutes each
const ORDER = ["log.server", "log.engine", "log.watchdog", "rune-www", "rune-motion-export", "lambda-desk-api", "comma-marimo", "aplang.playground"]
// Callers log.server hears that aren't services: the user's devices over the tailnet, and this Mac.
const CALLERS: Record<string, string> = { tailnet: "The user, over the tailnet", "this mac's browser": "this Mac's browser", "a local script": "local scripts" }
const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })

type Row = { name: string; label: string; state?: string; down?: boolean; bins: number[]; calls: number; ticks: { at: number; what: string }[] }

export function ServicesDay({ d }: { d: Data }) {
  const end = d.at
  const start = end - DAY
  const bin = (at: number) => Math.floor(((at - start) / DAY) * BINS)
  const binsOf = (name: string) => {
    const b = new Array(BINS).fill(0)
    for (const [at, n] of d.requests?.[name] ?? []) if (bin(at) >= 0 && bin(at) < BINS) b[bin(at)] += n
    return b
  }
  const deploys = d.deploys.filter((p) => p.at >= start)
  const nearDeploy = (at: number) => deploys.some((p) => Math.abs(p.at - at) < 120_000)
  const rows: Row[] = [
    ...[...d.services]
      .sort((a, b) => ((ORDER.indexOf(a.name) + 99) % 99) - ((ORDER.indexOf(b.name) + 99) % 99))
      .map((s) => {
        const up = s.state === "running" || !!s.interval
        const bins = binsOf(s.name)
        return {
          name: s.name,
          label: s.name,
          down: !up,
          state: `${s.interval ? `every ${s.interval} s` : up ? `up ${ago(s.upS)}` : "down"}${s.health && !s.health.ok ? " · no answer" : ""}`,
          bins,
          calls: bins.reduce((a, n) => a + n, 0),
          ticks: [
            ...d.history.filter((h) => h.name === s.name && h.at >= start && !["up", "healthy"].includes(h.what) && !(h.what === "restart" && nearDeploy(h.at))),
            ...(s.name === "log.server" ? deploys.map((p) => ({ at: p.at, what: "deploy" })) : []),
          ],
        }
      }),
    ...Object.entries(CALLERS)
      .filter(([k]) => d.requests?.[k]?.length)
      .map(([k, label]) => {
        const bins = binsOf(k)
        return { name: k, label, bins, calls: bins.reduce((a, n) => a + n, 0), ticks: [] }
      }),
  ]
  return (
    <figure className="font-mono text-meta" data-services-day>
      <div className="flex flex-col gap-2.5">
        {rows.map((r) => {
          const top = Math.max(1, ...r.bins)
          return (
            <div key={r.name}>
              <div className="flex items-baseline justify-between gap-3">
                <span className={r.down ? "truncate text-destructive line-through" : r.state ? "truncate text-foreground" : "truncate font-sans text-muted-foreground"}>{r.label}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {r.calls ? `${r.calls.toLocaleString()} calls` : ""}
                  {r.calls && r.state ? " · " : ""}
                  {r.state}
                </span>
              </div>
              <svg viewBox={`0 0 ${BINS} 10`} preserveAspectRatio="none" className="mt-0.5 block h-2.5 w-full overflow-visible" aria-label={`${r.label}: calls to log.server over the last day`}>
                <line x1="0" x2={BINS} y1="10" y2="10" strokeWidth={0.5} vectorEffect="non-scaling-stroke" className="stroke-border" />
                {r.bins.map((n, i) => n > 0 && <rect key={i} x={i + 0.12} width={0.76} y={10 - Math.max(0.8, (n / top) * 10)} height={Math.max(0.8, (n / top) * 10)} className="fill-foreground/60" />)}
                {r.ticks.map((t, i) => {
                  const x = ((t.at - start) / DAY) * BINS
                  return (
                    <line key={i} x1={x} x2={x} y1="-1" y2="10" strokeWidth={1.25} vectorEffect="non-scaling-stroke" className={t.what === "deploy" ? "stroke-brand" : "stroke-destructive"}>
                      <title>{`${t.what} ${time(t.at)}`}</title>
                    </line>
                  )
                })}
              </svg>
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between font-sans text-muted-foreground">
        <span>{time(start)}</span>
        <span>
          calls to log.server per 15 min · <span className="text-brand-text">deploys</span> · <span className="text-destructive">restarts</span>
        </span>
        <span>now</span>
      </div>
    </figure>
  )
}
