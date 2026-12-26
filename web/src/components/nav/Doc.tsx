// A Memory or Library file opened from the nav shell (#doc/<owner>/<path>), the way an artifact opens: the document
// right, a thread left (components/nav/Thread), streamed like an artifact's (ArtifactCard's follow).
// - A memory topic ("memory:<topic>", a row of log.sqlite's memory table): beside the Memory thread, at the last message
//   that names it, the composer started with its name; the topic itself is MemoryTopic's view, with its Edit.
// - A Library item opens alone (FileViewer, full width; no thread forced beside his reading). Its
//   Threads button opens it here, beside a thread that mentions it (GET /api/mentions), at its latest mention, with a
//   picker of the other threads and their counts, and Hide thread to go back to reading alone. The main chat can't
//   stream beside (it is the view behind every modal), so in the picker it closes the modals and shows its latest
//   mention there.
// The right side is FileViewer as it is everywhere (the PDF reader, Original | Annotated, the place kept), drawn in
// this frame instead of its own modal.
import { useEffect, useMemo, useState } from "react"
import { Check, ChevronDown } from "lucide-react"
import { useArtifactCatalog, rootOf } from "@/components/ArtifactCard"
import FileViewer, { type MarkdownSetup } from "@/components/FileViewer"
import { TopicView, topicOf } from "@/components/MemoryTopic"
import { Modal, type ModalProps } from "@/components/Modal"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { closeAll, replaceTop } from "@/lib/modals"
import { OWNER } from "@/components/nav/flag"
import { OwnerThread, Split } from "@/components/nav/Thread"

import { readable } from "@/lib/reading"
import { type Mention, mentionsOf } from "@/lib/mentions"
export { type Mention, mentionsOf }

const isLibrary = (path: string) => readable(path)

export default function Doc({ owner, path, md, jump, onClose }: { owner: number; path: string; md: MarkdownSetup; jump: (id: number) => void; onClose: () => void }) {
  const target = useMemo(() => ({ path }), [path])
  const topic = topicOf(path)
  const Frame = useMemo(() => {
    const DocFrame = ({ children, ...p }: ModalProps) => (
      <Modal {...p} data-modal="doc" data-doc={path}>
        <Split label="Document" thread={isLibrary(path) ? <LibraryThread owner={owner} path={path} jump={jump} /> : <OwnerThread owner={owner} path={path} prefill />}>
          {children}
        </Split>
      </Modal>
    )
    return DocFrame
  }, [owner, path, jump])
  if (topic)
    return (
      <Frame wide title={topic} sub="memory topic" onClose={onClose}>
        <div data-scroll className="relative min-h-0 flex-1 overflow-auto overscroll-contain">
          <TopicView topic={topic} md={md} />
        </div>
      </Frame>
    )
  return <FileViewer target={target} md={md} onClose={onClose} Frame={Frame} threads={false} />
}

function LibraryThread({ owner, path, jump }: { owner: number; path: string; jump: (id: number) => void }) {
  const { rooms } = useArtifactCatalog()
  const root = rootOf(rooms)
  const [ms, setMs] = useState<Mention[] | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setMs(undefined)
    mentionsOf(path).then((m) => live && setMs(m), () => live && setMs(null))
    return () => {
      live = false
    }
  }, [path, attempt])
  if (ms === null) return <Button variant="ghost" className="m-auto" onClick={() => setAttempt((n) => n + 1)}>Couldn’t load threads. Retry</Button>
  if (!ms) return <div className="m-auto text-sm text-muted-foreground">Loading…</div>
  const here = ms.find((m) => m.thread === owner)
  const pick = (m: Mention) => {
    if (m.thread === owner) return
    if (m.thread === root) {
      closeAll()
      setTimeout(() => jump(m.lastId), 300)
      return
    }
    replaceTop({ kind: "file", path, owner: m.thread })
  }
  const total = ms.reduce((n, m) => n + m.count, 0)
  // The picker: a DropdownMenu, since the stock Select isn't installed here (adding it is a components/ui file outside
  // this brief's files); it lists every thread that mentions the item, with its count.
  const head = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="-ml-2 h-7 max-w-full gap-1 px-2 text-xs font-normal text-muted-foreground" data-mention-picker>
          <span className="truncate">
            {here ? `${here.title} · ${here.count} ${here.count === 1 ? "mention" : "mentions"}` : ms.length ? "Library thread · no mentions here" : "Library thread · nothing mentions this yet"}
          </span>
          <ChevronDown className="size-3.5 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          {ms.length ? `Mentioned ${total} times in ${ms.length} ${ms.length === 1 ? "thread" : "threads"}` : "No thread mentions it"}
        </DropdownMenuLabel>
        {ms.map((m) => (
          <DropdownMenuItem key={m.thread} onSelect={() => pick(m)} data-mention-thread={m.thread}>
            <Check className={m.thread === owner ? "" : "invisible"} />
            <span className="truncate">{m.thread === root ? "Main chat" : m.title}</span>
            <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums">{m.count}</span>
          </DropdownMenuItem>
        ))}
        {!ms.some((m) => m.thread === OWNER.library) && (
          <DropdownMenuItem onSelect={() => owner !== OWNER.library && replaceTop({ kind: "file", path, owner: OWNER.library })} data-mention-thread={OWNER.library}>
            <Check className={owner === OWNER.library ? "" : "invisible"} />
            <span className="truncate">Library</span>
            <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums">0</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => replaceTop({ kind: "file", path })} data-hide-thread>
          Hide thread
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return <OwnerThread key={owner} owner={owner} path={path} prefill={!ms.length} lastId={here?.lastId} head={head} />
}
