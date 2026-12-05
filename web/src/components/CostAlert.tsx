// A row's ! ($100+, UI.md §Rules 7) as a situated notification (briefs/BRIEF-cost-ack.md): CostPill's destructive Badge,
// and a tap or click opens a stock Popover with the exact dollars and its window, and Got it. Got it acknowledges the
// item on the server (lib/cost's ackCost), so its ! leaves every row in every client until the next $100 step.
// Rows are buttons, so the trigger is a span with role="button" (a button can't hold a button), and every event the
// trigger or the popover sees stops there: React bubbles portal events up the component tree, into the row's onClick.
// The pill in an item's own window is a plain CostPill, never this.
import { useState, type SyntheticEvent } from "react"
import { toast } from "sonner"
import { CostPill } from "@/components/CostPill"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ackCost, alertShown, costKey, costWindow, useCostAcks, usd, type CostKind } from "@/lib/cost"
import { useMobile } from "@/lib/mobile"
import { cn } from "@/lib/utils"

const stop = (e: SyntheticEvent) => e.stopPropagation()

export function CostAlert({ cost, item, className }: { cost?: number; item: { kind: CostKind; id: string | number }; className?: string }) {
  const acks = useCostAcks()
  const mobile = useMobile()
  const [open, setOpen] = useState(false)
  const key = costKey(item.kind, item.id)
  if (!alertShown(cost, acks[key])) return null
  const got = async () => {
    setOpen(false)
    if (!(await ackCost(key, cost ?? 0))) toast.error("Not saved")
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <span
          role="button"
          tabIndex={0}
          aria-label={`${usd(cost)} ${costWindow(item.kind)}: acknowledge`}
          data-cost-alert={key}
          onClick={stop}
          onPointerDown={stop}
          onTouchStart={stop}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault()
              setOpen((o) => !o)
            }
          }}
          className={cn("inline-flex cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring", mobile && "min-h-6 min-w-6", className)}
        >
          <CostPill cost={cost} />
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={16}
        className="w-auto max-w-[calc(100vw-2rem)] flex-row items-center gap-3"
        onClick={stop}
        onPointerDown={stop}
        onTouchStart={stop}
        onKeyDown={stop}
        data-cost-alert-popover={key}
      >
        <span className="font-mono text-sm whitespace-nowrap tabular-nums">
          {usd(cost)} <span className="font-sans text-muted-foreground">{costWindow(item.kind)}</span>
        </span>
        <Button size="sm" onClick={got} className={cn(mobile && "h-9")}>
          Got it
        </Button>
      </PopoverContent>
    </Popover>
  )
}
