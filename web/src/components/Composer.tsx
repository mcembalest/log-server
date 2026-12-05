// The composer (text, attachments, reply, stop) and the draft that survives a reload (log.draft). Moved out of App.tsx.
import { postOnce } from "@/lib/send"
import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowUp, Paperclip, Square, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import { displayName, isImage, isImageUrl, pickedFiles, upload } from "@/lib/images"
import { toast } from "sonner"
import { useMobile } from "@/lib/mobile"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { Message } from "@/App"
import { FileChip } from "@/components/Message"

// ---- The draft and reloads ----
// A rebuilt UI tells every view to reload. The composer's draft (text, the message it replies to, uploaded images) is
// kept in localStorage as it changes, so nothing typed is lost, and a reload waits while the composer has text or
// focus or a modal is open: a small "Updated" pill offers it, and it happens once the composer is empty and blurred.
// An artifact's thread keeps its own draft the same way, under its own key (draftKey).
const DRAFT = "log.draft"
export const draftKey = (artifact: number) => `log.draft.artifact.${artifact}`
type Draft = { text?: string; replyTo?: Message; images?: string[] }
export function readDraft(key = DRAFT): Draft {
  try {
    // eslint-disable-next-line no-restricted-properties -- a draft: unsent text stays on the device it was typed on
    return JSON.parse(localStorage.getItem(key) ?? "{}") ?? {}
  } catch {
    return {}
  }
}
function writeDraft(d: Draft, key = DRAFT) {
  try {
    // eslint-disable-next-line no-restricted-properties -- a draft: unsent text stays on the device it was typed on
    if (d.text || d.replyTo || d.images?.length) localStorage.setItem(key, JSON.stringify(d))
    // eslint-disable-next-line no-restricted-properties -- a draft: unsent text stays on the device it was typed on
    else localStorage.removeItem(key)
  } catch {
    // storage unavailable (private mode): the draft just isn't kept
  }
}
export const initialDraft = readDraft()
export let draftNow: Draft = initialDraft

// The quote's text: the first line that says something, a live block as "[live block]", cut to about 120 characters.
// The server makes the one it stores the same way.
function excerpt(s: string) {
  const line =
    s
      .replace(/^ {0,3}(`{3,}|~{3,})[ \t]*live\b[\s\S]*?^ {0,3}\1[ \t]*$/gm, "[live block]")
      .split("\n")
      .map((l) => l.replace(/^\s*(#+|>|[-*+]|\d+[.)]|`{3,}\S*|~{3,}\S*)\s*/, "").trim())
      .find(Boolean) ?? ""
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line
}

export const submit = (text: string, replyTo?: number, images?: string[]) =>
  postOnce("/api/send", { text, replyTo, images })
// Stops log's current run. What it had said stays, and queued messages stay queued.
export const stop = () => fetch("/api/stop", { method: "POST" })
const stopLog = stop

// A file attached in the composer, uploading as soon as it is added, so sending rarely waits. An image shows as a
// thumbnail; any other file as a chip with its name, size and, while it goes up, a progress bar.
type Attachment = { key: number; name: string; image: boolean; size?: number; progress?: number; preview: string; upload: Promise<string>; url?: string; error?: string }
let attachmentKey = 0
// One already uploaded (a restored draft, a message that didn't send): its /media URL stands in for the preview and the upload.
const uploaded = (url: string): Attachment => ({ key: ++attachmentKey, name: displayName(url), image: isImageUrl(url), preview: url, upload: Promise.resolve(url), url })

// While log is busy the send button becomes Stop; with text typed, the message queues and a small Stop sits beside it.
// A reply in progress quotes its message above the text; Esc or its x cancels it. Esc cancels a reply before it stops log.
// Files come from the attach button (any file; the photo library or camera on a phone), or pasting or dropping them; each
// shows with an x until sent.
// onSend/onStop: another conversation's (an artifact's thread); draft: the key its draft is kept under (draftKey).
export function Composer({
  input,
  busy,
  replying,
  onCancelReply,
  onSend,
  onStop,
  draft,
}: {
  input: React.RefObject<HTMLTextAreaElement | null>
  busy: boolean
  replying?: Message
  onCancelReply: () => void
  onSend?: typeof submit
  onStop?: () => void
  draft?: string
}) {
  const [initial] = useState(() => (draft ? readDraft(draft) : onSend ? {} : initialDraft))
  const [text, setText] = useState(initial.text ?? "")
  const [attachments, setAttachments] = useState<Attachment[]>(() => (initial.images ?? []).map(uploaded))
  const urls = attachments.flatMap((a) => (a.url ? [a.url] : [])).join("\n")
  useEffect(() => {
    const now = { text, replyTo: replying, images: urls ? urls.split("\n") : [] }
    if (draft) return writeDraft(now, draft)
    if (onSend) return
    draftNow = now
    writeDraft(draftNow)
  }, [text, replying, urls, onSend, draft])
  const stop = onStop ?? stopLog
  const [sending, setSending] = useState(false)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  // On a phone Return is a new line and the button sends, and the keyboard waits for a tap.
  const mobile = useMobile()
  // Something laid over this composer (a modal, a menu) that isn't the one it is in.
  const overlay = () => {
    const over = [...document.querySelectorAll("[data-card], :popover-open")].at(-1)
    return !!over && !over.contains(input.current)
  }
  // Esc with the caret elsewhere still cancels the reply (the bar's own Esc runs first, and wins).
  useEffect(() => {
    if (!replying) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || overlay()) return
      e.preventDefault()
      onCancelReply()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [replying, onCancelReply])
  // Opening the Mac panel puts the caret in the bar. Not on a phone, where focus outside a tap brings no keyboard.
  useEffect(() => {
    if (mobile) return
    const focus = () => {
      if (document.activeElement === document.body || document.activeElement === input.current) input.current?.focus()
    }
    window.addEventListener("focus", focus)
    return () => window.removeEventListener("focus", focus)
  }, [mobile, input])
  const attach = useCallback((files: File[]) => {
    if (!files.length) return
    const added = files.map((file): Attachment => {
      const key = ++attachmentKey
      const image = isImage(file)
      const job = upload(file, (progress) => setAttachments((list) => list.map((a) => (a.key === key ? { ...a, progress } : a))))
      job.then(
        (url) => setAttachments((list) => list.map((a) => (a.key === key ? { ...a, url } : a))),
        (e: Error) => {
          toast.error(`Couldn't attach ${file.name || "file"}`, { description: e.message })
          setAttachments((list) => list.map((a) => (a.key === key ? { ...a, error: e.message || "Upload failed" } : a)))
        },
      )
      return { key, name: file.name || "file", image, size: file.size, preview: image ? URL.createObjectURL(file) : "", upload: job }
    })
    setAttachments((list) => [...list, ...added].slice(0, 10))
  }, [])
  const remove = (key: number) =>
    setAttachments((list) =>
      list.filter((a) => {
        if (a.key === key) URL.revokeObjectURL(a.preview)
        return a.key !== key
      }),
    )
  // Dropping files anywhere in the window attaches them (a desktop browser or the menu bar panel).
  useEffect(() => {
    if (mobile) return
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")
    let depth = 0
    const over = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      e.dataTransfer!.dropEffect = "copy"
    }
    const enter = (e: DragEvent) => files(e) && ++depth && setDragging(true)
    const leave = (e: DragEvent) => files(e) && --depth <= 0 && ((depth = 0), setDragging(false))
    const drop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      attach(pickedFiles(e.dataTransfer!.files))
      input.current?.focus()
    }
    window.addEventListener("dragover", over)
    window.addEventListener("dragenter", enter)
    window.addEventListener("dragleave", leave)
    window.addEventListener("drop", drop)
    return () => {
      window.removeEventListener("dragover", over)
      window.removeEventListener("dragenter", enter)
      window.removeEventListener("dragleave", leave)
      window.removeEventListener("drop", drop)
    }
  }, [mobile, attach, input])
  const hasContent = !!text.trim() || attachments.length > 0
  const failed = attachments.some((a) => a.error)
  const send = async () => {
    if (!hasContent || sending || failed) return
    input.current?.focus() // in the tap itself, so a phone keyboard stays up
    let images: string[] = []
    if (attachments.length) {
      setSending(true)
      try {
        images = await Promise.all(attachments.map((a) => a.upload))
      } catch {
        return // the failed one says so; it stays for the user to remove
      } finally {
        setSending(false)
      }
    }
    const sent = (onSend ?? submit)(text, replying?.id, images.length ? images : undefined)
    onCancelReply()
    setText("")
    attachments.forEach((a) => URL.revokeObjectURL(a.preview))
    setAttachments([])
    // Not sent (log unreachable, reconnecting): the message comes back into the bar, to send again.
    if (await sent.then((r) => r.ok, () => false)) return
    setText((now) => now || text)
    setAttachments((now) => (now.length ? now : images.map(uploaded)))
    toast.error("Not sent", { description: "Can't reach log. Your message is back in the bar; tap Send to try again." })
  }
  const stopMode = busy && !hasContent
  return (
    <div
      className={cn(
        "flex flex-col gap-1 rounded-3xl border bg-background p-1.5 shadow-sm transition-[border-color,box-shadow] duration-200 focus-within:border-brand/50 focus-within:ring-3 focus-within:ring-brand/15",
        dragging && "border-brand/60 ring-3 ring-brand/20",
      )}
    >
      {replying && (
        <div className="flex animate-in items-start gap-2 rounded-2xl bg-muted/70 py-1.5 pr-1 pl-3 fade-in slide-in-from-bottom-1">
          <div className="min-w-0 flex-1 border-l-2 border-brand pl-2">
            <div className={cn("text-meta font-medium text-brand-text", mobile && "text-xs")}>
              Replying to {replying.role === "user" ? "yourself" : "log"}
            </div>
            <div className={cn("line-clamp-2 text-note leading-snug break-words text-muted-foreground", mobile && "text-sm")}>
              {excerpt(replying.text) || (replying.images?.length ? (replying.images.every(isImageUrl) ? "Image" : "File") : "")}
            </div>
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={onCancelReply}
                aria-label="Cancel reply"
                className={cn("rounded-full text-muted-foreground hover:bg-background dark:hover:bg-background", mobile && "-my-1 size-11")}
              >
                <X className={mobile ? "size-4" : "size-3.5"} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{mobile ? "Cancel reply" : "Cancel reply (Esc)"}</TooltipContent>
          </Tooltip>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="flex gap-2 overflow-x-auto px-1 pt-1 pb-0.5">
          {attachments.map((a) => (
            <div key={a.key} data-attachment className="relative shrink-0 animate-in fade-in zoom-in-95">
              {a.image ? (
                <>
                  <img
                    src={a.preview}
                    alt={a.name}
                    title={a.error ?? a.name}
                    onError={(e) => (e.currentTarget.style.visibility = "hidden")}
                    className={cn("size-16 rounded-xl border bg-muted object-cover", !a.url && !a.error && "opacity-60", a.error && "border-destructive opacity-40")}
                  />
                  {!a.url && !a.error && <span className="absolute inset-0 m-auto size-5 animate-spin rounded-full border-2 border-white/80 border-t-transparent" />}
                  {a.error && <span className="absolute inset-x-0 bottom-1 text-center text-meta font-medium text-destructive">Failed</span>}
                </>
              ) : (
                <FileChip name={a.name} size={a.size} error={a.error} progress={a.url || a.error ? undefined : (a.progress ?? 0)} />
              )}
              <Button
                size="icon-xs"
                onClick={() => remove(a.key)}
                aria-label="Remove attachment"
                title="Remove"
                className={cn(
                  "absolute -top-1.5 -right-1.5 size-5 rounded-full bg-foreground/80 text-background shadow hover:bg-foreground/80",
                  mobile && "after:absolute after:-inset-2.5",
                )}
              >
                <X className="size-3" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-end gap-1">
        {/* Hidden, and out of the tab order, so iOS's form assistant has no second field to step to. */}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          onChange={(e) => {
            attach(pickedFiles(e.currentTarget.files))
            e.currentTarget.value = ""
          }}
        />
        <Button
          variant="ghost"
          size="icon"
          onClick={() => picker.current?.click()}
          title="Attach files"
          aria-label="Attach files"
          className={cn("rounded-full text-muted-foreground", mobile && "size-11")}
        >
          <Paperclip className={mobile ? "size-5" : "size-4"} />
        </Button>
        <Textarea
          ref={input}
          data-composer
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = pickedFiles(e.clipboardData.items)
            if (!files.length) return
            if (!e.clipboardData.getData("text/plain")) e.preventDefault()
            attach(files)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !mobile) {
              e.preventDefault()
              send()
            }
            // Esc cancels a reply, else stops log, unless an open card or overlay takes it; when idle it falls through to the panel.
            if (e.key === "Escape" && (replying || busy) && !overlay()) {
              e.preventDefault()
              if (replying) onCancelReply()
              else stop()
            }
          }}
          placeholder="Message"
          rows={1}
          // No autofill (whose suggestions widen the bar above the keyboard); the keyboard's own corrections stay.
          autoComplete="off"
          autoCorrect="on"
          autoCapitalize="sentences"
          spellCheck
          enterKeyHint={mobile ? "enter" : "send"}
          data-1p-ignore
          data-lpignore="true"
          // 16px keeps iOS from zooming in on focus.
          className={cn(
            "max-h-40 min-h-0 resize-none border-0 bg-transparent p-0 py-1.5 text-chat caret-brand shadow-none focus-visible:ring-0 dark:bg-transparent",
            mobile && "max-h-32 py-2 text-base",
          )}
          autoFocus={!mobile}
        />
        <div className="flex shrink-0 items-center gap-1.5">
          {busy && hasContent && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={stop}
                  aria-label="Stop"
                  className={cn(
                    "animate-in rounded-full bg-muted text-muted-foreground fade-in zoom-in-75 dark:hover:bg-muted",
                    // A 44px tap area; the button itself stays small beside Send.
                    mobile && "relative size-8 after:absolute after:-inset-1.5",
                  )}
                >
                  <Square className={cn("fill-current", mobile ? "size-3" : "size-2.5")} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Stop (Esc)</TooltipContent>
            </Tooltip>
          )}
          <Button
            size="icon"
            className={cn("size-8 shrink-0 rounded-full bg-brand hover:bg-brand/90", mobile && "size-11")}
            disabled={sending || (!busy && !hasContent) || (hasContent && failed)}
            title={stopMode ? (mobile ? "Stop" : "Stop (Esc)") : failed ? "Remove the image that failed" : undefined}
            aria-label={stopMode ? "Stop" : "Send"}
            onClick={stopMode ? stop : send}
          >
            {stopMode ? (
              <Square className={cn("fill-current", mobile ? "size-3.5" : "size-3")} />
            ) : sending ? (
              <span className={cn("animate-spin rounded-full border-2 border-white border-t-transparent", mobile ? "size-5" : "size-4")} />
            ) : (
              <ArrowUp className={mobile ? "size-5" : "size-4"} />
            )}
          </Button>
        </div>
      </div>
    </div>
  )
}
