// Artifacts in log's view (server: artifacts.ts): the store (fed by log's event stream), the chat's cards, and the
// Artifacts system's list (its top-bar icon, #artifacts). An artifact opens as a modal at #artifact/<id>
// (lib/modals; components/ArtifactView: its thread beside it). A room opens the same way (its thread beside its
// members): rooms are folders, the main chat the outermost one, and the list shows the whole tree as tiles.
import { useMobile } from "@/lib/mobile"
import { clothesEvent, type Outfit } from "@/components/Clothes"
import { createContext, useContext, useState, useSyncExternalStore } from "react"
import { ChevronRight, Code2, Ellipsis, FileCode2, FileText, FolderInput, FolderPlus, Image, MessageSquareShare, PanelsTopLeft, Pencil, Trash2 } from "lucide-react"
import { ARTIFACT_META, ArtifactIcon, FormatTag, IconBox, RoomIcon } from "@/components/FileIcon"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Item } from "@/components/ui/item"
import { PreviewTrigger } from "@/components/ArtifactPreview"
import { CostAlert } from "@/components/CostAlert"
import { costIn, useThreadCosts } from "@/lib/threadCost"
import { closeModal, modals, onModals, openModal } from "@/lib/modals"
import { threadOf } from "@/components/nav/flag"
import { useFold } from "@/lib/fold"
import { viewId } from "@/lib/push"
import { cn } from "@/lib/utils"
import type { Message, Queued, Tool } from "@/lib/chat-types"

export type ArtifactType = "react" | "html" | "markdown" | "svg" | "code"
// home: the room it lives in, which owns it.
type Placed = { home?: number | null }
export type ArtifactItem = Placed & { id: number; title: string; type: ArtifactType; version: number; call?: string; updatedAt: number; path?: string; readOnly?: boolean }
export type RoomItem = Placed & { id: number; title: string; call?: string; updatedAt: number }
export type ArtifactVersion = { n: number; at: number; message?: string; by?: number | string; who?: string }
export type ArtifactMeta = { id: number; title: string; type: ArtifactType; language?: string; version: number; versions: ArtifactVersion[]; path?: string; readOnly?: boolean }
export type PendingMail = {
  id: string
  bbId: number | null
  by: string
  from: number | null
  kind: string | null
  at: number
  text: string
  refs: { ref: string; ok: boolean; why: string }[]
  plugged: boolean
}
// queue: what was sent while the thread was busy, waiting to be placed.
// pendingMail: deferred inter-thread mail sitting in log_state('mail') until the thread's next wake.
export type ThreadState = {
  messages: Message[]
  more?: boolean
  live: { busy: boolean; text: string; thinking?: string }
  queue: Queued[]
  pendingMail: PendingMail[]
  artifact?: ArtifactMeta
  missing?: boolean
}

type CatalogState = { list: ArtifactItem[]; rooms: RoomItem[]; open?: number }
type MetaState = { artifact?: ArtifactMeta; missing?: boolean }
type State = CatalogState & { thread: ThreadState }
const empty = (): ThreadState => ({ messages: [], live: { busy: false, text: "" }, queue: [], pendingMail: [] })
let catalog: CatalogState = { list: [], rooms: [] }
let meta: MetaState = {}
let thread: ThreadState = empty()
let state: State = { ...catalog, thread }
const allListeners = new Set<() => void>()
const catalogListeners = new Set<() => void>()
const metaListeners = new Set<() => void>()
const threadListeners = new Set<() => void>()
const syncCombined = () => {
  state = { ...catalog, thread }
}
const notify = (set: Set<() => void>) => set.forEach((l) => l())
const setCatalog = (next: Partial<CatalogState>) => {
  catalog = { ...catalog, ...next }
  syncCombined()
  notify(catalogListeners)
  notify(allListeners)
}
const WARM_MAX = 20
const warmCache = new Map<number, ThreadState>()
const saveWarm = (id: number | undefined, t: ThreadState) => {
  if (id == null || (!t.messages.length && !t.artifact && !t.pendingMail.length)) return
  warmCache.delete(id)
  warmCache.set(id, t)
  if (warmCache.size > WARM_MAX) {
    const oldest = warmCache.keys().next().value
    if (oldest !== undefined) warmCache.delete(oldest)
  }
}

const setThread = (fn: (t: ThreadState) => ThreadState) => {
  const prev = thread
  thread = fn(prev)
  saveWarm(catalog.open, thread)
  const metaChanged = prev.artifact !== thread.artifact || prev.missing !== thread.missing
  if (metaChanged) meta = { artifact: thread.artifact, missing: thread.missing }
  syncCombined()
  notify(threadListeners)
  if (metaChanged) notify(metaListeners)
  notify(allListeners)
}
const sub = (set: Set<() => void>) => (l: () => void) => {
  set.add(l)
  return () => set.delete(l)
}
const subAll = sub(allListeners)
const subCatalog = sub(catalogListeners)
const subMeta = sub(metaListeners)
const subThread = sub(threadListeners)
export const useArtifacts = () => useSyncExternalStore(subAll, () => state)
export const useArtifactCatalog = () => useSyncExternalStore(subCatalog, () => catalog)
export const useRootRoomId = () => useSyncExternalStore(subCatalog, () => catalog.rooms.find((r) => r.home == null)?.id)
export const useArtifactMeta = () => useSyncExternalStore(subMeta, () => meta)
export const useArtifactThread = () => useSyncExternalStore(subThread, () => thread)

// Artifact events come on log's own events stream (App's useLog hands them here), one stream per tab. The server
// keys what this view has open by its view id; each list event says what it thinks is open, and a stream that
// reconnected (and forgot) is told again.
type ArtifactEvent =
  | { type: "artifact:list"; artifacts: ArtifactItem[]; rooms?: RoomItem[]; open: number | null }
  | { type: "artifact:reset"; id: number; messages: Message[]; more?: boolean; busy: boolean; text?: string; thinking?: string; queue?: Queued[]; pendingMail?: PendingMail[] }
  | { type: "artifact:queue"; id: number; queue: Queued[] }
  | { type: "artifact:mail"; id: number; pendingMail: PendingMail[] }
  | { type: "artifact:message"; id: number; message: Message }
  | { type: "artifact:live"; id: number; busy: boolean; text: string; thinking?: string }
  | { type: "artifact:meta"; id: number; artifact: ArtifactMeta }
  | { type: "artifact:missing"; id: number }
  | { type: "artifact:clothes"; thread: number; clothes: Outfit }
let tellTimer: number | undefined
let pendingOpenId: number | null | undefined = undefined
let lastTellAt = 0
const sendOpen = (id: number | undefined) => {
  const want = id ?? null
  pendingOpenId = want
  lastTellAt = Date.now()
  fetch("/api/artifacts/open", {
    method: "POST",
    body: JSON.stringify({ view: viewId, id: want }),
    headers: { "content-type": "application/json" },
  })
    .catch(() => {})
    .finally(() => {
      if (pendingOpenId === want) pendingOpenId = undefined
    })
}
const tell = (coalesce = false) => {
  clearTimeout(tellTimer)
  tellTimer = undefined
  const target = state.open
  if (coalesce && Date.now() - lastTellAt < 45) {
    tellTimer = window.setTimeout(() => {
      tellTimer = undefined
      sendOpen(state.open)
    }, 45)
    return
  }
  sendOpen(target)
}
export function artifactEvent(ev: ArtifactEvent) {
  if (ev.type === "artifact:clothes") return clothesEvent(ev)
  if (ev.type === "artifact:list") {
    setCatalog({ list: ev.artifacts, rooms: ev.rooms ?? [] })
    const want = state.open ?? null
    if ((ev.open ?? null) !== want && !tellTimer && pendingOpenId !== want) tell()
    return
  }
  if (ev.id !== state.open) return
  if (ev.type === "artifact:reset")
    setThread((t) => ({ ...t, messages: ev.messages, more: ev.more, live: { busy: ev.busy, text: ev.text ?? "", thinking: ev.thinking }, queue: ev.queue ?? [], pendingMail: ev.pendingMail ?? [], missing: false }))
  else if (ev.type === "artifact:queue") setThread((t) => ({ ...t, queue: ev.queue }))
  else if (ev.type === "artifact:mail") setThread((t) => ({ ...t, pendingMail: ev.pendingMail }))
  else if (ev.type === "artifact:message")
    setThread((t) => ({ ...t, messages: [...t.messages, ev.message], live: ev.message.role === "assistant" ? { ...t.live, text: "", thinking: "" } : t.live }))
  else if (ev.type === "artifact:live") setThread((t) => ({ ...t, live: { busy: ev.busy, text: ev.text, thinking: ev.thinking } }))
  else if (ev.type === "artifact:meta") setThread((t) => ({ ...t, artifact: ev.artifact }))
  else if (ev.type === "artifact:missing") setThread((t) => ({ ...t, missing: true }))
}

// Inline selection inside Topos · Files: drives the live pi-durable stream whenever no standalone artifact/doc/todo
// modal is stacked above it. Switching restores any warm-cached snapshot synchronously while SSE refreshes live.
let inlineOpen: number | undefined
export function setInlineArtifact(id: number | undefined) {
  if (inlineOpen === id) return
  inlineOpen = id
  follow(true)
}

// The open artifact is the topmost one on the modal stack (or the inline selection in Topos · Files); the server is
// told, and streams its thread. A doc (Memory/Library file in the nav shell) streams its organ's owner thread.
const follow = (coalesce = false) => {
  const top = [...modals()].reverse().find((e) => threadOf(e.modal) !== undefined)?.modal
  const open = (top && threadOf(top)) ?? inlineOpen
  if (open === state.open) return
  saveWarm(state.open, thread)
  catalog = { ...catalog, open }
  const warm = open !== undefined ? warmCache.get(open) : undefined
  thread = warm ? { ...warm } : empty()
  meta = warm ? { artifact: warm.artifact, missing: warm.missing } : {}
  syncCombined()
  notify(catalogListeners)
  notify(metaListeners)
  notify(threadListeners)
  notify(allListeners)
  tell(coalesce)
}
onModals(() => follow(false))
follow()
// Something threadOf reads changed (a todo's owner arrived): follow again.
export const refollow = () => follow(false)
export const openArtifact = (id: number) => openModal({ kind: "artifact", id })
export async function earlierArtifact(id: number, all?: boolean) {
  const first = state.thread.messages[0]?.id
  if (!first || state.open !== id) return
  const r = await fetch(`/api/artifacts/${id}/messages?before=${first}${all ? "&turns=all" : ""}`)
  if (!r.ok) return
  const d = (await r.json()) as { messages: Message[]; more?: boolean }
  if (state.open !== id) return
  setThread((t) => {
    const have = new Set(t.messages.map((m) => m.id))
    const add = d.messages.filter((m) => !have.has(m.id))
    return { ...t, messages: [...add, ...t.messages], more: d.more }
  })
}
// ---- Rooms ----
// The main chat is the room with no home. A member is homed in a room.
export type Member = { kind: "room"; item: RoomItem } | { kind: "artifact"; item: ArtifactItem }
export const rootOf = (rooms: RoomItem[]) => rooms.find((r) => r.home == null)?.id
export const isRoom = (rooms: RoomItem[], id: number) => rooms.some((r) => r.id === id && r.home != null)
export const membersOf = (list: ArtifactItem[], rooms: RoomItem[], room: number | undefined): Member[] => {
  const root = rootOf(rooms)
  // Before rooms (an older server): everything is in the main chat.
  const here = (x: Placed) => (x.home ?? root) === room
  const byNew = <T extends { updatedAt: number }>(a: T, b: T) => b.updatedAt - a.updatedAt
  const rs = rooms.filter((r) => r.home != null)
  return [
    ...rs.filter(here).sort(byNew).map((item) => ({ kind: "room" as const, item })),
    ...list.filter(here).sort(byNew).map((item) => ({ kind: "artifact" as const, item })),
  ]
}
// The rooms from the main chat down to id's home (not id itself).
export const homePath = (rooms: RoomItem[], list: ArtifactItem[], id: number): RoomItem[] => {
  const out: RoomItem[] = []
  let at = (rooms.find((r) => r.id === id) ?? list.find((i) => i.id === id))?.home
  while (at != null && out.length < 64) {
    const r = rooms.find((x) => x.id === at)
    if (!r) break
    out.unshift(r)
    at = r.home
  }
  return out
}
// A row for a member, in the list and in a room: a folder for a room, the type's icon for an artifact.
export function MemberRow({ m, rooms, list, compact }: { m: Member; rooms: RoomItem[]; list: ArtifactItem[]; compact?: boolean }) {
  const count = m.kind === "room" ? membersOf(list, rooms, m.item.id).length : 0
  const sub = m.kind === "room" ? `room · ${count} ${count === 1 ? "item" : "items"}` : `${m.item.type} · v${m.item.version}`
  const tone = m.kind === "room" ? (m.item.title === "Archive" ? "slate" : "sky") : (ARTIFACT_META[m.item.type]?.tone ?? "slate")
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3" data-member={m.item.id}>
      {compact ? (
        <span className="flex shrink-0 items-center justify-center">
          {m.kind === "room" ? <RoomIcon archive={m.item.title === "Archive"} /> : <ArtifactIcon type={m.item.type} />}
        </span>
      ) : (
        <IconBox tone={tone} size="md" file={m.kind === "artifact" && !!m.item.path}>
          {m.kind === "room" ? <RoomIcon archive={m.item.title === "Archive"} /> : <ArtifactIcon type={m.item.type} />}
        </IconBox>
      )}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 truncate text-sm font-medium">
          <span className="truncate">{m.item.title}</span>
          {!compact && m.kind === "artifact" && <FormatTag label={ARTIFACT_META[m.item.type]?.tag ?? m.item.type} tone={tone} />}
        </span>
        {!compact && (
          <span className="block truncate text-xs text-muted-foreground">
            {sub}
          </span>
        )}
      </span>
    </span>
  )
}

// Back to the main chat from any depth (a breadcrumb's first step): every artifact and room on top closes.
export const closeAll = () => {
  const stack = modals()
  let n = 0
  while (n < stack.length && stack[stack.length - 1 - n].modal.kind === "artifact") n++
  closeModal(n)
}

export const typeIcon = (type: ArtifactType) =>
  type === "react" ? PanelsTopLeft : type === "html" ? FileCode2 : type === "svg" ? Image : type === "markdown" ? FileText : Code2

// The card in the chat: one per artifact a message created or changed (create, update, room), with its title, type
// and newest version. Not in the artifact's own thread, where the artifact is already beside it. A tell is not a
// change: it shows as a quiet line, "Told <thread>: <what was said>", tap → that thread. Other actions (move,
// delete, read) show only as their step.
const CHANGES = new Set(["create", "update", "room"])
// later: the tools of the turn's later messages. An artifact changed again later in the turn gets its one card there,
// showing the newest version (not one card per update).
export function ArtifactCards({ tools, later }: { tools?: Tool[]; later?: Tool[] }) {
  const { list, rooms, open } = useArtifactCatalog()
  const seen = new Set<number>()
  for (const t of later ?? []) {
    const a = t.artifact
    if (!a || !CHANGES.has(a.action ?? "")) continue
    const hit = [...rooms, ...list].find((i) => (a.id !== undefined ? String(i.id) === String(a.id) : i.call === a.call))
    if (hit) seen.add(hit.id)
  }
  const tells = (tools ?? []).flatMap((t) => {
    const a = t.artifact
    if (a?.action !== "tell" || a.id === undefined) return []
    const raw = String(a.id).trim()
    const num = /^\d+$/.test(raw) ? Number(raw) : NaN
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "")
    const q = raw.toLowerCase()
    const qn = norm(raw)
    const hit = Number.isFinite(num)
      ? rooms.find((r) => r.id === num) ?? list.find((i) => i.id === num)
      : rooms.find((r) => r.title.toLowerCase() === q || norm(r.title) === qn) ??
        list.find((i) => i.title.toLowerCase() === q || norm(i.title) === qn) ??
        rooms.find((r) => r.title.toLowerCase().startsWith(q) || (qn && norm(r.title).startsWith(qn))) ??
        list.find((i) => i.title.toLowerCase().startsWith(q) || (qn && norm(i.title).startsWith(qn))) ??
        rooms.find((r) => r.title.toLowerCase().includes(q)) ??
        list.find((i) => i.title.toLowerCase().includes(q))
    const id = hit ? hit.id : Number.isFinite(num) ? num : (rootOf(rooms) ?? 0)
    const title = id === rootOf(rooms) && (Number.isFinite(num) || q === "main" || q === "main chat") ? "Main chat" : hit?.title ?? (Number.isFinite(num) ? `thread ${num}` : raw)
    return [{ key: t.id ?? a.call, id, title, text: a.text }]
  })
  const items = (tools ?? []).flatMap((t): Member[] => {
    const a = t.artifact
    if (!a || !CHANGES.has(a.action ?? "")) return []
    const match = (i: { id: number; call?: string }) => (a.id !== undefined ? String(i.id) === String(a.id) : i.call === a.call)
    const room = rooms.find((r) => r.home != null && match(r))
    const item = room ? undefined : list.find(match)
    const m: Member | undefined = room ? { kind: "room", item: room } : item && { kind: "artifact", item }
    if (!m || m.item.id === open || seen.has(m.item.id)) return []
    seen.add(m.item.id)
    return [m]
  })
  // A thread named by id as a member (for its preview); the main chat has none.
  const memberOf = (id: number): Member | undefined => {
    const room = rooms.find((r) => r.id === id && r.home != null)
    const item = room ? undefined : list.find((i) => i.id === id)
    return room ? { kind: "room", item: room } : item && { kind: "artifact", item }
  }
  if (!items.length && !tells.length) return null
  return (
    <div className="flex flex-col gap-1.5 py-1">
      {tells.map((t) => (
        <PreviewTrigger key={t.key} m={memberOf(t.id)}>
          <button
            data-artifact-tell={t.id}
            data-use="Open thread"
            onClick={() => (t.id === rootOf(rooms) ? closeAll() : openArtifact(t.id))}
            className="flex max-w-sm items-baseline gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
          >
            <MessageSquareShare className="size-3.5 shrink-0 translate-y-0.5" />
            <span className="min-w-0">
              Told <span className="font-medium">{t.title}</span>
              {t.text && <span className="line-clamp-2">“{t.text}”</span>}
            </span>
          </button>
        </PreviewTrigger>
      ))}
      {items.map((m) => (
        <PreviewTrigger key={m.item.id} m={m}>
          <Item asChild className="max-w-sm flex-nowrap gap-3 rounded-xl border bg-card px-3 py-2.5 text-[length:inherit] leading-[inherit] shadow-xs hover:bg-muted/60 active:bg-muted">
          <button
            data-artifact-card={m.item.id}
            onClick={() => openArtifact(m.item.id)}
            className="text-left"
          >
            <MemberRow m={m} rooms={rooms} list={list} />
          </button>
          </Item>
        </PreviewTrigger>
      ))}
    </div>
  )
}

// A member as a tile, wherever a room's members are drawn (the Artifacts list, a room's panel): the type's icon (a
// folder for a room; a sheet with a folded corner when it is a file), the title under it in two lines. Tap → open it on top.
export function MemberTile({ m }: { m: Member }) {
  const ask = useContext(Ask)
  const tile = <Tile m={m} />
  if (!ask) return tile
  return (
    <div className="group/tile relative flex min-w-0 flex-col">
      {tile}
      <MoreMenu m={m} ask={ask} className="absolute top-0.5 right-0.5" />
    </div>
  )
}

function Tile({ m }: { m: Member }) {
  const { list, rooms } = useArtifactCatalog()
  const cost = costIn(m.item.id, useThreadCosts().week, list, rooms)
  const file = m.kind === "artifact" ? m.item.path : undefined
  const tone = m.kind === "room" ? (m.item.title === "Archive" ? "slate" : "sky") : (ARTIFACT_META[m.item.type]?.tone ?? "slate")
  const tag = m.kind === "artifact" ? ARTIFACT_META[m.item.type]?.tag : undefined
  const hint = [m.kind === "room" ? "room" : `${m.item.type} · v${m.item.version}`, file].filter(Boolean).join(" · ")
  return (
    <PreviewTrigger m={m}>
      <button
        onClick={() => openArtifact(m.item.id)}
        aria-label={`${m.item.title} (${hint})`}
        data-artifact-item={m.item.id}
        data-member={m.item.id}
        className={cn(
          "group/icon flex min-w-0 cursor-pointer flex-col items-center gap-1.5 rounded-xl px-1.5 pt-2.5 pb-2 text-center transition-all duration-100 hover:bg-muted/80 hover:ring-1 hover:ring-border/70 active:bg-muted",
        )}
      >
        <IconBox tone={tone} size="lg" file={!!file} className="group-hover/icon:scale-[1.03] transition-transform duration-100">
          {m.kind === "room" ? <RoomIcon archive={m.item.title === "Archive"} className="size-5.5" /> : <ArtifactIcon type={m.item.type} className="size-5.5" />}
          {tag && (
            <span className="pointer-events-none absolute right-0.5 bottom-0.5 rounded bg-background/85 px-1 py-[0.5px] font-mono text-[8px] font-semibold tracking-wider text-foreground/75 uppercase backdrop-blur-[1px]">
              {tag}
            </span>
          )}
        </IconBox>
        <span className="line-clamp-2 w-full text-xs leading-snug break-words text-foreground/90 group-hover/icon:text-foreground">{m.item.title}</span>
        <CostAlert cost={cost} item={{ kind: m.kind, id: m.item.id }} />
      </button>
    </PreviewTrigger>
  )
}

export function TileGrid({ members }: { members: Member[] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(5.25rem,1fr))] gap-1" data-tiles>
      {members.map((m) => (
        <MemberTile key={m.item.id} m={m} />
      ))}
    </div>
  )
}

// ---- Rename and Delete (the Artifacts list only) ----
// Each artifact tile and room title in the list has a ⋯ menu: Rename (a Dialog with the title in an Input) and Delete
// (confirmed in an AlertDialog). Both go to /api/rooms as the user. Delete takes the thing off the list (server: deleteIn);
// its document, versions and thread stay in the durable history, and a room's members move up to its home. The list
// updates from the artifacts event stream.
export type Act = { m: Member; what: "rename" | "delete" | "room" | "move" }
const Ask = createContext<((a: Act) => void) | null>(null)
// The nav shell's Sort (flag nav, components/nav/ArtifactsNav): one order for every room's tiles and sub-rooms. None: newest
// first, as always.
export const MemberOrder = createContext<((a: Member, b: Member) => number) | null>(null)
const useOrdered = (ms: Member[]) => {
  const order = useContext(MemberOrder)
  return order ? [...ms].sort(order) : ms
}
const post = async (body: object) => {
  const r = await fetch("/api/rooms", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  if (!r.ok && r.status !== 404) throw new Error((await r.text()) || `HTTP ${r.status}`)
}

// ⋯ beside a tile or a room's title: shown on hover or focus where there is a pointer, always on touch.
export function MoreMenu({ m, ask, className }: { m: Member; ask: (a: Act) => void; className?: string }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`More for ${m.item.title}`}
          title="More"
          data-member-more={m.item.id}
          className={cn(
            "shrink-0 rounded-full text-muted-foreground opacity-0 group-hover/tile:opacity-100 group-hover/room:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:size-8 [@media(hover:none)]:opacity-100",
            className,
          )}
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem onSelect={() => ask({ m, what: "rename" })} data-member-rename={m.item.id}>
          <Pencil />
          Rename
        </DropdownMenuItem>
        {m.kind === "room" && (
          <DropdownMenuItem onSelect={() => ask({ m, what: "room" })} data-member-newroom={m.item.id}>
            <FolderPlus />
            New room here
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => ask({ m, what: "move" })} data-member-move={m.item.id}>
          <FolderInput />
          Move to…
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => ask({ m, what: "delete" })} data-member-delete={m.item.id}>
          <Trash2 />
          Delete{m.kind === "room" ? " room" : ""}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function DeleteDialog({ m, onDone }: { m: Member | null; onDone: () => void }) {
  const { rooms } = useArtifactCatalog()
  const [busy, setBusy] = useState(false)
  const homeRoom = m && rooms.find((r) => r.id === m.item.home)
  const home = !homeRoom || homeRoom.home == null ? "the main chat" : homeRoom.title
  const del = async () => {
    if (!m) return
    setBusy(true)
    try {
      await post({ action: "delete", id: m.item.id })
      onDone()
    } catch (e) {
      toast.error(`Couldn't delete ${m.item.title}`, { description: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <AlertDialog open={!!m} onOpenChange={(o) => !o && !busy && onDone()}>
      <AlertDialogContent data-delete-dialog={m?.item.id}>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">{m && `Delete ${m.kind === "room" ? "room " : ""}“${m.item.title}”?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {m?.kind === "room"
              ? `It leaves the list, but its thread stays in the history. Its members move up to ${home}.`
              : "It leaves the list, but its document, versions and thread stay in the history."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} data-delete-cancel>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            data-delete-confirm
            onClick={(e) => {
              e.preventDefault()
              del()
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function RenameDialog({ m, onDone }: { m: Member | null; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const save = async (title: string) => {
    if (!m) return
    if (!title.trim() || title.trim() === m.item.title) return onDone()
    setBusy(true)
    try {
      await post({ action: "rename", id: m.item.id, title: title.trim() })
      onDone()
    } catch (e) {
      toast.error(`Couldn't rename ${m.item.title}`, { description: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={!!m} onOpenChange={(o) => !o && !busy && onDone()}>
      <DialogContent data-rename-dialog={m?.item.id}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            save(String(new FormData(e.currentTarget).get("title") ?? ""))
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename {m?.kind === "room" ? "room" : "artifact"}</DialogTitle>
          </DialogHeader>
          <Input key={m?.item.id} name="title" defaultValue={m?.item.title} autoFocus onFocus={(e) => e.currentTarget.select()} disabled={busy} aria-label="Title" />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onDone}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ---- New room here and Move to… (the nav shell, flag nav; rooms-fs folded in) ----
// Both go through POST /api/rooms as Rename and Delete do, with no server change: {action: "room", title, room} and
// {action: "move", id, room}. A refusal (the server's 400 text) shows in the dialog.
function NewRoomDialog({ m, onDone }: { m: Member | null; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const make = async (title: string) => {
    if (!m || !title.trim()) return
    setBusy(true)
    setError("")
    try {
      await post({ action: "room", title: title.trim(), room: m.item.id })
      onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={!!m} onOpenChange={(o) => !o && !busy && (setError(""), onDone())}>
      <DialogContent data-newroom-dialog={m?.item.id}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            make(String(new FormData(e.currentTarget).get("title") ?? ""))
          }}
        >
          <DialogHeader>
            <DialogTitle className="break-words">New room in {m?.item.title}</DialogTitle>
          </DialogHeader>
          <Input key={m?.item.id} name="title" autoFocus placeholder="Title" disabled={busy} aria-label="Title" />
          {error && <p className="text-note text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onDone}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-newroom-make>
              Make room
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// The room tree to move into, the main chat at the top. Off: where it lives now, and for a room itself and every room
// inside it. Hand-rolled rows: shadcn has no tree, and a Select can't show the nesting.
function MoveDialog({ m, onDone }: { m: Member | null; onDone: () => void }) {
  const { list, rooms } = useArtifactCatalog()
  const [to, setTo] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const root = rootOf(rooms)
  const home = m ? (m.item.home ?? root) : undefined
  const inside = (id: number) => !!m && m.kind === "room" && (id === m.item.id || homePath(rooms, list, id).some((r) => r.id === m.item.id))
  const tree: { room: RoomItem; depth: number }[] = []
  const walk = (id: number | undefined, depth: number) => {
    const r = rooms.find((x) => x.id === id)
    if (!r || depth > 32) return
    tree.push({ room: r, depth })
    rooms
      .filter((x) => x.home === id && x.home != null)
      .sort((a, b) => Number(a.title === "Archive") - Number(b.title === "Archive") || a.title.localeCompare(b.title))
      .forEach((x) => walk(x.id, depth + 1))
  }
  walk(root, 0)
  const close = () => {
    setTo(undefined)
    setError("")
    onDone()
  }
  const move = async () => {
    if (!m || to === undefined) return
    setBusy(true)
    setError("")
    try {
      await post({ action: "move", id: m.item.id, room: to })
      close()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={!!m} onOpenChange={(o) => !o && !busy && close()}>
      <DialogContent data-move-dialog={m?.item.id} className="flex max-h-[80dvh] flex-col">
        <DialogHeader>
          <DialogTitle className="break-words">Move “{m?.item.title}” to…</DialogTitle>
        </DialogHeader>
        <div className="-mx-2 min-h-0 flex-1 overflow-y-auto" role="listbox" aria-label="Rooms">
          {tree.map(({ room, depth }) => {
            const off = room.id === home || inside(room.id)
            return (
              <Item asChild key={room.id} className={cn("min-w-0 flex-nowrap gap-2 rounded-md border-0 py-1.5 pr-2 transition-none hover:bg-muted disabled:pointer-events-none disabled:opacity-40", to === room.id && "bg-muted font-medium")}>
              <button
                role="option"
                aria-selected={to === room.id}
                disabled={off}
                onClick={() => setTo(room.id)}
                data-move-to={room.id}
                style={{ paddingLeft: `${0.5 + depth * 1}rem` }}
                className="text-left"
              >
                <RoomIcon archive={room.title === "Archive"} className="size-4" />
                <span className="truncate">{room.home == null ? "Main chat" : room.title}</span>
                {room.id === home && <span className="ml-auto shrink-0 text-xs text-muted-foreground">here now</span>}
              </button>
              </Item>
            )
          })}
        </div>
        {error && <p className="text-note text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button disabled={busy || to === undefined} onClick={move} data-move-confirm>
            Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// A room in the list: ›, its title (tap: open the room), its count, then its tiles; the rooms homed in it as smaller
// sections inside. Every room starts folded. Folded or open is kept by the room's id (lib/fold), so it holds through
// list updates, the modal closing and reloads.
function RoomSection({ room, depth }: { room: RoomItem; depth: number }) {
  const { list, rooms } = useArtifactCatalog()
  const ask = useContext(Ask)
  // On a desktop the top rooms stand open, their tiles in view, with nothing to fold; a phone keeps its folds.
  const spread = depth === 0 && !useMobile()
  const [folded, setOpen] = useFold(`room:${room.id}`, false)
  const open = spread || folded
  const cost = costIn(room.id, useThreadCosts().week, list, rooms)
  const members = useOrdered(membersOf(list, rooms, room.id))
  const subs = members.filter((m) => m.kind === "room").map((m) => m.item as RoomItem)
  const tiles = members.filter((m) => m.kind !== "room")
  const n = members.length
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
    <section className={cn("flex flex-col", depth > 0 && "ml-2 border-l pl-2", spread && "mb-4 break-inside-avoid")} data-room-section={room.id} data-open={open || undefined}>
      <div className="group/room flex min-w-0 items-center gap-0.5">
        {!spread && <CollapsibleTrigger
          aria-label={open ? `Fold ${room.title}` : `Unfold ${room.title}`}
          data-fold={`room:${room.id}`}
          data-use="Fold room"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted"
        >
          <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
        </CollapsibleTrigger>}
        <PreviewTrigger m={{ kind: "room", item: room }}>
          <Item asChild className={cn("w-auto min-w-0 flex-nowrap gap-1.5 rounded-lg border-0 px-1.5 py-1 transition-none hover:bg-muted", depth > 0 ? "text-xs" : "text-sm")}>
          <button
            onClick={() => openArtifact(room.id)}
            data-room-title={room.id}
          >
            <RoomIcon open={open} archive={room.title === "Archive"} className="size-4" />
            <span className="truncate font-medium">{room.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{n}</span>
            <CostAlert cost={cost} item={{ kind: "room", id: room.id }} className="shrink-0" />
          </button>
          </Item>
        </PreviewTrigger>
        {ask && <MoreMenu m={{ kind: "room", item: room }} ask={ask} />}
      </div>
      <CollapsibleContent className="flex flex-col gap-2 pb-2 pl-1">
        {tiles.length > 0 && <TileGrid members={tiles} />}
        {subs.map((r) => (
          <RoomSection key={r.id} room={r} depth={depth + 1} />
        ))}
        {!members.length && <div className="px-2 py-1 text-xs text-muted-foreground">Empty</div>}
      </CollapsibleContent>
    </section>
    </Collapsible>
  )
}

export function MemberDialogs({ pending, onDone }: { pending: Act | null; onDone: () => void }) {
  return (
    <>
      <RenameDialog m={pending?.what === "rename" ? pending.m : null} onDone={onDone} />
      <NewRoomDialog m={pending?.what === "room" ? pending.m : null} onDone={onDone} />
      <MoveDialog m={pending?.what === "move" ? pending.m : null} onDone={onDone} />
      <DeleteDialog m={pending?.what === "delete" ? pending.m : null} onDone={onDone} />
    </>
  )
}

// A room's contents, the same wherever a room is shown (the Artifacts list for the main chat, a room's panel): its own
// artifacts as tiles, then a foldable section per room homed in it, the Archive last; every tile and
// room title has the ⋯ menu (Rename, Delete). `label` heads the tiles when given (the list's "Main chat").
export function RoomTree({ room, label, empty }: { room: number | undefined; label?: string; empty: string }) {
  const { list, rooms } = useArtifactCatalog()
  const here = useOrdered(membersOf(list, rooms, room))
  const tiles = here.filter((m) => m.kind !== "room")
  const subs = here.filter((m) => m.kind === "room").map((m) => m.item as RoomItem)
  subs.sort((a, b) => Number(a.title === "Archive") - Number(b.title === "Archive"))
  const [pending, setPending] = useState<Act | null>(null)
  return (
    <Ask.Provider value={setPending}>
      <div className="flex flex-col gap-2" data-artifact-list={room}>
        {tiles.length > 0 && (
          <section className="flex flex-col" data-room-section={room}>
            {label && <div className="px-2.5 py-1.5 text-sm font-medium">{label}</div>}
            <div className="pl-1">
              <TileGrid members={tiles} />
            </div>
          </section>
        )}
        {subs.length > 0 && (
          <div className="gap-x-8 @3xl/nav:columns-2 @6xl/nav:columns-3" data-room-grid>
            {subs.map((r) => (
              <RoomSection key={r.id} room={r} depth={0} />
            ))}
          </div>
        )}
        {!here.length && <div className="px-2 py-8 text-center text-note text-muted-foreground">{empty}</div>}
      </div>
      <MemberDialogs pending={pending} onDone={() => setPending(null)} />
    </Ask.Provider>
  )
}
