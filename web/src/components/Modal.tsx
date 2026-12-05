// The one modal: a stock Dialog on a desktop, a stock Drawer from the bottom on a phone, with the same header in
// both: ‹ (when there is somewhere inside to go back to), the title, the modal's own actions, the ? (a menu: the
// lesson, Something's wrong…) and close at the right. Two sizes: wide (a system: the Sheet, the reader, an artifact, a
// lesson, the cost) nearly fills the screen; narrow (a list, a todo, Info) fits its content on a desktop. On a phone every
// window is the same height drawer, except compact ones (Info, Share, Secrets), which fit their content up to it.
//
// Esc closes the top modal only (Radix layers them), unless something inside wants it: a text field (Esc leaves the
// field; the next Esc closes), a cel's terminal under control, an expanded live block or anything marked data-esc
// (an artifact's full-screen preview). Close, a click outside and a swipe down close it too.
import type { ComponentProps, ReactNode } from "react"
import { ChevronLeft, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer"
import { DispatchHeader } from "@/components/Dispatch"
import { useMobile } from "@/lib/mobile"
import type { Topic } from "@/lib/teach"
import { cn } from "@/lib/utils"

export type ModalProps = {
  title: ReactNode
  sub?: ReactNode // under the title; also its description
  icon?: ReactNode
  back?: () => void
  actions?: ReactNode
  lesson?: Topic
  under?: ReactNode // rows under the header's (tabs, a path)
  wide?: boolean
  compact?: boolean // a small dialog (Info, Share, Secrets): on a phone it fits its content, up to the windows' height
  onClose: () => void
  children: ReactNode
} & Omit<ComponentProps<"div">, "title" | "children">

function onEscape(e: KeyboardEvent) {
  const t = document.activeElement as HTMLElement | null
  if (document.querySelector("[data-esc], .live:popover-open") || t?.closest("[data-control]")) return e.preventDefault()
  if (t?.matches("input, textarea, select, [contenteditable=true], [contenteditable='']")) {
    e.preventDefault()
    t.blur()
  }
}

export function Modal({ title, sub, icon, back, actions, lesson, under, wide, compact, onClose, children, className, ...rest }: ModalProps) {
  const mobile = useMobile()
  const Title = mobile ? DrawerTitle : DialogTitle
  const Description = mobile ? DrawerDescription : DialogDescription
  const btn = cn("shrink-0 rounded-full text-muted-foreground", mobile && "size-10")
  const header = (
    <header className="flex shrink-0 flex-col gap-1 border-b px-2 py-1.5" data-modal-header>
      <div className={cn("flex min-h-9 items-center gap-1", !back && "pl-2")}>
        {back && (
          <Button variant="ghost" size="icon" onClick={back} title="Back" aria-label="Back" data-modal-back className={btn}>
            <ChevronLeft className="size-5" />
          </Button>
        )}
        {icon && <span className="flex shrink-0 items-center pr-1 text-muted-foreground">{icon}</span>}
        <div className="min-w-0 flex-1">
          <Title className="truncate text-chat leading-snug font-semibold">{title}</Title>
          <Description className={sub ? "text-xs text-pretty break-words text-muted-foreground" : "sr-only"}>{sub || title}</Description>
        </div>
        {actions}
        <DispatchHeader lesson={lesson} className={btn} />
        <Button variant="ghost" size="icon" onClick={onClose} title="Close (Esc)" aria-label="Close" data-modal-close className={btn}>
          <X className={mobile ? "size-5" : undefined} />
        </Button>
      </div>
      {under}
    </header>
  )
  const body = (
    <div data-modal-body className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain", mobile && "pb-[env(safe-area-inset-bottom)]")}>
      {children}
    </div>
  )
  const onOpenChange = (open: boolean) => !open && onClose()
  const focusSelf = (e: Event) => {
    e.preventDefault()
    ;(e.currentTarget as HTMLElement).focus({ preventScroll: true })
  }
  if (mobile)
    return (
      // The keyboard: vaul's own repositionInputs moved the drawer up by the keyboard's height while iOS also scrolled
      // the page, so the composer went off the top. Instead the drawer sits on the part the keyboard leaves
      // (App.tsx useKeyboard: --app-bottom, --app-height), like the chat does.
      <Drawer open onOpenChange={onOpenChange} handleOnly={wide} repositionInputs={false}>
        <DrawerContent
          data-card
          data-modal
          onOpenAutoFocus={focusSelf}
          onEscapeKeyDown={onEscape}
          className={cn(
            "bg-background outline-none dark:bg-card data-[vaul-drawer-direction=bottom]:bottom-(--app-bottom,0px)",
            // One phone height for every window; a compact dialog fits its content up to that same height.
            compact
              ? "data-[vaul-drawer-direction=bottom]:max-h-[calc(var(--app-height,100dvh)-env(safe-area-inset-top)-0.5rem)] data-[vaul-drawer-direction=bottom]:rounded-t-2xl"
              : "h-[calc(var(--app-height,100dvh)-env(safe-area-inset-top)-0.5rem)] data-[vaul-drawer-direction=bottom]:mt-0 data-[vaul-drawer-direction=bottom]:max-h-none data-[vaul-drawer-direction=bottom]:rounded-t-2xl",
            "pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]",
            className,
          )}
          {...rest}
        >
          {header}
          {body}
        </DrawerContent>
      </Drawer>
    )
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        data-card
        data-modal
        showCloseButton={false}
        onOpenAutoFocus={focusSelf}
        onEscapeKeyDown={onEscape}
        className={cn(
          "flex max-w-none flex-col gap-0 overflow-hidden rounded-2xl bg-background p-0 outline-none sm:max-w-none",
          wide ? "h-[min(1100px,92dvh)] w-[min(1680px,96vw)]" : "max-h-[min(860px,90dvh)] w-[min(720px,94vw)]",
          className,
        )}
        {...rest}
      >
        {header}
        {body}
      </DialogContent>
    </Dialog>
  )
}
