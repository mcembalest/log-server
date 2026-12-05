// A message in the transcript: its bubble (width, tone, reply quote), the gestures and menu on it (swipe to reply,
// long-press / right-click), sent files and pictures, and the queued bubble. Moved out of App.tsx.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { Copy, FileText, Info, Reply, TextSelect } from "lucide-react"
import { CostPill } from "@/components/CostPill"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { costMark, usd } from "@/lib/cost"
import { cn } from "@/lib/utils"
import { openFile } from "@/lib/files"
import { displayName, formatSize, isImageUrl } from "@/lib/images"
import { Progress } from "@/components/ui/progress"
import { useMobile } from "@/lib/mobile"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { ReplyTo, Queued, Message } from "@/App"
import { hasLive, hasWide, Prose } from "@/components/Prose"

// How wide a bubble may grow. Plain text keeps a readable measure: 78% of the column, and never past about 90
// characters on a wide window. "roomy" (a table, code or an image in it, on a desktop) may grow to the whole column to
// fit them, while its prose keeps the measure (see typeset-chat in index.css); "full" (a live block, or wide content on a phone) fills it.
type Width = "full" | "roomy" | undefined
export const widthOf = (text: string, mobile: boolean): Width =>
  hasLive(text) || (mobile && hasWide(text)) ? "full" : hasWide(text) ? "roomy" : undefined
export const measure = "max-w-[min(78%,44rem)]"

const bubble = (role: Message["role"], wide?: Width) =>
  cn(
    "rounded-bubble px-3.5 py-2 text-chat leading-snug break-words",
    wide === "full" ? "w-full min-w-0" : wide === "roomy" ? "max-w-full min-w-0" : measure,
    role === "user" ? "rounded-br-md bg-brand text-white" : "rounded-bl-md bg-muted text-foreground",
  )

export function Bubble({ role, wide, children }: { role: Message["role"]; wide?: Width; children: React.ReactNode }) {
  return (
    <div className={cn("flex", role === "user" ? "justify-end" : "justify-start")}>
      <div className={bubble(role, wide)}>{children}</div>
    </div>
  )
}

// ---- Replies ----
// Like iMessage: hover a message for a reply arrow, or right-click it; on a phone swipe it right, or long-press it. The
// composer quotes the message until it is sent or cancelled, and the sent message carries a small quote of it that
// jumps back to the original.

// info opens a message's Info (steps: scrolled to its turn's steps); jump shows a message of the same transcript (a
// quote's original). Each transcript (the main chat, an artifact's thread) provides its own (useTranscript's jump).
export const Replies = createContext<{ reply: (m: Message) => void; info: (id: number, steps?: boolean) => void; jump: (id: number) => void }>({
  reply: () => {},
  info: () => {},
  jump: () => {},
})

// The small quote above a reply, joined to its bubble by a thin line, iMessage style: on the right for the user's
// messages, on the left for log's. Tapping it shows the original.
function Quote({ reply, mine = true }: { reply: ReplyTo; mine?: boolean }) {
  const mobile = useMobile()
  const { jump } = useContext(Replies)
  return (
    <button
      onClick={(e) => {
        e.stopPropagation()
        jump(reply.id)
      }}
      title="Show the original"
      className={cn(
        "relative max-w-[min(70%,36rem)] rounded-2xl",
        mine ? "mr-7" : "ml-7",
        " bg-muted/70 px-3 py-1.5 text-left text-note leading-snug text-muted-foreground transition-colors hover:bg-muted",
        mobile && "min-h-11 text-sm",
      )}
    >
      <span className="line-clamp-2 break-words">
        <span className="font-medium text-foreground/70">{reply.author === "log" ? "log" : reply.author === "event" ? "Event" : "You"}</span> {reply.excerpt}
      </span>
      <span
        aria-hidden
        className={cn(
          "absolute top-1/2 h-[calc(50%+0.25rem)] w-4 border-t-[1.5px] border-muted-foreground/30",
          mine ? "-right-4 rounded-tr-xl border-r-[1.5px]" : "-left-4 rounded-tl-xl border-l-[1.5px]",
        )}
      />
    </button>
  )
}

// How far a swipe must go before letting go replies, in px; past it the bubble follows the finger more stiffly.
const SWIPE = 56

// On a phone: a horizontal swipe to the right replies, a long press opens the message's menu. Vertical drags scroll.
function useGestures(onReply: () => void, onMenu: (x: number, y: number) => void) {
  const [dx, setDx] = useState(0)
  const touch = useRef<{ x: number; y: number; id: number; axis?: "x" | "y"; timer?: number; swallow?: boolean }>(undefined)
  const end = (reply: boolean) => {
    const t = touch.current
    if (!t) return
    clearTimeout(t.timer)
    if (reply && t.axis === "x" && dx >= SWIPE) onReply()
    touch.current = t.swallow || t.axis === "x" ? { ...t, timer: undefined, id: -1 } : undefined
    setDx(0)
  }
  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType !== "touch") return
      const { clientX: x, clientY: y } = e
      touch.current = {
        x, y, id: e.pointerId,
        timer: window.setTimeout(() => {
          if (touch.current) touch.current.swallow = true
          onMenu(x, y)
        }, 450),
      }
    },
    onPointerMove: (e: React.PointerEvent) => {
      const t = touch.current
      if (!t || t.id !== e.pointerId) return
      const mx = e.clientX - t.x
      const my = e.clientY - t.y
      if (!t.axis && Math.hypot(mx, my) > 8) {
        clearTimeout(t.timer)
        t.axis = mx > 0 && Math.abs(mx) > Math.abs(my) ? "x" : "y"
        if (t.axis === "x") e.currentTarget.setPointerCapture(e.pointerId)
      }
      if (t.axis === "x") setDx(mx < SWIPE + 14 ? Math.max(0, mx) : SWIPE + 14 + (mx - SWIPE - 14) * 0.2)
    },
    onPointerUp: () => end(true),
    onPointerCancel: () => end(false),
    // A long press or a swipe ends in a click; it shouldn't also act on what it ends over.
    onClickCapture: (e: React.MouseEvent) => {
      if (touch.current?.id !== -1) return
      touch.current = undefined
      e.stopPropagation()
      e.preventDefault()
    },
  }
  return { dx, handlers }
}

// Reply, Copy and Info, at the pointer: from a right-click, or a long press on a phone, where Select Text also lets the
// message be selected like ordinary text, to copy part of it. A stock DropdownMenu, anchored to an invisible point
// where the pointer was; non-modal, so the page doesn't lock, and like a native menu it closes on a scroll.
// The cost of log's turn a bubble belongs to, for its menu; undefined outside a finished assistant turn.
export const TurnCost = createContext<number | undefined>(undefined)

function MessageMenu({ x, y, message, onClose, onSelectText }: { x: number; y: number; message: Message; onClose: () => void; onSelectText?: () => void }) {
  const { reply, info } = useContext(Replies)
  const cost = useContext(TurnCost)
  const mobile = useMobile()
  // The selection, if it lies in this message, is what Copy copies.
  const selected = useMemo(() => window.getSelection()?.toString() ?? "", [])
  useEffect(() => {
    window.addEventListener("scroll", onClose, true)
    window.addEventListener("blur", onClose)
    return () => {
      window.removeEventListener("scroll", onClose, true)
      window.removeEventListener("blur", onClose)
    }
  }, [onClose])
  const item = cn("gap-2.5", mobile && "gap-3 rounded-lg px-3 py-2.5 text-base")
  // The menu opens under the finger (or the right button) still pressed; letting go there mustn't choose an item, as
  // Radix would for a press-drag-release. Items answer only to a press that starts in the menu.
  const armed = useRef(false)
  const unlessArmed = (e: React.PointerEvent) => !armed.current && e.preventDefault()
  return (
    <DropdownMenu open modal={false} onOpenChange={(open) => !open && onClose()}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: x, top: y }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-card
        align="start"
        sideOffset={0}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDown={() => (armed.current = true)}
        // A portal still bubbles through React to the message; keep its clicks there.
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.stopPropagation()
          e.preventDefault()
        }}
        className={cn("w-auto min-w-36", mobile && "min-w-48 rounded-2xl")}
      >
        <DropdownMenuItem className={item} onPointerUp={unlessArmed} onSelect={() => reply(message)}>
          <Reply /> Reply
        </DropdownMenuItem>
        <DropdownMenuItem className={item} onPointerUp={unlessArmed} onSelect={() => navigator.clipboard.writeText(selected || message.text)}>
          <Copy /> Copy
        </DropdownMenuItem>
        <DropdownMenuItem className={item} onPointerUp={unlessArmed} onSelect={() => info(message.id)}>
          <Info /> Info
        </DropdownMenuItem>
        {onSelectText && (
          <DropdownMenuItem className={item} onPointerUp={unlessArmed} onSelect={onSelectText}>
            <TextSelect /> Select Text
          </DropdownMenuItem>
        )}
        {costMark(cost) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className={cn("flex items-center gap-2 font-normal text-muted-foreground", mobile && "px-3")} data-turn-cost>
              <CostPill cost={cost} /> {usd(cost)} this turn
            </DropdownMenuLabel>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// A message in the transcript, with its reply affordances and, for a reply, the quote it answers.
export function MessageBubble({ message, wide, title, children }: { message: Message; wide?: Width; title?: string; children?: React.ReactNode }) {
  const mine = message.role === "user"
  const { reply, info } = useContext(Replies)
  const mobile = useMobile()
  const [menu, setMenu] = useState<{ x: number; y: number }>()
  const closeMenu = useCallback(() => setMenu(undefined), [])
  const { dx, handlers } = useGestures(() => reply(message), (x, y) => setMenu({ x, y }))
  // Select Text, on a phone: the message becomes selectable, starting with all of it selected so the system's handles
  // and Copy can narrow it, until the selection goes away.
  const [selecting, setSelecting] = useState(false)
  const bubbleEl = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = bubbleEl.current
    const selection = window.getSelection()
    if (!selecting || !el || !selection) return
    const range = document.createRange()
    range.selectNodeContents(el)
    selection.removeAllRanges()
    selection.addRange(range)
    const onChange = () => {
      if (selection.isCollapsed || !el.contains(selection.anchorNode)) setSelecting(false)
    }
    document.addEventListener("selectionchange", onChange)
    return () => document.removeEventListener("selectionchange", onChange)
  }, [selecting])
  const touch = mobile && !selecting
  // On a desktop, faint Reply and Info buttons beside the bubble, shown on hover or focus.
  const hover = "rounded-full text-muted-foreground/60 opacity-0 focus-visible:opacity-100 group-hover/msg:opacity-100"
  const replyButton = (
    <Tooltip key="reply">
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" onClick={() => reply(message)} aria-label="Reply" className={hover}>
          <Reply className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Reply</TooltipContent>
    </Tooltip>
  )
  const infoButton = (
    <Tooltip key="info">
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" onClick={() => info(message.id)} aria-label="Info" className={hover}>
          <Info className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Info</TooltipContent>
    </Tooltip>
  )
  const arrow = !mobile && (
    <div className={cn("flex shrink-0 items-center self-center", mine && "flex-row-reverse")}>
      {replyButton}
      {infoButton}
    </div>
  )
  return (
    <div
      data-msg={message.id}
      className={cn("group/msg relative", touch && "touch-pan-y select-none [-webkit-touch-callout:none]", dx > 0 && "overflow-x-clip")}
      onContextMenu={(e) => {
        if (selecting) return
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY })
      }}
      {...(touch ? handlers : {})}
    >
      {dx > 0 && (
        <span
          aria-hidden
          className={cn(
            "absolute top-1/2 left-0 grid size-8 place-items-center rounded-full transition-[background-color,color,scale] duration-150",
            dx >= SWIPE ? "scale-100 bg-brand text-white" : "scale-75 bg-muted text-muted-foreground",
          )}
          style={{ opacity: Math.min(1, dx / SWIPE), translate: `${Math.min(dx, SWIPE) / 4 - 8}px -50%` }}
        >
          <Reply className="size-4" />
        </span>
      )}
      <div
        className={cn("flex flex-col gap-1", mine ? "items-end" : "items-start", !dx && "transition-transform duration-200")}
        style={dx ? { transform: `translateX(${dx}px)` } : undefined}
      >
        {message.replyTo && <Quote reply={message.replyTo} mine={mine} />}
        {!!message.images?.length && <Pictures srcs={message.images} mine={mine} />}
        {children && (
          <div className={cn("flex w-full items-end gap-1", mine ? "justify-end" : "justify-start")}>
            {mine && arrow}
            <div ref={bubbleEl} data-bubble title={title} className={bubble(message.role, wide)}>
              {children}
            </div>
            {!mine && arrow}
          </div>
        )}
      </div>
      {menu && <MessageMenu {...menu} message={message} onClose={closeMenu} onSelectText={mobile ? () => setSelecting(true) : undefined} />}
    </div>
  )
}

// A file as a chip: an icon, its name and size, and while it uploads a progress bar (stock shadcn Progress).
export function FileChip({ name, size, progress, error }: { name: string; size?: number; progress?: number; error?: string }) {
  return (
    <div
      title={error ?? name}
      className={cn("flex h-16 w-52 max-w-full items-center gap-2.5 rounded-xl border bg-muted px-3 text-left", error && "border-destructive opacity-60")}
    >
      <FileText className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-note font-medium">{name}</div>
        {progress !== undefined ? (
          <Progress value={progress * 100} className="mt-1.5 h-1" />
        ) : (
          <div className={cn("text-meta text-muted-foreground", error && "text-destructive")}>{error ? "Failed" : size !== undefined ? formatSize(size) : " "}</div>
        )}
      </div>
    </div>
  )
}

// A sent file's size, from the server (HEAD on its /media URL); undefined until known or if it is gone.
function useFileSize(src: string) {
  const [size, setSize] = useState<number>()
  useEffect(() => {
    let live = true
    fetch(src, { method: "HEAD" })
      .then((r) => r.ok && live && setSize(Number(r.headers.get("content-length")) || undefined))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [src])
  return size
}

function SentFile({ src }: { src: string }) {
  const size = useFileSize(src)
  return (
    <button
      onClick={(e) => {
        e.stopPropagation()
        openFile(src)
      }}
      aria-label={`Open ${displayName(src)}`}
      className="rounded-xl transition-opacity hover:opacity-80"
    >
      <FileChip name={displayName(src)} size={size} />
    </button>
  )
}

// What the user sent with a message, above its bubble: images, one at its own shape or several as a grid of squares, then
// other files as chips. Tapping either opens it in the file viewer.
function Pictures({ srcs: all, mine, queued }: { srcs: string[]; mine?: boolean; queued?: boolean }) {
  const srcs = all.filter(isImageUrl)
  const files = all.filter((s) => !isImageUrl(s))
  const one = srcs.length === 1
  return (
    <div className={cn(measure, "flex flex-wrap gap-1", mine && "justify-end", queued && "opacity-60")}>
      {files.map((src) => (
        <SentFile key={src} src={src} />
      ))}
      {srcs.map((src) => (
        <button
          key={src}
          onClick={(e) => {
            e.stopPropagation()
            openFile(src)
          }}
          aria-label="Open image"
          className={cn("overflow-hidden rounded-2xl border bg-muted", mine && "rounded-br-md", !one && "size-28")}
        >
          <img src={src} alt="" loading="lazy" draggable={false} className={cn("block", one ? "max-h-64 max-w-full" : "size-full object-cover")} />
        </button>
      ))}
    </div>
  )
}

const steerLog = (id: string) =>
  void fetch("/api/steer", { method: "POST", body: JSON.stringify({ id }), headers: { "content-type": "application/json" } })
// onSteer: another conversation's (an artifact's thread).
export function QueuedBubble({ item, onSteer = steerLog }: { item: Queued; onSteer?: (id: string) => void }) {
  const [asked, setAsked] = useState(false)
  const mobile = useMobile()
  const steering = item.mode === "steer" || asked
  const steer = () => {
    setAsked(true)
    onSteer(item.id)
  }
  return (
    <div className="flex animate-in flex-col items-end gap-1 fade-in slide-in-from-bottom-1">
      {item.replyTo && <Quote reply={item.replyTo} />}
      {!!item.images?.length && <Pictures srcs={item.images} mine queued />}
      {/* Not sent yet: a faded bubble. In light mode pale blue with dark blue text (links too), so it stays readable. */}
      {item.text.trim() && <div className={cn(measure, "rounded-bubble rounded-br-md bg-brand/15 px-3.5 py-2 text-chat leading-snug break-words text-brand-ink dark:bg-brand/45 dark:text-white [&_a]:text-brand-ink! [&_a]:decoration-brand-ink/50! dark:[&_a]:text-white! dark:[&_a]:decoration-white/60!")}>
        <Prose text={item.text} mine />
      </div>}
      <div className={cn("flex items-center gap-1.5 pr-1 text-meta text-muted-foreground/70", mobile && "text-note text-muted-foreground")}>
        {steering ? (
          <span className="animate-pulse">Steering…</span>
        ) : (
          <>
            <span>Queued</span>
            <span aria-hidden>·</span>
            <button onClick={steer} className={cn("font-medium text-brand-text transition-opacity hover:opacity-70", mobile && "-my-3 min-h-11 px-2")}>
              Steer
            </button>
          </>
        )}
      </div>
    </div>
  )
}
