import { useRef, type ReactNode } from "react"
import { useWear } from "@/components/Clothes"
import { useView } from "@/lib/view"
import { cn } from "@/lib/utils"

// Desktop: the thread and its artifact share the window as the thread's outfit says (layout: split, side, stack), and
// The user can drag the divider anywhere (kept per thread; a double-click hands it back to the thread).
export function Liquid({ id, thread, panel }: { id: number; thread: ReactNode; panel: ReactNode }) {
  const wear = useWear(id)
  const l = wear.plain ? undefined : wear.outfit?.layout
  const [mine, setMine] = useView<number | null>(`artifact.${id}.split`, null)
  const box = useRef<HTMLDivElement>(null)
  const stack = !!l?.stack
  const right = l?.side === "right"
  const share = Math.min(0.85, Math.max(0.15, mine ?? l?.split ?? 0.38))
  const drag = (e: React.PointerEvent) => {
    const el = box.current
    if (!el) return
    e.preventDefault()
    const r = el.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      const f = stack ? (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width
      setMine(Math.round(Math.min(0.85, Math.max(0.15, right && !stack ? 1 - f : f)) * 1000) / 1000)
    }
    const up = () => (window.removeEventListener("pointermove", move), window.removeEventListener("pointerup", up))
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }
  return (
    <div ref={box} className={cn("flex min-h-0 flex-1", stack ? "flex-col" : right ? "flex-row-reverse" : "flex-row")} data-liquid>
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: `0 0 ${share * 100}%` }}>{thread}</div>
      <div
        role="separator"
        aria-orientation={stack ? "horizontal" : "vertical"}
        title="Drag to resize; double-click to hand it back to the thread"
        onPointerDown={drag}
        onDoubleClick={() => setMine(null)}
        className={cn("group relative shrink-0 bg-border", stack ? "h-px cursor-row-resize" : "w-px cursor-col-resize")}
      >
        <div className={cn("absolute z-10 transition-colors group-hover:bg-ring/40", stack ? "inset-x-0 -inset-y-1.5" : "inset-y-0 -inset-x-1.5")} />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{panel}</div>
    </div>
  )
}
