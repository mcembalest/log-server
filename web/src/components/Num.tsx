// A number that opens its records (standing 159945): wrap any figure Log shows in <Num q="name" day=…> and a tap opens
// #q/<name>/<day>, the query's rows and SQL (components/Records). One mechanism for every surface; none rolls its own.
import { openModal } from "@/lib/modals"
import { cn } from "@/lib/utils"

// args: the view's parameters (thread, todo, from, to), passed through to /api/q.
export function Num({ q, day, args, className, children }: { q: string; day?: string; args?: Record<string, string | number>; className?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      data-q={q}
      title="See the records behind this number"
      onClick={() => openModal({ kind: "q", name: q, day, args: args && new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)])).toString() })}
      className={cn("cursor-pointer rounded-sm text-left underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:decoration-foreground", className)}
    >
      {children}
    </button>
  )
}
