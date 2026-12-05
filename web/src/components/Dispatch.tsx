// The ? on every window and on the main chat (briefs/BRIEF-dispatch-2.md; the routing is lib/dispatch.ts): a small
// stock DropdownMenu with "How this works" (when the screen has a lesson) and "Something's wrong…". The latter, and
// ⌘⇧E anywhere, open a one-field form (a Popover from the ? on the laptop, a Drawer on the phone) that sends the user's
// words with where they were to the screen's owner thread.
import { useEffect, useRef, useState, type ReactNode } from "react"
import { CircleHelp } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { Textarea } from "@/components/ui/textarea"
import { dispatch, isShortcut, MAIN, reportOf, type Sent, whereOf } from "@/lib/dispatch"
import { modals, openTeach } from "@/lib/modals"
import { useMobile } from "@/lib/mobile"
import { lesson as lessonOf, type Topic } from "@/lib/teach"
import { cn } from "@/lib/utils"

const SHORTCUT = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘⇧E" : "Ctrl+Shift+E"

function ReportForm({ card }: { card: () => Element | null | undefined }) {
  const mobile = useMobile()
  const [text, setText] = useState("")
  const [state, setState] = useState<{ sending?: boolean; sent?: Sent; error?: string }>({})
  const where = whereOf(modals().at(-1)?.modal)
  const send = async () => {
    const said = text.trim()
    if (!said || state.sending) return
    setState({ sending: true })
    try {
      const sent = await dispatch(reportOf(said, card()))
      setText("")
      setState({ sent })
    } catch (e) {
      setState({ error: (e as Error).message })
    }
  }
  return (
    <form
      data-dispatch-form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <p className="text-xs text-muted-foreground">
        Goes to {where.to === MAIN ? "the main thread" : where.screen === "an artifact" ? "this artifact's thread" : `the ${where.screen} thread`}, with where you are.
      </p>
      <Textarea
        autoFocus
        value={text}
        onChange={(e) => (setText(e.target.value), state.sent && setState({}))}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !mobile) {
            e.preventDefault()
            void send()
          }
        }}
        placeholder="What's wrong here?"
        aria-label="What's wrong"
        className={mobile ? "min-h-24 text-base" : "min-h-20 text-sm"}
      />
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground" data-dispatch-status aria-live="polite">
          {state.sent ? `Sent to ${state.sent.name}${state.sent.copy ? " · copy to Log" : ""}` : state.error ? <span className="text-destructive">Not sent: {state.error}</span> : !mobile && `${SHORTCUT} · Enter sends`}
        </p>
        <Button type="submit" size="sm" disabled={!text.trim() || state.sending} data-dispatch-send>
          Send
        </Button>
      </div>
    </form>
  )
}

// The form around an anchor: a Popover from it on the laptop, a Drawer from the bottom on the phone.
function Shell({ open, setOpen, anchor, card }: { open: boolean; setOpen: (o: boolean) => void; anchor: ReactNode; card: () => Element | null | undefined }) {
  const mobile = useMobile()
  if (mobile)
    return (
      <>
        {anchor}
        <Drawer open={open} onOpenChange={setOpen} repositionInputs={false}>
          <DrawerContent data-dispatch className="bg-background px-4 pb-[max(1rem,env(safe-area-inset-bottom))] dark:bg-card data-[vaul-drawer-direction=bottom]:bottom-(--app-bottom,0px)">
            <DrawerTitle className="pt-2 pb-1 text-sm font-semibold">Something's wrong</DrawerTitle>
            <DrawerDescription className="sr-only">Tell the thread that owns this screen</DrawerDescription>
            <ReportForm card={card} />
          </DrawerContent>
        </Drawer>
      </>
    )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>{anchor}</PopoverAnchor>
      <PopoverContent data-dispatch align="end" sideOffset={6} collisionPadding={8} className="w-80 max-w-[calc(100vw-1.5rem)] rounded-xl p-3">
        <h3 className="pb-1 text-sm font-semibold">Something's wrong</h3>
        <ReportForm card={card} />
      </PopoverContent>
    </Popover>
  )
}

// ⌘⇧E: the top window's form, or the main chat's when none is open.
function useShortcut(mine: () => boolean, open: () => void) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (!isShortcut(e) || !mine()) return
      e.preventDefault()
      open()
    }
    addEventListener("keydown", on)
    return () => removeEventListener("keydown", on)
  }, [mine, open])
}
const topHeader = () => [...document.querySelectorAll("[data-modal-header]")].at(-1)

// The ? and its menu: the help item when there is one, then Something's wrong…, whose form hangs from the ?.
function Help({ help, mine, card, className, label = "Help" }: { help?: { label: string; open: () => void; teach?: Topic }; mine: (b: HTMLElement) => boolean; card: (b: HTMLElement | null) => Element | null | undefined; className: string; label?: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const isMine = useRef(() => !!ref.current && mine(ref.current)).current
  const show = useRef(() => setOpen(true)).current
  useShortcut(isMine, show)
  return (
    <Shell
      open={open}
      setOpen={setOpen}
      card={() => card(ref.current)}
      anchor={
        <span className="inline-flex shrink-0">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button ref={ref} variant="ghost" size="icon" title={label} aria-label={label} data-help className={className}>
                <CircleHelp />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" collisionPadding={8} data-help-menu className="w-max min-w-44 [&_[role=menuitem]]:whitespace-nowrap">
              {help && (
                <DropdownMenuItem onSelect={help.open} data-teach={help.teach}>
                  {help.label}
                </DropdownMenuItem>
              )}
              {/* After the menu has closed and given focus back, so the form's field keeps it. */}
              <DropdownMenuItem onSelect={() => setTimeout(show)} data-dispatch-open>
                Something's wrong…
                <span className="ml-auto pl-4 text-xs text-muted-foreground max-sm:hidden">{SHORTCUT}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      }
    />
  )
}

// In a window's header (Modal.tsx), between its actions and close. A window with no lesson gets the ? too, with only
// Something's wrong….
export function DispatchHeader({ lesson, className }: { lesson?: Topic; className: string }) {
  return (
    <Help
      help={lesson && { label: "How this works", open: () => openTeach(lesson), teach: lesson }}
      label={lesson ? `Help: ${lessonOf(lesson).title}` : "Help"}
      mine={(b) => !!topHeader()?.contains(b)}
      card={(b) => b?.closest("[data-card]")}
      className={className}
    />
  )
}

// On the main chat's top bar (App.tsx), beside the systems' icons and looking like them: How log works opens the Log
// tab (what the contact card's About item opened), and Something's wrong… goes to main (id 1). ⌘⇧E with no window open.
export function MainHelp({ onAbout, className }: { onAbout: () => void; className?: string }) {
  return (
    <Help
      help={{ label: "How log works", open: onAbout, teach: "log" }}
      label="Help"
      mine={() => !topHeader()}
      card={() => null}
      className={cn("relative shrink-0 rounded-full text-muted-foreground", className)}
    />
  )
}
