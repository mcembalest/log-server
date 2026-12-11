// Artifacts in the nav shell: the list exactly as it is (RoomTree: the main chat's tiles, rooms as folds,
// the Archive last, ⋯ Rename and Delete, the hover preview), inside the shared frame. A search lists hits as the shell's
// rows, each with where it lives; the preview and the open (thread left, editor right) are the artifact's own.
import { useMemo, useState } from "react"
import { Folder } from "lucide-react"
import { PreviewTrigger } from "@/components/ArtifactPreview"
import { homePath, MemberOrder, openArtifact, rootOf, RoomTree, typeIcon, useArtifacts, type Member } from "@/components/ArtifactCard"
import { CostAlert } from "@/components/CostAlert"
import { costIn, useThreadCosts } from "@/lib/threadCost"
import { matches, NavRow, NavShell, NoHits, useSort } from "@/components/nav/Shell"

const SORTS = { recent: "Recent", name: "Name", cost: "Cost" }

export function ArtifactsNav({ onClose }: { onClose: () => void }) {
  const { list, rooms } = useArtifacts()
  const [q, setQ] = useState("")
  const [sort, setSort] = useSort<keyof typeof SORTS>("artifacts", SORTS, "recent")
  // Cost: this week's figure (/api/cost/items, a room summing its members), the highest first.
  const week = useThreadCosts().week
  const order = useMemo(() => {
    if (sort === "name") return (a: Member, b: Member) => a.item.title.localeCompare(b.item.title)
    if (sort === "cost") return (a: Member, b: Member) => costIn(b.item.id, week, list, rooms) - costIn(a.item.id, week, list, rooms) || b.item.updatedAt - a.item.updatedAt
    return null
  }, [sort, week, list, rooms])
  const n = list.length
  const r = rooms.filter((x) => x.home != null).length
  return (
    <NavShell
      organ="artifacts"
      sub={`${n} ${n === 1 ? "artifact" : "artifacts"} · ${r} ${r === 1 ? "room" : "rooms"}`}
      lesson="artifacts"
      q={q}
      setQ={setQ}
      placeholder="Search artifacts and rooms"
      sorts={SORTS}
      sort={sort}
      setSort={setSort}
      onClose={onClose}
    >
      <div className="p-2 @3xl/nav:px-5 @3xl/nav:py-4">
        <MemberOrder.Provider value={order}>{q.trim() ? <Hits q={q} order={order} /> : <RoomTree room={rootOf(rooms)} label="Main chat" empty="No artifacts yet. Ask log for a page, a diagram or a document, or open a file as one." />}</MemberOrder.Provider>
      </div>
    </NavShell>
  )
}

function Hits({ q, order }: { q: string; order: ((a: Member, b: Member) => number) | null }) {
  const { list, rooms } = useArtifacts()
  const week = useThreadCosts().week
  // Where it lives, as its rooms (Log › Workers); the main chat when it lives there.
  const where = (id: number) => homePath(rooms, list, id).filter((x) => x.home != null).map((x) => x.title).join(" › ") || "Main chat"
  const hits: Member[] = [
    ...rooms.filter((x) => x.home != null && matches(q, `${x.title} ${where(x.id)}`)).map((item) => ({ kind: "room" as const, item })),
    ...list.filter((x) => matches(q, `${x.title} ${x.type} ${x.path ?? ""} ${where(x.id)}`)).map((item) => ({ kind: "artifact" as const, item })),
  ].sort(order ?? ((a, b) => b.item.updatedAt - a.item.updatedAt))
  if (!hits.length) return <NoHits q={q} />
  return (
    <div className="flex flex-col" data-nav-hits>
      {hits.map((m) => {
        const Icon = m.kind === "room" ? Folder : typeIcon(m.item.type)
        const file = m.kind === "artifact" ? m.item.path?.replace(/^\/Users\/[^/]+/, "~") : undefined
        const cost = costIn(m.item.id, week, list, rooms)
        return (
          <NavRow
            key={`${m.kind}:${m.item.id}`}
            icon={<Icon />}
            title={m.item.title}
            meta={file ? `${where(m.item.id)} · ${file}` : where(m.item.id)}
            alert={<CostAlert cost={cost} item={{ kind: m.kind, id: m.item.id }} />}
            onOpen={() => openArtifact(m.item.id)}
            wrap={(row) => <PreviewTrigger m={m}>{row}</PreviewTrigger>}
            data-artifact-item={m.item.id}
          />
        )
      })}
    </div>
  )
}
