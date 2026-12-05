// Info: what one message cost and did (its steps, model, trace), and the step modal for a single tool call. Moved out of App.tsx.
import { stepGroupLine } from "@/lib/stepGroup"
import { Fragment, useContext, useEffect, useMemo, useRef, useState } from "react"
import { ChevronRight, Copy, Terminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import { TraceTimeline } from "@/components/Telemetry"
import { CodemodeStep } from "@/components/Codemode"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Modal } from "@/components/Modal"
import { useMobile } from "@/lib/mobile"
import { Skeleton } from "@/components/ui/skeleton"
import type { Tool, ToolCall, Message } from "@/App"
import { Replies } from "@/components/Message"
import type { Turn } from "@/components/Transcript"
import { CopyButton } from "@/components/Prose"

function Tools({ tools }: { tools: Tool[] }) {
  const [open, setOpen] = useState(false)
  const mobile = useMobile()
  if (tools.length === 0) return <ToolRows tools={tools} />
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col" data-step-group>
      <CollapsibleTrigger
        className={cn(
          "flex items-start gap-1.5 rounded pl-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground",
          mobile && "min-h-10 gap-2 text-note active:bg-muted",
        )}
      >
        <ChevronRight className={cn("mt-0.5 size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span>{stepGroupLine(tools)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-0.5">
        <ToolRows tools={tools} />
      </CollapsibleContent>
    </Collapsible>
  )
}

// Each step opens in full: the server sends a call and its result only when asked.
function ToolRows({ tools }: { tools: Tool[] }) {
  const [shown, setShown] = useState<string>()
  const mobile = useMobile()
  return (
    <div className={cn("flex flex-col gap-0.5 pl-2", mobile && "gap-0")}>
      {tools.map((t, i) => (
        <Fragment key={t.id ?? i}>
        <button
          disabled={!t.id}
          onClick={() => setShown(t.id)}
          className={cn(
            "flex items-center gap-1.5 truncate rounded text-left text-xs text-muted-foreground transition-colors enabled:hover:text-foreground",
            mobile && "min-h-10 gap-2 text-note enabled:active:bg-muted",
          )}
        >
          <Terminal className="size-3 shrink-0" />
          <span className="font-medium">{t.name}</span>
          <span className="truncate font-mono opacity-80">{t.summary}</span>
        </button>
        {/* A script: its code and the wiring of the calls it made, under its line. */}
        {t.name === "codemode" && t.id && (
          <div className="pl-4.5">
            <CodemodeStep id={t.id} />
          </div>
        )}
        </Fragment>
      ))}
      {shown && <ToolModal id={shown} onClose={() => setShown(undefined)} />}
    </div>
  )
}

// ---- Info ----
// What there is to know about one message, hidden until asked for: Info in its menu (right-click, long press), the
// faint Info button beside a bubble on a desktop. When and
// where from, what it replies to, its id; for log's, the whole turn it belongs to: model, trace (time, cost) and steps.
// A narrow modal (components/Modal); a step opened from it stacks on it.
export function InfoHost({ target, turns, onClose }: { target?: { id: number; steps?: boolean }; turns: Turn[]; onClose: () => void }) {
  const found = useMemo(() => {
    if (!target) return undefined
    for (const t of turns) {
      if (t.role === "assistant") {
        const message = t.messages.find((m) => m.id === target.id)
        if (message) return { message, turn: t.messages }
      } else if (t.message.id === target.id) return { message: t.message }
    }
  }, [target, turns])
  if (!found) return null
  const title = found.message.role === "user" ? "Your message" : found.message.role === "event" ? "Event" : "log’s message"
  return (
    <Modal compact title={title} onClose={onClose} data-modal="info">
      <InfoBody message={found.message} turn={found.turn} steps={target?.steps} onClose={onClose} />
    </Modal>
  )
}

function InfoBody({ message, turn, steps, onClose }: { message: Message; turn?: Message[]; steps?: boolean; onClose: () => void }) {
  const { jump } = useContext(Replies)
  const scroller = useRef<HTMLDivElement>(null)
  const stepsEl = useRef<HTMLElement>(null)
  const [models, setModels] = useState<string[]>([])
  const tools = turn?.flatMap((m) => m.tools ?? []) ?? []
  const stopped = turn?.some((m) => m.stopped)
  useEffect(() => {
    const box = scroller.current
    const el = stepsEl.current
    if (!steps || !box || !el) return
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 8
  }, [steps, message.id])
  const at = message.at && new Date(message.at).toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" })
  const value = "text-sm text-foreground normal-case tracking-normal"
  return (
    <div ref={scroller} className="flex min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto overscroll-contain px-5 pt-3 pb-6 [&>*]:min-w-0">
      {at && (
        <Section label="When">
          <div className={value}>{at}</div>
        </Section>
      )}
      {message.from && (
        <Section label="From">
          <div className={value}>{message.from}</div>
        </Section>
      )}
      {message.replyTo && (
        <Section label="Replying to">
          <button
            onClick={() => {
              onClose()
              const id = message.replyTo!.id
              setTimeout(() => jump(id), 250)
            }}
            title="Show the original"
            className="rounded-xl bg-muted/70 px-3 py-1.5 text-left text-note leading-snug text-muted-foreground transition-colors hover:bg-muted"
          >
            <span className="line-clamp-3 break-words">
              <span className="font-medium text-foreground/70">
                {message.replyTo.author === "log" ? "log" : message.replyTo.author === "event" ? "Event" : "You"}
              </span>{" "}
              {message.replyTo.excerpt}
            </span>
          </button>
        </Section>
      )}
      {turn && models.length > 0 && (
        <Section label="Model">
          <div className={cn(value, "font-mono text-xs")}>{models.join(", ")}</div>
        </Section>
      )}
      {turn && tools.length > 0 && (
        <section ref={stepsEl} className="flex flex-col gap-2">
          <div className="flex items-center gap-2 text-meta font-medium tracking-wide text-muted-foreground uppercase">
            Steps <span className="tabular-nums normal-case">{tools.length}</span>
            {stopped && <span className="normal-case">· stopped</span>}
          </div>
          <div className="-ml-2 min-w-0">
            <Tools tools={tools} />
          </div>
        </section>
      )}
      {turn && (
        <Section label="Turn">
          <TraceTimeline entries={[turn[0].id, turn[turn.length - 1].id]} onModels={setModels} />
        </Section>
      )}
      <Section label="Message">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">#{message.id}</span>
          <div className="ml-auto flex gap-1.5">
            <Button variant="outline" size="xs" onClick={() => copyNote(String(message.id), "Copied the id")}>
              <Copy /> Copy id
            </Button>
            {message.text.trim() && (
              <Button variant="outline" size="xs" onClick={() => copyNote(message.text, "Copied the text")}>
                <Copy /> Copy text
              </Button>
            )}
          </div>
        </div>
      </Section>
    </div>
  )
}

const copyNote = (text: string, note: string) => navigator.clipboard.writeText(text).then(() => toast(note))

// A labelled part of a card or a step: a small caps label, a detail or Copy at its right, then its content.
export function Section({ label, detail, copy, children }: { label: React.ReactNode; detail?: React.ReactNode; copy?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-meta font-medium tracking-wide text-muted-foreground uppercase">
        <div className="flex items-center gap-2">{label}</div>
        {detail}
        {copy !== undefined && <CopyButton text={copy} />}
      </div>
      {children}
    </section>
  )
}

const block = "max-h-[60vh] overflow-auto rounded-lg bg-black/5 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words dark:bg-white/5"

// A step's image, fit to the width. Tapping it shows it at full size, panned with a finger (a Mac screenshot
// shrunk to a phone is unreadable); tapping again fits it back.
function ZoomImage({ src }: { src: string }) {
  const [zoomed, setZoomed] = useState(false)
  return (
    <div className={cn("w-fit max-w-full rounded-lg border", zoomed && "max-h-[70vh] overflow-auto overscroll-contain")}>
      <img
        src={src}
        alt=""
        onClick={() => setZoomed((z) => !z)}
        title={zoomed ? "Fit" : "Full size"}
        className={cn("block rounded-lg", zoomed ? "max-w-none cursor-zoom-out" : "max-w-full cursor-zoom-in")}
      />
    </div>
  )
}

// One tool call in full: a wide modal, stacked on Info.
function ToolModal({ id, onClose }: { id: string; onClose: () => void }) {
  const [call, setCall] = useState<ToolCall | "missing">()
  useEffect(() => {
    fetch(`/api/tool/${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? r.json() : "missing"))
      .then(setCall, () => setCall("missing"))
  }, [id])

  const args = call && call !== "missing" ? call.arguments : {}
  const { command, ...rest } = args
  const input = typeof command === "string" ? command : typeof args.code === "string" ? args.code : JSON.stringify(args, null, 2)
  const result = call && call !== "missing" ? call.result : undefined
  const output = result?.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n") ?? ""

  return (
    <Modal wide title={call && call !== "missing" ? call.name : "Step"} icon={<Terminal className="size-4" />} onClose={onClose} data-modal="step">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 pt-5 pb-10">
          {call === undefined && <Skeleton className="h-24 rounded-lg bg-black/5 dark:bg-white/5" />}
          {call === "missing" && <div className="text-sm text-muted-foreground">This step is no longer in the log.</div>}
          {call && call !== "missing" && (
            <>
              <Section label="Call" copy={input}>
                <pre className={block}>{input}</pre>
                {typeof command === "string" && Object.keys(rest).length > 0 && (
                  <pre className="font-mono text-meta text-muted-foreground">{JSON.stringify(rest)}</pre>
                )}
              </Section>
              <Section
                label={
                  <>
                    Result
                    {result ? (
                      <span className={cn("normal-case", result.isError ? "text-red-500" : "text-green-600 dark:text-green-500")}>
                        {result.isError ? "error" : "ok"}
                      </span>
                    ) : (
                      <span className="animate-pulse normal-case">running…</span>
                    )}
                    {result?.durationMs !== undefined && (
                      <span className="tabular-nums normal-case">{(result.durationMs / 1000).toFixed(result.durationMs < 10000 ? 2 : 1)}s</span>
                    )}
                  </>
                }
                copy={result ? output : undefined}
              >
                {result && (
                  <>
                    {output && <pre className={block}>{output}</pre>}
                    {result.content.map((c, i) => c.type === "image" && <ZoomImage key={i} src={c.src} />)}
                    {!output && !result.content.length && <div className="text-sm text-muted-foreground">No output.</div>}
                  </>
                )}
              </Section>
            </>
          )}
        </div>
    </Modal>
  )
}
