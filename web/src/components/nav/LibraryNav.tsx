// The Library in the nav shell: its four sections (Reading, Research by topic, Docs, Hardware) as groups, Continue
// first when something is half read, the shell's rows and search, the old Library's sorts and filters (Library.tsx
// useLibraryView, shared, so both list the same items in the same order), and the Library thread on its left. An item
// opens alone in FileViewer (no thread beside it unless the user opens one with its Threads button; nav/Doc), which keeps the PDF reader, the Original |
// Annotated tabs and the place in each document. Lazy, as the Library always was (it is part of the viewer's chunk).
// The file last opened from here is remembered (view state "ref.open", lib/view.ts): #library with nothing over it
// reopens that file only when it was left open (e.g. reload, switch device, switch surface without closing it), after
// refreshing view state from the server. Explicitly closing or backing out of a file to the shelf marks open: false
// while keeping the file as the Resume row at the top.
import { useEffect, useRef, useState } from "react"
import { PenLine } from "lucide-react"
import { Byline, Chips, FilterMenu, library, placeOf, SORTS as LIBRARY_SORTS, useLibraryView, type Item } from "@/components/Library"
import { FormatTag, RefIcon, refSpec } from "@/components/FileIcon"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { fileUrl, openFile } from "@/lib/files"
import { hashOf, LIBRARY, modals, openModal, useModals } from "@/lib/modals"
import { closeRefState, finished, isRefFile, parseRefOpen, progress, REF_OPEN, refreshPlaces, shouldAutoReopen, stripLibraryPrefix, tracked, type Place, type RefOpen } from "@/lib/reading"
import { getView, refreshView, setView, useView } from "@/lib/view"
import { OWNER } from "@/components/nav/flag"
import { ago, Fade, PeekCard, PeekTrigger, useHead } from "@/components/nav/Peek"
import { NavGroup, NavRow, NavShell } from "@/components/nav/Shell"
import { OwnerThread } from "@/components/nav/Thread"

// The old sorts, in the shell's words for the two every organ has (Recent, Name).
const SORT_LABELS: Record<string, string> = { ...LIBRARY_SORTS, added: "Recent", title: "Name" }

const ext = (p: string) => /\.([^./]+)$/.exec(p)?.[1].toLowerCase() ?? ""
const stem = (p: string) => p.replace(/\.[^./]+$/, "")
const paper = (i: Item) => tracked(i.path)
const byline = (i: Item) => [i.authors, i.year].filter(Boolean).join(" · ") || i.note || ""

export default function LibraryNav({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<Item[]>()
  const [read, setRead] = useState<Record<string, Place>>({})
  const [q, setQ] = useState("")
  const open = (i: Item) => openModal({ kind: "file", path: i.path })
  const last = useRefOpen(() => {
    refreshPlaces().then((p) => setRead({ ...p }))
  })
  useEffect(() => {
    let live = true
    library().then((x) => live && setItems(x), () => live && setItems([]))
    library(true).then((x) => live && setItems(x), () => {})
    refreshPlaces().then((p) => live && setRead({ ...p }))
    return () => {
      live = false
    }
  }, [])
  // The old Library's own sorts and filters (Library.tsx useLibraryView), so both show the same items in the same order
  // and share this device's choices. The search is its search too (titles, authors, years, notes).
  const v = useLibraryView(items, read, q, setQ)
  const { sections, continuing } = v
  const row = (i: Item, path?: boolean) => {
    const p = placeOf(i, read)
    const prog = progress(p)
    const where = finished(p) ? "Finished" : p?.label
    const spec = refSpec(i)
    const by = (!!i.people?.length || !!i.year) && <Byline item={i} filter={v.filter} tap="relative z-[1] -my-1 py-1 hover:text-foreground hover:underline" />
    return (
      <NavRow
        key={i.path}
        icon={<RefIcon section={i.section} path={i.path} annotated={i.annotated} />}
        tone={spec.tone}
        tag={
          <span className="inline-flex shrink-0 items-center gap-1">
            {spec.tag && <FormatTag label={spec.tag} tone={spec.tone} />}
            {i.annotated && (
              <span
                title="Has pen-annotated copy"
                className="inline-flex items-center gap-0.5 rounded bg-amber-500/14 px-1 py-px text-[9.5px] font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
              >
                <PenLine className="size-2.5" />
                Notes
              </span>
            )}
            {prog !== undefined && !finished(p) && prog > 0.01 && (
              <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground tabular-nums">
                <span className="h-1 w-8 overflow-hidden rounded-full bg-muted">
                  <span className="block h-full rounded-full bg-brand" style={{ width: `${Math.round(prog * 100)}%` }} />
                </span>
              </span>
            )}
          </span>
        }
        title={i.title}
        serif={paper(i)}
        live={!path && !!by}
        meta={path ? stripLibraryPrefix(i.path) : by ? <>{by}{where && ` · ${where}`}</> : [byline(i), where].filter(Boolean).join(" · ")}
        onOpen={() => open(i)}
        wrap={(r) => (
          <PeekTrigger title={i.title} peek={() => <LibraryPeek item={i} place={p} />} onOpen={() => open(i)}>
            {r}
          </PeekTrigger>
        )}
        data-library-item={i.path}
      />
    )
  }
  return (
    <NavShell
      organ="library"
      sub={items ? `${items.length} items` : undefined}
      lesson="library"
      q={q}
      setQ={setQ}
      placeholder="Search"
      sorts={SORT_LABELS}
      sort={v.sort}
      setSort={v.setSort}
      tools={<FilterMenu v={v} align="end" className="h-9 shrink-0 gap-1 px-2 text-xs font-normal text-muted-foreground" />}
      chips={items && v.narrowed ? <Chips v={v} total={items.length} /> : undefined}
      beside={<OwnerThread owner={OWNER.library} />}
      onClose={onClose}
    >
      {!items ? (
        <Skeleton className="m-4 h-24 rounded-lg bg-muted/60" />
      ) : !v.shown.length ? (
        <div className="flex flex-col items-start gap-2 p-6 text-sm text-muted-foreground">
          Nothing matches{q && ` “${q}”`}
          {v.active.length > 0 && ` with ${v.active.map(v.chipName).join(", ")}`}.
          <Button variant="outline" size="sm" onClick={v.clear}>
            Clear search and filters
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-1 p-2">
          {last && !q.trim() && (
            <NavRow
              icon={<RefIcon path={last.path} />}
              tone={refSpec({ path: last.path }).tone}
              tag={<FormatTag label="Resume" tone="brand" />}
              title={last.title ?? last.path.split("/").pop()}
              serif
              meta={pct(read[last.path])}
              onOpen={() => openModal({ kind: "file", path: last.path })}
              data-library-continue={last.path}
            />
          )}
          {continuing.length > 0 && (
            <NavGroup id="library:continue" title="Continue" count={continuing.length}>
              {continuing.map((i) => row(i))}
            </NavGroup>
          )}
          {sections.map(([name, list]) =>
            // Any sort but Recent is one list in that order, as in the old Library; a search shows each hit's path.
            name ? (
              <NavGroup key={name} id={`library:${name}`} title={name} count={list.length} open={name === "Reading" || v.narrowed}>
                {list.map((i) => row(i, !!q.trim()))}
              </NavGroup>
            ) : (
              <div key="all" className="flex flex-col" data-nav-hits>
                {list.map((i) => row(i, !!q.trim()))}
              </div>
            ),
          )}
          <Button variant="link" onClick={() => openFile(`${LIBRARY}/`)} className="h-auto w-fit px-2 pt-3 text-xs font-normal text-muted-foreground hover:text-foreground">
            Browse all files
          </Button>
        </div>
      )}
    </NavShell>
  )
}

// Library's last open file: { path, title, open } (view state), recorded by FileViewer wherever a ~/Ref file opens.
const pct = (p?: Place) => {
  const f = progress(p)
  return f === undefined ? undefined : `${Math.round(f * 100)}%`
}
const SELF = hashOf({ kind: "file", path: LIBRARY })
// Modal entry keys for which LibraryNav already evaluated auto-reopen. Modals.tsx unmounts non-top thread modals
// (including #library) when an artifact or #doc opens over them; tracking by entry key ensures returning to the same
// #library entry never re-triggers auto-reopen.
const handledEntries = new Set<number>()

function useRefOpen(onReturnToShelf?: () => void): RefOpen | undefined {
  const [kept] = useView<RefOpen | null>(REF_OPEN, null)
  const stack = useModals()
  const tried = useRef(false)
  const hadRefAbove = useRef<string | undefined>(undefined)
  const onReturnRef = useRef(onReturnToShelf)
  onReturnRef.current = onReturnToShelf

  useEffect(() => {
    const top = stack.at(-1)
    if (top?.modal.kind === "file" && isRefFile(top.modal.path)) {
      hadRefAbove.current = top.modal.path
      return
    }
    if (top?.hash === SELF && hadRefAbove.current) {
      const closedPath = hadRefAbove.current
      hadRefAbove.current = undefined
      const next = closeRefState(parseRefOpen(getView(REF_OPEN, null)), closedPath)
      if (next) setView(REF_OPEN, next)
      onReturnRef.current?.()
    }
  }, [stack])

  useEffect(() => {
    if (tried.current) return
    tried.current = true
    const selfEntry = [...modals()].reverse().find((e) => e.hash === SELF)
    if (selfEntry && handledEntries.has(selfEntry.key)) return
    if (selfEntry) {
      handledEntries.add(selfEntry.key)
      if (handledEntries.size > 50) {
        const first = handledEntries.values().next().value
        if (first !== undefined) handledEntries.delete(first)
      }
    }
    let gone = false
    refreshView().then(() => {
      if (gone || modals().at(-1)?.hash !== SELF) return
      const k = parseRefOpen(getView(REF_OPEN, null))
      if (shouldAutoReopen(k)) openModal({ kind: "file", path: k.path })
    })
    return () => void (gone = true)
  }, [])
  return parseRefOpen(kept)
}

// A Library item's preview: title, authors and year; the first page of its text (its text twin for a PDF, else the
// file itself); whether there's a pen-annotated copy.
function LibraryPeek({ item, place }: { item: Item; place?: Place }) {
  const e = ext(item.path)
  const twin = e === "pdf" ? item.others.find((o) => /\.(txt|md)$/i.test(o) && stem(o) === stem(item.path)) : undefined
  const text = twin ?? (/^(md|txt|html?)$/.test(e) ? item.path : undefined)
  const head = useHead(text ? fileUrl(text) : undefined, 1200)
  const first = head
    ?.replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#*_`>]+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  const spec = refSpec(item)
  return (
    <PeekCard
      icon={<RefIcon section={item.section} path={item.path} annotated={item.annotated} />}
      tone={spec.tone}
      pill={spec.tag ? <FormatTag label={spec.tag} tone={spec.tone} /> : undefined}
      title={item.title}
      serif={paper(item)}
      meta={[byline(item), ago(item.t)].filter(Boolean).join(" · ")}
      box={
        head === undefined ? (
          <div className="p-3 text-xs text-muted-foreground">Loading…</div>
        ) : !first ? (
          <div className="p-3 text-xs text-muted-foreground">{e === "pdf" ? "A PDF with no text copy." : "No preview."}</div>
        ) : (
          <>
            <p className="pointer-events-none p-3 font-serif text-xs leading-snug whitespace-pre-line text-muted-foreground select-none">{first}</p>
            <Fade />
          </>
        )
      }
      foot={
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-nav-preview-annotated={!!item.annotated || undefined}>
          {item.annotated ? (
            <span className="flex items-center gap-1.5 text-foreground/80">
              <PenLine className="size-3.5" /> A pen-annotated copy (its Annotated tab)
            </span>
          ) : (
            <span>No annotated copy.</span>
          )}
          {place && <span>{finished(place) ? "Finished" : `Read to ${place.label ?? "somewhere"}`}</span>}
        </div>
      }
    />
  )
}
