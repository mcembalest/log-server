// Concise Tufte footer HUD for the Topos Sheaf view.
import { ArrowUpRight } from "lucide-react"
import { fmtClock, fmtRel, fmtUsd, openThread } from "@/components/explorer/types"
import {
  fmtDur,
  STATE_META,
  TRUTH_META,
  type PlacedClient,
  type SheafClient,
  type SheafData,
  type SheafEdge,
  type SheafNode,
  type SheafWorker,
} from "@/components/explorer/sheaf-layout"
import { cn } from "@/lib/utils"

export type SheafTarget =
  | { kind: "node"; id: number }
  | { kind: "edge"; edge: SheafEdge }
  | { kind: "worker"; worker: SheafWorker }
  | { kind: "client"; id: string }
  | null

export function SheafDetailBar({
  activeTarget,
  data,
  byId,
  clientById,
  placedClients,
  visibleRows,
  openWorker,
}: {
  activeTarget: SheafTarget
  data?: SheafData
  byId: Map<number, SheafNode>
  clientById: Map<string, SheafClient>
  placedClients?: PlacedClient[]
  visibleRows: number
  openWorker: (w: SheafWorker) => void
}) {
  return (
    <div className="shrink-0 border-t bg-muted/25 px-3 py-1.5 text-xs sm:px-5" data-sheaf-detail>
      {activeTarget?.kind === "client" ? (() => {
        const c = clientById.get(activeTarget.id)
        if (!c) return null
        const pc = placedClients?.find((x) => x.client.id === c.id)
        const latestEv = c.evidence[0]
        const historicalIds = c.historicalThreads ?? []
        const scopeBadge =
          c.kind === "web"
            ? "local web"
            : c.status === "historical"
              ? "historical · no active grant"
              : c.readOnly
                ? "MCP read-only"
                : "MCP read + send"
        return (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{c.label}</span>
              <span
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-[10px] font-medium",
                  c.status === "historical"
                    ? "bg-muted text-muted-foreground"
                    : "bg-sky-500/12 text-sky-700 dark:text-sky-300",
                )}
              >
                {scopeBadge}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {c.threads.length > 0 ? `${c.threads.length} granted` : "0 granted"}
                {historicalIds.length > 0 ? ` · ${historicalIds.length} historical` : ""}
                {c.eventCount > 0 ? ` · ${c.eventCount} ${c.kind === "web" ? "turns" : "MCP msgs"}` : " · no msgs in window"}
                {c.lastAt ? ` · ${fmtRel(c.lastAt, data?.now)}` : ""}
                {pc && pc.hiddenTargets > 0 ? ` · +${pc.hiddenTargets} muted` : ""}
              </span>
              {latestEv?.preview && <span className="max-w-sm truncate text-muted-foreground">{latestEv.preview}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {c.threads.slice(0, 4).map((tid) => {
                const tn = byId.get(tid)
                const canSend = c.kind === "web" || c.send.includes(tid)
                return (
                  <button
                    key={`cur-${tid}`}
                    type="button"
                    onClick={() => openThread(tid)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
                  >
                    <span>{tn?.title ?? `#${tid}`}</span>
                    {c.kind === "mcp" && <span className="font-mono text-[9.5px] text-muted-foreground">{canSend ? "rw" : "r"}</span>}
                    <ArrowUpRight className="size-3" />
                  </button>
                )
              })}
              {historicalIds.slice(0, 3).map((tid) => {
                const tn = byId.get(tid)
                return (
                  <button
                    key={`hist-${tid}`}
                    type="button"
                    onClick={() => openThread(tid)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-dashed bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <span>{tn?.title ?? `#${tid}`}</span>
                    <span className="font-mono text-[9.5px]">past</span>
                    <ArrowUpRight className="size-3" />
                  </button>
                )
              })}
            </div>
          </div>
        )
      })() : activeTarget?.kind === "node" ? (() => {
        const n = byId.get(activeTarget.id)
        if (!n) return null
        const inc = data?.edges.filter((e) => e.from === n.id || e.to === n.id).length ?? 0
        const parent = n.home != null ? byId.get(n.home) : undefined
        return (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{n.title}</span>
              {parent && <span className="text-muted-foreground">in {parent.title}</span>}
              <span className={cn("rounded px-1.5 py-0.5 font-mono text-[10px] font-medium", STATE_META[n.state].badge)}>
                {n.state}
                {n.stateReason ? ` · ${n.stateReason}` : ""}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {n.turnCount} turns · {fmtUsd(n.usd)} · {inc} edges{n.openTodos ? ` · ${n.openTodos} open todos` : ""} · {fmtRel(n.lastAt, data?.now)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => openThread(n.id)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
            >
              Open {n.room ? "room" : "thread"}
              <ArrowUpRight className="size-3" />
            </button>
          </div>
        )
      })() : activeTarget?.kind === "worker" ? (() => {
        const w = activeTarget.worker
        const owner = byId.get(w.thread)
        const dur = fmtDur((w.ended ?? data?.now ?? Date.now()) - w.started)
        return (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{w.name}</span>
              {owner && <span className="text-muted-foreground">from {owner.title}</span>}
              <span className="rounded bg-teal-500/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-teal-700 dark:text-teal-300">
                {w.status}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {dur} · {fmtUsd(w.cost)}
                {w.cel ? ` · cel ${w.cel}` : ""}
              </span>
            </div>
            <button
              type="button"
              onClick={() => openWorker(w)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
            >
              Open worker
              <ArrowUpRight className="size-3" />
            </button>
          </div>
        )
      })() : activeTarget?.kind === "edge" ? (() => {
        const e = activeTarget.edge
        const fromN = byId.get(e.from)
        const toN = byId.get(e.to)
        const meta = TRUTH_META[e.truth]
        return (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button type="button" onClick={() => openThread(e.from)} className="cursor-pointer font-medium text-foreground hover:underline">
                {fromN?.title ?? `#${e.from}`}
              </button>
              <span className="text-muted-foreground">→</span>
              <button type="button" onClick={() => openThread(e.to)} className="cursor-pointer font-medium text-foreground hover:underline">
                {toN?.title ?? `#${e.to}`}
              </button>
              <span className={cn("rounded px-1.5 py-0.5 font-mono text-[10px] font-medium", meta.badge)}>
                Ω {meta.label}
              </span>
              {e.applied && <span className="font-mono text-[11px] text-foreground/80">{e.applied}</span>}
              <span className="font-mono text-[10px] text-muted-foreground">{e.kind} · {fmtClock(e.at)}</span>
              {Boolean(e.refsOk || e.refsBad) && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  {e.refsOk ? `✓${e.refsOk}` : ""}{e.refsBad ? ` ✗${e.refsBad}` : ""}
                </span>
              )}
              {e.preview && <span className="max-w-md truncate text-muted-foreground">{e.preview}</span>}
            </div>
          </div>
        )
      })() : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
          <span>
            <span className="font-medium text-foreground">Sheaf</span> — click any client, room, artifact, or worker to inspect or open it; hover or click a curve for its Ω truth state.
          </span>
          {data && (
            <span className="font-mono text-[11px] tabular-nums">
              {data.clients?.length ? `${data.clients.length} clients · ` : ""}{visibleRows}/{data.nodes.length} nodes · {data.workers.length} workers · {data.edges.length} cross-branch edges
            </span>
          )}
        </div>
      )}
    </div>
  )
}
