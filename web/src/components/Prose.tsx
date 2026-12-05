// Rendered markdown: log's answers (and the file viewers') as prose, with its live blocks (sandboxed frames the page
// builds from a ```live fence), code blocks with Copy, tweets and cel links. Moved out of App.tsx.
import { postOnce } from "@/lib/send"
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react"
import Markdown, { type Components } from "react-markdown"
import rehypeRaw from "rehype-raw"
import rehypeSanitize from "rehype-sanitize"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"
import type { PluggableList } from "unified"
import type { Element, ElementContent } from "hast"
import { Check, Copy, Maximize2, X } from "lucide-react"
import { Tweet } from "@/components/Tweet"
import { tweetRef } from "@/lib/tweet"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { fileTarget, openFile } from "@/lib/files"
import type { MarkdownSetup } from "@/components/FileViewer"
import { celHref, celLinks, openCel } from "@/lib/cels"
import { useMobile } from "@/lib/mobile"
import { openModal, parse as parseModal } from "@/lib/modals"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { htmlRemarkRehype, htmlSchema, rehypeFragmentLinks, rehypeToc } from "@/lib/htmlSchema"
import { mountTimeline } from "@/lib/timeline"
import { mountToc } from "@/lib/toc"
import "@/lib/toc.css"
import { liveHeight, mayExpand, maySend, touchCounts } from "@/lib/liveSend"

// Where a live block's log.send goes: the main chat, unless the block is inside an artifact's thread (ArtifactView
// provides that thread's sender), so a Qcard answered there stays there. via "card": always, from a live block; the
// server marks the message for the model and keeps data.via (log.mjs userInput).
export type LiveSender = (text: string, via: "card") => unknown
export const Sender = createContext<LiveSender>((text, via) => postOnce("/api/send", { text, via }))

// ---- Live blocks ----
// A fenced code block with language `live` is HTML that runs in a sandboxed iframe in its bubble. It talks to the
// chat by postMessage: {type: "log:send", text} sends a message for the user, only within a second of their click or key in
// that block, marked via "card" (lib/liveSend.ts; briefs/BRIEF-origin-split-2.md), {type: "log:resize", height} sizes it
// (it sizes itself otherwise; never taller than 60% of the view, the rest scrolls inside), {type: "log:expand", on} lays
// it over the whole view (only on the user's click in it, like a send) or puts it back. Each block also gets an expand
// button, and Esc closes the full view. A gate's or todo's detail runs none: there a ```live fence is code (TodoModal).

const LIVE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*live\b/m
export const hasLive = (text: string) => LIVE_FENCE.test(text)

// A code block, a table or an image: on a phone its bubble takes the full width, so less of it hides or shrinks.
const WIDE = /^ {0,3}(`{3,}|~{3,})|^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\||!\[[^\]]*\]\(/m
export const hasWide = (text: string) => WIDE.test(text)

// While an answer streams in, cut a live block whose fence is still open, so it renders only once complete.
function closedLive(text: string): { text: string; building: boolean } {
  let open: { mark: string; start: number; live: boolean } | undefined
  let pos = 0
  for (const line of text.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence && !open) open = { mark: fence[1], start: pos, live: /^[ \t]*live\b/.test(fence[2]) }
    else if (fence && fence[1][0] === open!.mark[0] && fence[1].length >= open!.mark.length && !fence[2].trim()) open = undefined
    pos += line.length + 1
  }
  return open?.live ? { text: text.slice(0, open.start), building: true } : { text, building: false }
}

// Injected first in every block: base styles the block's own override, `log.send/expand/resize`, and auto-sizing.
const BRIDGE = `<style>:where(html){color-scheme:light dark;background:transparent;font:15px/1.35 -apple-system,system-ui,sans-serif}html{overscroll-behavior:auto}:where(body){margin:0}</style>
<script>
(() => {
  const act = () => !!(navigator.userActivation && navigator.userActivation.isActive);
  const touch = (e) => e.isTrusted && parent.postMessage({ type: "log:touch" }, "*");
  addEventListener("pointerdown", touch, true);
  addEventListener("keydown", touch, true);
  window.log = {
    send: (text) => parent.postMessage({ type: "log:send", text: String(text), act: act() }, "*"),
    expand: (on = true) => parent.postMessage({ type: "log:expand", on: !!on, act: act() }, "*"),
    resize: (height) => parent.postMessage({ type: "log:resize", height }, "*"),
  };
})();
new ResizeObserver(() => parent.postMessage({ type: "log:resize", height: Math.ceil(document.documentElement.getBoundingClientRect().height), auto: true }, "*")).observe(document.documentElement);
addEventListener("keydown", (e) => { if (e.key === "Escape") setTimeout(() => e.defaultPrevented || parent.postMessage({ type: "log:escape" }, "*")); });
</script>
`
// A block may point at log's server as localhost, which on a phone over the tailnet is the phone itself; point those
// at wherever this page came from.
const ownModal = (href?: string) => {
  if (!href) return undefined
  try {
    const u = new URL(href, location.href)
    const ours = u.origin === location.origin || /^(?:localhost|127\.0\.0\.1):4747$/.test(u.host) || /^mini\.[\w-]+\.ts\.net$/.test(u.hostname)
    return ours && u.pathname === "/" && u.hash ? parseModal(u.hash) : undefined
  } catch {
    return undefined
  }
}
const LOCAL_SERVER = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1):4747(?=[/"'?#)\s]|$)/g
const withBridge = (html: string) => {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? ""
  return doctype + BRIDGE + html.slice(doctype.length).replace(LOCAL_SERVER, location.origin)
}

// A block starts this tall. One that fills its viewport (height: 100% roots) measures as the frame itself, so it
// keeps this height; one with content measures its content and fits it, but no shorter than MIN_HEIGHT.
const START_HEIGHT = 360
const MIN_HEIGHT = 48

function LiveBlock({ html }: { html: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(START_HEIGHT)
  const [expanded, setExpanded] = useState(false)
  const isExpanded = useRef(false)
  isExpanded.current = expanded
  const sizedByBlock = useRef(false)
  const srcDoc = useMemo(() => withBridge(html), [html])
  const mobile = useMobile()
  const send = useContext(Sender)
  // The parent's own record of the user's last click or key into this frame (lib/liveSend.ts): what lets a send through.
  const touchedAt = useRef<number | undefined>(undefined)

  useEffect(() => {
    const activation = () => ({
      parentActive: (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive,
      focused: !!frame.current && document.activeElement === frame.current,
    })
    // Focus just moved into the frame (a click or a tab into it).
    const onBlur = () => {
      if (document.activeElement === frame.current) touchedAt.current = Date.now()
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return
      const m = e.data
      if (m?.type === "log:touch") {
        if (touchCounts(activation())) touchedAt.current = Date.now()
      } else if (m?.type === "log:send" && typeof m.text === "string" && m.text.trim()) {
        if (maySend({ act: m.act, ...activation(), touchedAt: touchedAt.current, now: Date.now() })) {
          touchedAt.current = undefined // one click, one send
          send(m.text, "card")
        } else console.warn("log: a live block's send with no click of the user's in it was not sent")
      } else if (m?.type === "log:resize" && Number.isFinite(m.height)) {
        if (!m.auto) {
          sizedByBlock.current = true
          setHeight(Math.max(0, Math.ceil(m.height)))
        } else if (!sizedByBlock.current && !isExpanded.current) {
          // While expanded the block measures the overlay; keep its inline height for when it comes back.
          setHeight(Math.max(MIN_HEIGHT, Math.ceil(m.height)))
        }
      } else if (m?.type === "log:expand") {
        // Over the whole view only on the user's own click or key in this block (lib/liveSend.ts mayExpand): a block that
        // expanded itself could lie over a gate and its Approve (briefs/BRIEF-origin-split-3.md). Back is always fine.
        if (m.on === false) setExpanded(false)
        else if (mayExpand({ act: m.act, ...activation(), touchedAt: touchedAt.current, now: Date.now() })) setExpanded(true)
        else console.warn("log: a live block's expand with no click of the user's in it was not done")
      } else if (m?.type === "log:escape") setExpanded(false)
    }
    // Esc pressed in the chat rather than in the block.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isExpanded.current) {
        e.preventDefault()
        setExpanded(false)
      }
    }
    window.addEventListener("message", onMessage)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("message", onMessage)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", onBlur)
    }
  }, [send])

  // The top layer lifts the block over everything without moving it in the DOM, which would reload the iframe.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const open = el.matches(":popover-open")
    if (expanded && !open) el.showPopover()
    else if (!expanded && open) el.hidePopover()
  }, [expanded])

  return (
    <div style={{ minHeight: expanded ? liveHeight(height, mobile) : undefined }}>
      <div ref={box} popover="manual" className="live group">
        <iframe
          ref={frame}
          title="live block"
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          // Never taller than its slot (lib/liveSend.ts liveHeight: what it asks, at most 60% of the view; its overflow
          // scrolls inside the frame, and hands off to the chat at its ends: overscroll auto on the frame and its document,
          // never contain), whatever log:resize says (briefs/BRIEF-origin-split-3.md).
          style={{ height: expanded ? "100%" : liveHeight(height, mobile) }}
          className="block w-full overscroll-auto border-0"
        />
        {!expanded && !mobile && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => setExpanded(true)}
                aria-label="Expand"
                className="absolute top-1.5 right-1.5 rounded-md bg-background/70 text-muted-foreground opacity-0 shadow-sm ring-1 ring-black/5 backdrop-blur group-hover:opacity-100 focus-visible:opacity-100 dark:ring-white/10"
              >
                <Maximize2 className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Expand</TooltipContent>
          </Tooltip>
        )}
        {expanded && <CloseButton onClick={() => setExpanded(false)} />}
      </div>
      {/* On a phone, with no hover, Expand sits under the block rather than over its content. */}
      {!expanded && mobile && (
        <button
          onClick={(e) => {
            e.stopPropagation()
            setExpanded(true)
          }}
          className="-mb-1.5 flex min-h-11 w-full items-center justify-end gap-1.5 text-note text-muted-foreground active:text-foreground"
        >
          <Maximize2 className="size-3.5" />
          Expand
        </button>
      )}
    </div>
  )
}

// A code block in log's answer, with its own Copy: on a phone bubbles aren't selectable, so this is how to take one
// command. Shown on hover in the panel, always on a phone.
export function CodeBlock({ text, children, ...props }: React.ComponentProps<"pre"> & { text: string }) {
  const mobile = useMobile()
  return (
    <div className="group/code relative">
      <pre {...props} className={cn(props.className, mobile && "pr-10")}>
        {children}
      </pre>
      <div
        className={cn(
          "absolute top-1 right-1 rounded-md bg-muted/80 opacity-0 backdrop-blur transition-opacity group-hover/code:opacity-100 focus-within:opacity-100",
          mobile && "top-0 right-0 opacity-100",
        )}
      >
        <CopyButton text={text} className={mobile ? "relative my-0 size-9 after:absolute after:-inset-1" : undefined} />
      </div>
    </div>
  )
}

function hastText(node: Element | ElementContent): string {
  if (node.type === "text") return node.value
  return "children" in node ? node.children.map(hastText).join("") : ""
}

// A paragraph whose only child is a bare link to a tweet (the link's text is its address) is that tweet's card (Tweet.tsx).
const tweetParagraph: Components["p"] = ({ node, children, ...props }) => {
  const only = node?.children.length === 1 ? node.children[0] : undefined
  if (only?.type === "element" && only.tagName === "a") {
    const href = String(only.properties.href ?? "")
    if (tweetRef(href) && hastText(only).trim() === href.trim()) return <Tweet href={href}><p {...props}>{children}</p></Tweet>
  }
  return <p {...props}>{children}</p>
}

// <div class="timeline"> around a markdown table (artifacts only: chat has no raw HTML) becomes the interactive timeline
// (lib/timeline.js, shared with the share). The table stays rendered, hidden on screen, as the timeline's source.
function MaybeTimeline({ node, ...props }: React.ComponentProps<"div"> & { node?: unknown }) {
  void node
  const ref = useRef<HTMLDivElement>(null)
  const classes = String(props.className ?? "").split(/\s+/)
  const on = classes.includes("timeline")
  useEffect(() => {
    if (!on || !ref.current) return
    const t = mountTimeline(ref.current)
    return () => t.destroy()
  }, [on])
  // <div class="toc"> (filled by rehypeToc): the sidebar when the document is 44rem wide or more, the marker for the section on screen.
  const toc = classes.includes("toc")
  useEffect(() => {
    if (!toc || !ref.current) return
    const t = mountToc(ref.current, { wide: (h) => (h.parentElement?.clientWidth ?? 0) >= 44 * parseFloat(getComputedStyle(document.documentElement).fontSize) })
    return () => t.destroy()
  })
  return <div ref={ref} {...props} />
}

// Module-level, so re-rendering a streaming answer never remounts a block's iframe.
const components: Components = {
  div: MaybeTimeline,
  pre({ node, children, ...props }) {
    const code = node?.children[0]
    const classes = code?.type === "element" ? code.properties.className : undefined
    if (code && Array.isArray(classes) && classes.includes("language-live")) return <LiveBlock html={hastText(code)} />
    return <CodeBlock text={code ? hastText(code).replace(/\n$/, "") : ""} {...props}>{children}</CodeBlock>
  },
  p: tweetParagraph,
  table: ({ children }) => (
    <div className="typeset-scroll">
      <table>{children}</table>
    </div>
  ),
  // A link to a file log can show (/media/…, /api/file?…, or a ~/… path as its target or its text) opens the file
  // viewer. Other links open a new tab (or, in the menu bar panel, the default browser) rather than leaving the chat.
  a: ({ node, ...props }) => {
    // An in-page link (the contents list, a footnote): scroll to its heading in this document, not a new tab.
    if (props.href?.startsWith("#user-content-")) {
      const id = props.href.slice(1)
      return (
        <a
          {...props}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            ;(e.currentTarget.closest(".typeset") ?? document).querySelector("#" + CSS.escape(id))?.scrollIntoView({ behavior: "smooth", block: "start" })
          }}
        />
      )
    }
    const cel = celHref(props.href)
    if (cel !== undefined)
      return (
        <a
          {...props}
          title="Watch this cel live"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openCel({ label: cel })
          }}
        />
      )
    const target = fileTarget(props.href) ?? (node ? fileTarget(hastText(node)) : undefined)
    if (target)
      return (
        <a
          {...props}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openFile(target)
          }}
        />
      )
    // A link to log itself (this origin, the tailnet name or localhost:4747) naming a window (#file/…, #library, …)
    // opens that window here, never in a new tab: in the iPhone's home-screen app a new tab is a separate browser.
    const own = ownModal(props.href)
    if (own)
      return (
        <a
          {...props}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openModal(own)
          }}
        />
      )
    return <a {...props} target="_blank" rel="noopener noreferrer" />
  },
  // Inline code that is a path under the viewable roots (`~/Artifacts/Writing/ideas.md`) is tappable too.
  code: ({ node, className, children, ...props }) => {
    const text = typeof children === "string" && !className && !children.includes("\n") ? children : undefined
    const target = text ? fileTarget(text) : undefined
    if (!target) return <code className={className} {...props}>{children}</code>
    return (
      <code
        {...props}
        role="link"
        tabIndex={0}
        title="Open"
        onClick={(e) => {
          e.stopPropagation()
          openFile(target)
        }}
        onKeyDown={(e) => e.key === "Enter" && openFile(target)}
        className="cursor-pointer underline decoration-dotted underline-offset-2 hover:decoration-solid"
      >
        {children}
      </code>
    )
  },
  // An image log points at as localhost loads from wherever this page came from, as in live blocks. Tapping it opens
  // it on its own (Safari's viewer on a phone, where it can be pinched to full size; the browser from the panel).
  img: ({ node, src, ...props }) => {
    const url = typeof src === "string" ? src.replace(LOCAL_SERVER, location.origin) : src
    return (
      <a href={typeof url === "string" ? url : undefined} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="block w-fit">
        <img {...props} src={url} />
      </a>
    )
  },
}

// The user's own messages: same markdown, but a ```live block they type shows as code rather than running.
const mineComponents: Components = { p: tweetParagraph, table: components.table, a: components.a, img: components.img, code: components.code }

const assistantPlugins = [remarkGfm]
const minePlugins = [remarkGfm, remarkBreaks]
// Artifact markdown may carry HTML (sanitized, htmlSchema.ts); chat messages never do.
const viewerRehype: PluggableList = [rehypeRaw, [rehypeSanitize, htmlSchema], rehypeFragmentLinks, rehypeToc]

// Rendered markdown is shadcn Typeset (typeset.css) with our presets (index.css: typeset-chat for bubbles, typeset-docs for
// viewers), which also keep the ~90-character measure. What Typeset doesn't cover, the bubble's tones: translucent code
// and table tints that read on either bubble, and white links and rules on the user's blue one.
const tone = {
  assistant:
    "[&_a]:text-brand-text [&_code]:bg-black/10 dark:[&_code]:bg-white/10 [&_pre]:bg-black/10 dark:[&_pre]:bg-white/10 [&_td]:border-black/15 [&_th]:border-black/15 [&_th]:bg-black/5 dark:[&_td]:border-white/15 dark:[&_th]:border-white/15 dark:[&_th]:bg-white/5",
  user: "[&_a]:text-white [&_a]:decoration-white/60 [&_code]:bg-white/20 [&_pre]:bg-black/20 [&_td]:border-white/30 [&_th]:border-white/30 [&_th]:bg-white/10 [&_.task-list-item_input]:accent-white",
}

export function Prose({ text: full, caret, mine }: { text: string; caret?: boolean; mine?: boolean }) {
  const { text, building } = caret ? closedLive(full) : { text: full, building: false }
  return (
    <div className={cn(caret && !building && "caret", "typeset typeset-chat", tone[mine ? "user" : "assistant"])}>
      <Markdown components={mine ? mineComponents : components} remarkPlugins={mine ? minePlugins : assistantPlugins}>
        {mine ? text : celLinks(text)}
      </Markdown>
      {building && <Skeleton className="h-10 rounded-lg bg-black/5 dark:bg-white/5" />}
    </div>
  )
}

// How the file viewer renders markdown: as log's answers are.
export const viewerMarkdown: MarkdownSetup = { components, plugins: assistantPlugins, rehype: viewerRehype, remarkRehype: htmlRemarkRehype, className: cn("typeset typeset-docs [--toc-on:var(--foreground)] [--toc-off:var(--muted-foreground)]", tone.assistant) }

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  const mobile = useMobile()
  const copy = () =>
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    })
  const Icon = copied ? Check : Copy
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" onClick={copy} aria-label="Copy" className={cn("text-muted-foreground", mobile && "-my-2 size-10", className)}>
          <Icon className={mobile ? "size-4" : "size-3.5"} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Copy</TooltipContent>
    </Tooltip>
  )
}

// Closes a view laid over the whole screen. On a phone it is a bigger round button clear of the notch.
function CloseButton({ onClick }: { onClick: () => void }) {
  const mobile = useMobile()
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={onClick}
      title="Close (Esc)"
      aria-label="Close"
      className={cn(
        "absolute top-3 right-3 rounded-full bg-muted/80 text-muted-foreground backdrop-blur",
        mobile && "top-[calc(env(safe-area-inset-top)+0.5rem)] right-[calc(env(safe-area-inset-right)+0.75rem)] size-10 text-foreground shadow-sm",
      )}
    >
      <X className={mobile ? "size-5" : "size-4"} />
    </Button>
  )
}
