// The thread beside something in the nav shell: a Memory or Library file (components/nav/Doc), or the Library's shelf.
// Split lays it out as an artifact's view does: thread left, the thing right; on the phone the thing first and the
// thread one tap away (Tabs, both kept mounted). OwnerThread is ArtifactView's Thread (not exported from there, and
// outside this brief's files) for whichever thread is streamed (ArtifactCard's follow), plus what a file needs: open at
// its latest mention, and, when asked, a composer that starts with the file's path.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { Message } from "@/lib/chat-types"
import { Composer, draftKey, readDraft } from "@/components/Composer"
import { InfoHost } from "@/components/InfoModal"
import { NewMessagePill, Transcript, useTranscript } from "@/components/Transcript"
import { Replies } from "@/components/Message"
import { Sender } from "@/components/Prose"
import { useArtifacts } from "@/components/ArtifactCard"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useMobile } from "@/lib/mobile"
import { stripLibraryPrefix } from "@/lib/reading"
import { cn } from "@/lib/utils"

export function Split({ thread, label, children }: { thread: ReactNode; label: string; children: ReactNode }) {
  const mobile = useMobile()
  const [tab, setTab] = useState<"thread" | "doc">("doc")
  if (mobile)
    return (
      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="mx-auto my-1.5">
          <TabsTrigger value="thread" data-doc-tab="thread">
            Thread
          </TabsTrigger>
          <TabsTrigger value="doc" data-doc-tab="doc">
            {label}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="thread" forceMount className="min-h-0 flex-1 data-[state=inactive]:hidden">
          {thread}
        </TabsContent>
        <TabsContent value="doc" forceMount className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
          {children}
        </TabsContent>
      </Tabs>
    )
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-[min(34rem,38%)] min-w-80 flex-col border-r">{thread}</div>
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  )
}

// The ways a message may name a file: the path as written, without ~/, under its organ's root, or its distinctive stem.
const names = (path: string) => {
  const bare = path.replace(/^~\//, "")
  const rel = stripLibraryPrefix(path).replace(/^memory:/, "")
  const stem = rel.split("/").pop()!.replace(/\.[^.]+$/, "")
  return [path, bare, rel, ...(stem.length >= 12 ? [stem] : [])]
}

export function OwnerThread({ owner, path, prefill, lastId, head }: { owner: number; path?: string; prefill?: boolean; lastId?: number; head?: ReactNode }) {
  const { thread, list, rooms } = useArtifacts()
  const mobile = useMobile()
  const { messages, live, queue } = thread
  const t = useTranscript({ messages, live, queue })
  const input = useRef<HTMLTextAreaElement>(null)
  // A file's draft is its own (per file in this thread), started with its path when asked: once, before the Composer
  // below reads it, so whatever is typed survives a reload.
  const draft = path ? `${draftKey(owner)}.${path}` : draftKey(owner)
  useState(() => {
    if (!path || !prefill || readDraft(draft).text) return
    try {
      // eslint-disable-next-line no-restricted-properties -- a composer draft: unsent text stays on the device it was typed on
      localStorage.setItem(draft, JSON.stringify({ text: `${path} ` }))
    } catch {
      // storage off: the composer starts empty
    }
  })
  const [replying, setReplying] = useState<Message | undefined>(() => readDraft(draft).replyTo)
  const cancelReply = useCallback(() => setReplying(undefined), [])
  const [info, setInfo] = useState<{ id: number; steps?: boolean }>()
  const replies = useMemo(
    () => ({
      reply: (m: Message) => {
        setReplying(m)
        input.current?.focus()
      },
      info: (id: number, steps?: boolean) => setInfo({ id, steps }),
      jump: t.jump,
    }),
    [t.jump],
  )
  // Once the thread has come: to the latest mention (the newest message at or before the server's lastId, which may be
  // a step's entry rather than a message; else the last message naming the file). Without one it stays at the newest.
  const mention = useMemo(() => {
    if (lastId !== undefined) return [...messages].reverse().find((m) => m.id <= lastId)?.id
    if (!path) return undefined
    const ns = names(path)
    return [...messages].reverse().find((m) => ns.some((n) => m.text?.includes(n)))?.id
  }, [messages, path, lastId])
  const jumped = useRef(false)
  const jump = t.jump
  useEffect(() => {
    if (jumped.current || !messages.length) return
    jumped.current = true
    if (mention !== undefined) setTimeout(() => jump(mention), 120)
  }, [messages.length, mention, jump])
  const post = useCallback(
    (what: string, body?: object) =>
      fetch(`/api/artifacts/${owner}/${what}`, {
        method: "POST",
        ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
    [owner],
  )
  const onSend = useCallback((text: string, replyTo?: number, images?: string[]) => post("send", { text, replyTo, images }), [post])
  const onRetry = useCallback(() => void post("retry"), [post])
  const onStop = useCallback(() => void post("stop"), [post])
  const onSteer = useCallback((item: string | number) => void post("steer", { id: item }), [post])
  const sendHere = useCallback((text: string, via: "card") => post("send", { text, via }), [post])
  const who = (rooms.find((r) => r.id === owner) ?? list.find((i) => i.id === owner))?.title ?? `thread ${owner}`
  return (
    <Replies.Provider value={replies}>
      <Sender.Provider value={sendHere}>
        <div className="flex h-full min-h-0 flex-col" data-artifact-thread data-doc-thread={owner}>
          <div className="flex min-h-9 items-center border-b px-3 py-1 text-xs text-muted-foreground">{head ?? <span className="truncate">{who}'s thread</span>}</div>
          <div ref={t.main} onScroll={t.onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]">
            <div ref={t.content} className="flex flex-col gap-2 px-3 py-4">
              {!t.turns.length && !live.busy && !queue.length && <div className="py-8 text-center text-sm text-muted-foreground">Nothing here yet.</div>}
              <Transcript t={t} live={live} queue={queue} retry={onRetry} onSteer={onSteer} />
            </div>
          </div>
          <div className={cn("relative px-3 pb-3", mobile && "pb-[max(env(safe-area-inset-bottom),0.75rem)]")}>
            <NewMessagePill t={t} />
            <Composer input={input} busy={live.busy} replying={replying} onCancelReply={cancelReply} onSend={onSend} onStop={onStop} draft={draft} />
          </div>
        </div>
        <InfoHost target={info} turns={t.turns} onClose={() => setInfo(undefined)} />
      </Sender.Provider>
    </Replies.Provider>
  )
}
