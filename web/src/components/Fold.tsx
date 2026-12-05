// A folded section: "› label", tap to open; open or folded is kept by id (lib/fold), so it holds through data
// refreshes, the modal closing and reloads. Stock Collapsible underneath. Folded unless byDefault says otherwise.
import type { ReactNode } from "react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useFold } from "@/lib/fold"
import { cn } from "@/lib/utils"

export function Fold({ id, label, byDefault = false, className, trigger, children }: { id: string; label: ReactNode; byDefault?: boolean; className?: string; trigger?: string; children: ReactNode }) {
  const [open, setOpen] = useFold(id, byDefault)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <CollapsibleTrigger data-fold={id} data-use="Fold" className={cn("group cursor-pointer text-left text-muted-foreground hover:text-foreground", trigger)}>
        <span className="inline-block transition-transform group-data-[state=open]:rotate-90">›</span> {label}
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}
