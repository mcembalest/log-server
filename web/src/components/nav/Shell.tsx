// One shell for Artifacts, Memory and Ref (BRIEF-nav.md, behind the nav flag). The same frame: the organ's title
// and icon, a small Artifacts · Memory · Ref toggle (switches organ in place, so Back still returns to the chat),
// one search box over that organ whose hits show their path, and the organ's own groups as Collapsible headers of
// the same rows. Each organ keeps its own pieces inside (rooms and tiles, In mind and Pin, the Annotated tab).
import { type ReactNode } from "react"
import { ArrowUpDown, Brain, ChevronRight, Search } from "lucide-react"
import { Modal } from "@/components/Modal"
import { SystemIcon } from "@/components/systems"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Item } from "@/components/ui/item"
import { adopt, useView } from "@/lib/view"
import { useFold } from "@/lib/fold"
import { LIBRARY, replaceTop, type Modal as ModalKind } from "@/lib/modals"
import type { Topic } from "@/lib/teach"
import { cn } from "@/lib/utils"
import { Split } from "@/components/nav/Thread"

export type Organ = "artifacts" | "memory" | "library"
const ORGANS: { organ: Organ; title: string; icon: ReactNode; modal: ModalKind }[] = [
  { organ: "artifacts", title: "Artifacts", icon: <SystemIcon name="Artifacts" />, modal: { kind: "artifacts" } },
  // Memory has no top-bar icon (the contact card opens it); Brain stands for it here.
  { organ: "memory", title: "Memory", icon: <Brain className="size-4" />, modal: { kind: "memory" } },
  { organ: "library", title: "Ref", icon: <SystemIcon name="Ref" />, modal: { kind: "file", path: LIBRARY } },
]

export function NavShell({
  organ,
  sub,
  lesson,
  q,
  setQ,
  placeholder,
  back,
  title,
  sorts,
  sort,
  setSort,
  beside,
  tools,
  chips,
  children,
  onClose,
}: {
  organ: Organ
  sub?: ReactNode
  lesson?: Topic
  q: string
  setQ: (q: string) => void
  placeholder: string
  back?: () => void
  title?: string // a view inside the organ (Memory's summary), with back
  sorts?: Record<string, string> // the Sort menu beside the search: value → label (useSort)
  sort?: string
  setSort?: (s: string) => void
  beside?: ReactNode // a thread left of the list (the Library's shelf), as an artifact's view
  tools?: ReactNode // the organ's own controls beside Sort (the Library's Filter)
  chips?: ReactNode // a row under the search (the Library's chosen filters)
  children: ReactNode
  onClose: () => void
}) {
  const me = ORGANS.find((o) => o.organ === organ)!
  const under = !back && (
    <div className="flex flex-col gap-1.5 px-1 pb-1">
      <ToggleGroup
        type="single"
        size="sm"
        value={organ}
        onValueChange={(v) => v && v !== organ && replaceTop(ORGANS.find((o) => o.organ === v)!.modal)}
        aria-label="Organ"
        data-nav-toggle
        className="w-fit"
      >
        {ORGANS.map((o) => (
          <ToggleGroupItem key={o.organ} value={o.organ} aria-label={o.title} data-nav-organ={o.organ} className="gap-1.5 px-2.5 text-xs">
            {o.icon}
            {o.title}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div className="flex items-center gap-1">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} className="pl-8 text-base md:text-sm" data-nav-search />
        </div>
        {sorts && sort && setSort && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="h-9 shrink-0 gap-1 px-2 text-xs font-normal text-muted-foreground" data-nav-sort>
                <ArrowUpDown className="size-3.5" />
                {sorts[sort]}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
                {Object.entries(sorts).map(([v, label]) => (
                  <DropdownMenuRadioItem key={v} value={v} data-nav-sort-item={v}>
                    {label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {tools}
      </div>
      {chips && <div className="-mx-1 flex flex-wrap items-center gap-1">{chips}</div>}
    </div>
  )
  return (
    <Modal wide={!!beside} title={title ?? me.title} icon={back ? undefined : me.icon} sub={sub} lesson={lesson} back={back} under={under} onClose={onClose} data-modal={organ} data-nav={organ}>
      {beside ? (
        <Split thread={beside} label={me.title}>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
        </Split>
      ) : (
        children
      )}
    </Modal>
  )
}

// A group: › its title, its count (and anything the organ puts at the right), its rows. Folded or open is kept per id
// (lib/fold), as the Artifacts list's rooms are.
export function NavGroup({ id, title, count, right, open: byDefault = true, children }: { id: string; title: ReactNode; count?: number; right?: ReactNode; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useFold(`nav:${id}`, byDefault)
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <section className="flex flex-col" data-nav-group={id} data-open={open || undefined}>
        <div className="flex min-w-0 items-center gap-0.5">
          <Item asChild className="w-auto min-w-0 flex-1 flex-nowrap gap-1 rounded-lg border-0 px-0 py-1 pr-1.5 transition-none hover:bg-muted">
          <CollapsibleTrigger
            aria-label={open ? `Fold ${typeof title === "string" ? title : id}` : `Unfold ${typeof title === "string" ? title : id}`}
            data-use="Fold group"
            className="text-left"
          >
            <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
              <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
            </span>
            <span className="truncate text-sm font-medium">{title}</span>
            {count !== undefined && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{count}</span>}
          </CollapsibleTrigger>
          </Item>
          {right && <span className="shrink-0 pr-2 text-xs text-muted-foreground tabular-nums">{right}</span>}
        </div>
        <CollapsibleContent className="flex flex-col pb-2 pl-1">{children}</CollapsibleContent>
      </section>
    </Collapsible>
  )
}

// A row, the same in every organ: icon, title, one quiet meta line. `alert` is the only thing beside the text (the !
// pill, UI.md §Rules 7); `action` sits outside the row (Memory's Pin). The row itself is the button, so the preview
// wraps it.
export function NavRow({
  icon,
  title,
  meta,
  alert,
  faint,
  serif,
  onOpen,
  wrap,
  action,
  live,
  ...data
}: {
  icon: ReactNode
  title: ReactNode
  meta?: ReactNode
  alert?: ReactNode
  faint?: boolean
  serif?: boolean
  onOpen: () => void
  wrap?: (row: React.ReactElement) => React.ReactElement
  action?: ReactNode
  live?: boolean
} & Record<`data-${string}`, unknown>) {
  // live: the meta holds its own buttons (the Library's byline), so the row is a div with the title's button stretched over
  // it (a button can't hold buttons), as the old Library row did; the meta's buttons sit on top.
  const row = live ? (
    <Item asChild className={cn("relative w-auto min-w-0 flex-1 flex-nowrap gap-3 rounded-lg border-0 px-1.5 py-1.5 hover:bg-muted", faint && "opacity-60")}>
    <div {...data}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4.5">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <button onClick={onOpen} className={cn("truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring/50", serif && "font-serif")}>
            {title}
          </button>
          {alert}
        </span>
        {meta && <span className="block truncate text-xs text-muted-foreground">{meta}</span>}
      </span>
    </div>
    </Item>
  ) : (
    <Item asChild className={cn("w-auto min-w-0 flex-1 flex-nowrap gap-3 rounded-lg border-0 px-1.5 py-1.5 hover:bg-muted active:bg-muted", faint && "opacity-60")}>
    <button onClick={onOpen} className="text-left" {...data}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4.5">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className={cn("truncate text-sm font-medium", serif && "font-serif")}>{title}</span>
          {alert}
        </span>
        {meta && <span className="block truncate text-xs text-muted-foreground">{meta}</span>}
      </span>
    </button>
    </Item>
  )
  return (
    <div className="flex min-w-0 items-center gap-1" data-nav-row>
      {wrap ? wrap(row) : row}
      {action}
    </div>
  )
}

// Search: every word somewhere in the haystack.
export const matches = (q: string, hay: string) => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const h = hay.toLowerCase()
  return words.every((w) => h.includes(w))
}

export const NoHits = ({ q }: { q: string }) => <div className="px-2 py-8 text-center text-note text-muted-foreground">Nothing matches “{q}”.</div>

// One sort per organ, remembered as view state (lib/view.ts, key nav.sort.<organ>); Recent is the default.
for (const organ of ["artifacts", "memory", "library"] satisfies Organ[]) adopt(`nav.sort.${organ}`, `nav.sort.${organ}`, (s) => s)
export function useSort<S extends string>(organ: Organ, sorts: Record<S, string>, byDefault: S) {
  const [v, set] = useView<string>(`nav.sort.${organ}`, byDefault)
  const sort = v in sorts ? (v as S) : byDefault
  return [sort, set as (s: string) => void] as const
}
