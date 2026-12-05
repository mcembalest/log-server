// One small pill per costed thing (a job, a todo, an artifact and its thread, a room), from costMark in lib/cost.
// Stock Badge; exact dollars on hover (laptop) and in the item's own window. "!" ($100+) is the alert tone:
// red-700 text on its light tint (the theme red is only 3.97:1 there; red-700 is 5.35), the theme red on dark (4.64+).
import { Badge } from "@/components/ui/badge"
import { costMark, usd } from "@/lib/cost"
import { cn } from "@/lib/utils"

export function CostPill({ cost, className }: { cost?: number; className?: string }) {
  const mark = costMark(cost)
  if (!mark) return null
  const alert = mark === "!"
  return (
    <Badge
      variant={alert ? "destructive" : "outline"}
      title={usd(cost)}
      aria-label={`cost ${usd(cost)}`}
      className={cn("h-4 px-1.5 font-mono text-meta tabular-nums", !alert && "text-muted-foreground", alert && "text-red-700 dark:text-destructive", mark.startsWith("$") && "text-foreground", className)}
    >
      {mark}
    </Badge>
  )
}
