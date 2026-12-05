// The modal stack (lib/modals), drawn bottom to top: each entry its system's modal, each one components/Modal.
// Every entry stays mounted under the ones above it, so closing the top returns to the one below as it was left.
// One exception: only the topmost artifact is drawn, since the view follows one artifact's thread at a time (a doc,
// which shows its organ's owner thread, counts as one).
import { lazy, Suspense, useEffect, useMemo } from "react"
import { CostModal } from "@/components/CostExplorer"
import type { MarkdownSetup } from "@/components/FileViewer"
import { MemoryModal } from "@/components/MemoryModal"
import { SecretsModal } from "@/components/SecretsModal"
import { ArtifactsNav } from "@/components/nav/ArtifactsNav"
import { navOn, threadOf, todoOwners, todoThreadOn } from "@/components/nav/flag"
import { refollow } from "@/components/ArtifactCard"
import { MemoryNav } from "@/components/nav/MemoryNav"
import { Lesson } from "@/components/teach/Host"
import { type Todo, TodoModal, TodoPin, TodosModal } from "@/components/TodoModal"
import { closeEntry, type Entry, LIBRARY, useModals } from "@/lib/modals"

const FileViewer = lazy(() => import("@/components/FileViewer"))
const SheetViewer = lazy(() => import("@/components/Sheet"))
const ArtifactView = lazy(() => import("@/components/ArtifactView"))
// The nav shell (flag nav, components/nav): the Library list and an opened file, lazy as the viewer is.
const LibraryNav = lazy(() => import("@/components/nav/LibraryNav"))
const Doc = lazy(() => import("@/components/nav/Doc"))
// A part of How Log works' pictures: one renderer for every part, with the parts' data.
const PartModal = lazy(() => import("@/components/teach/PartModal"))
const NodeSheet = lazy(() => import("@/components/explorer/NodeSheet"))
const Records = lazy(() => import("@/components/Records"))

// An artifact, a file beside its owner thread (#doc) or the shelf (flag nav): each shows the one streamed thread.
const isThread = (e: Entry) => threadOf(e.modal) !== undefined

type Props = { md: MarkdownSetup; todos: Todo[]; send: (text: string) => Promise<unknown>; jump: (id: number) => void }

export function ModalStack(props: Props) {
  const stack = useModals()
  // a todo opens in its owner's thread under the preview: keep the owners threadOf reads current
  useEffect(() => {
    if (!todoThreadOn) return
    todoOwners.clear()
    for (const t of props.todos) if (typeof t.owner === "number") todoOwners.set(t.id, t.owner)
    refollow()
  }, [props.todos])
  const artifact = [...stack].reverse().find((e) => isThread(e))?.key
  return <Layer stack={stack} i={0} artifact={artifact} {...props} />
}

// Each entry inside the boundary of the one below it, so a modal mounts only after every modal under it (some are
// lazy chunks): after a reload the stack comes back in order, the top one on top, and the top one takes Esc.
function Layer({ stack, i, artifact, ...props }: Props & { stack: Entry[]; i: number; artifact?: number }) {
  const e = stack[i]
  if (!e) return null
  return (
    <Suspense key={e.key} fallback={null}>
      {(!isThread(e) || e.key === artifact) && <One e={e} {...props} />}
      <Layer stack={stack} i={i + 1} artifact={artifact} {...props} />
    </Suspense>
  )
}

// A stable target: a new object each render would look like a new link to the viewer.
function FileModal({ path, line, md, onClose }: { path: string; line?: number; md: MarkdownSetup; onClose: () => void }) {
  const target = useMemo(() => ({ path, line }), [path, line])
  return <FileViewer target={target} md={md} onClose={onClose} />
}

function One({ e, md, todos, send, jump }: Props & { e: Entry }) {
  const close = () => closeEntry(e.key)
  const m = e.modal
  switch (m.kind) {
    case "sheet":
      return <SheetViewer target={{ cel: m.cel }} onClose={close} />
    case "file":
      if (m.owner) return <Doc owner={m.owner} path={m.path} md={md} jump={jump} onClose={close} />
      if (navOn && m.path === LIBRARY && !m.line) return <LibraryNav onClose={close} />
      return <FileModal path={m.path} line={m.line} md={md} onClose={close} />
    case "artifacts":
      return <ArtifactsNav onClose={close} />
    case "artifact":
      return <ArtifactView id={m.id} onClose={close} />
    case "todos":
      return <TodosModal todos={todos} onClose={close} />
    case "todo": {
      const owner = todoThreadOn ? todoOwners.get(m.id) : undefined
      if (owner) return <ArtifactView id={owner} onClose={close} pin={<TodoPin id={m.id} todos={todos} md={md} send={send} jump={jump} />} />
      return <TodoModal id={m.id} todos={todos} md={md} send={send} jump={jump} onClose={close} />
    }
    case "teach":
      return <Lesson topic={m.topic} onClose={close} />
    case "part":
      return <PartModal id={m.id} onClose={close} />
    case "explore":
      return <NodeSheet id={m.id} onClose={close} />
    case "q":
      return <Records name={m.name} day={m.day} args={m.args} onClose={close} />
    case "cost":
      return <CostModal span={m.span} onClose={close} />
    case "secrets":
      return <SecretsModal onClose={close} />
    case "memory":
      return navOn ? <MemoryNav md={md} send={send} onClose={close} /> : <MemoryModal md={md} send={send} onClose={close} />
  }
}
