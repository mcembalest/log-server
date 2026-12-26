// ~/Ref as a library rather than a folder, one section per top folder: Reading (reading/ as titles, authors and years,
// from the author-year-title names and the README's own titles where it has them), Research (research/<topic>/, by
// topic), Docs (software/<tool>/, one item each) and Hardware (hardware/<device>/, one item each). A folder that is
// one item (a paper with its photos, a blog post with its assets) opens its main file. A pen-annotated scan beside the
// original (annotated.pdf, or x-annotated.pdf next to x.pdf) is part of its item, its Annotated tab.
// Part of the viewer's lazy chunk.
import { useEffect, useMemo, useState } from "react"
import { ArrowUpDown, ListFilter, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { finished, progress, refreshPlaces, tracked, type Place } from "@/lib/reading"
import { fileUrl } from "@/lib/files"
import { adopt, useView } from "@/lib/view"
import { Skeleton } from "@/components/ui/skeleton"
import { Item as UiItem } from "@/components/ui/item"
import { LIBRARY } from "@/lib/modals"

type Entry = { name: string; dir: boolean; mtime: number }
export type Item = { path: string; title: string; authors?: string; people?: string[]; year?: string; section: string; note?: string; others: string[]; annotated?: string; t: number }

const ROOT = LIBRARY
const dir = async (path: string): Promise<Entry[]> => {
  const r = await fetch(`/api/dir?path=${encodeURIComponent(path)}`)
  return r.ok ? ((await r.json()).entries ?? []) : []
}
const stem = (name: string) => name.replace(/\.[^.]+$/, "")
const ext = (name: string) => /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? ""
// Which file of an item is the one to read.
const RANK = ["pdf", "md", "html", "txt"]
const rank = (name: string) => {
  const i = RANK.indexOf(ext(name))
  return i < 0 ? 99 : i
}
const main = (names: string[], prefer?: string) =>
  [...names].sort((a, b) => Number(stem(b) === prefer) - Number(stem(a) === prefer) || rank(a) - rank(b))[0]
const isScan = (name: string) => /(^|-)annotated\.pdf$/i.test(name)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// "dehaene-izard-spelke-pica-2008-log-or-linear" → Dehaene, Izard, Spelke, Pica · 2008 · Log or linear
function fromName(name: string) {
  const m = /^(.*?)-(\d{4})-(.*)$/.exec(name)
  if (m) return { authors: m[1].split("-").map(cap).join(", "), year: m[2], title: cap(m[3].replace(/-/g, " ")) }
  const n = /^([a-z]+)-(.*)$/.exec(name)
  return n ? { authors: cap(n[1]), title: cap(n[2].replace(/-/g, " ")) } : { title: cap(name.replace(/[-_]/g, " ")) }
}

// README lines: - `reading/x.pdf` — Authors, "Title", … (or *Title*). Keyed by folder/stem.
function fromReadme(text: string) {
  const found = new Map<string, { authors?: string; title?: string; note: string }>()
  for (const line of text.split("\n")) {
    const m = /^- `([^`]+)`.*? — (.*)$/.exec(line)
    if (!m) continue
    const key = m[1].split("/").slice(0, m[1].startsWith("research/") ? 3 : 2).map((s, i) => (i ? stem(s.replace(/\/$/, "")) : s)).join("/").replace(/\/$/, "")
    const desc = m[2]
    const t = /"([^"]+)"|\*([^*]+)\*/.exec(desc)
    const before = t ? desc.slice(0, t.index).replace(/[,\s]+$/, "") : ""
    const ok = t && before.length < 200 && !before.includes("`") && !before.endsWith("(")
    found.set(key, { authors: ok ? before : undefined, title: ok && t ? (t[1] ?? t[2]) : undefined, note: desc.split(/ \(|\. /)[0] })
  }
  return found
}

// An author list as names: "A, B and C (eds.)" → [A, B, C]; long lists shortened: "A, B, C" → "A et al."
const people = (a?: string) => (a ? a.replace(/\s*\(.*?\)/g, "").split(/,\s*|\s+&\s+|\s+and\s+/).filter(Boolean) : [])
const shortAuthors = (a?: string) => {
  if (!a) return a
  const names = people(a)
  return names.length > 2 ? `${names[0]} et al.` : names.join(" & ")
}

let cached: { at: number; items: Promise<Item[]> } | undefined
export function library(fresh = false): Promise<Item[]> {
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.items
  const items = (async () => {
    const readme = await fetch(fileUrl(`${ROOT}/README.md`)).then((r) => (r.ok ? r.text() : ""))
    const notes = fromReadme(readme)
    const out: Item[] = []
    // A folder's loose files grouped by stem (x.pdf + x.txt is one item); its subfolders are one item each.
    const items = async (folder: string, section: string) => {
      const entries = await dir(`${ROOT}/${folder}`)
      const groups = new Map<string, Entry[]>()
      for (const e of entries)
        if (!e.dir && !e.name.startsWith(".")) {
          const k = stem(e.name).replace(/-annotated$/, "")
          groups.set(k, [...(groups.get(k) ?? []), e])
        }
      const add = (key: string, path: string, others: string[], t: number) => {
        // The scan is a tab only beside an original pdf; alone it's the item's main file.
        const annotated = path.endsWith(".pdf") && !isScan(path) ? others.find((o) => isScan(o.split("/").pop()!)) : undefined
        const n = notes.get(`${folder}/${key}`)
        const parsed = fromName(key)
        out.push({
          path,
          section,
          title: n?.title ?? parsed.title,
          authors: shortAuthors(n?.authors ?? parsed.authors),
          people: people(n?.authors ?? parsed.authors),
          year: parsed.year,
          note: n?.note,
          others,
          annotated,
          t,
        })
      }
      for (const [key, files] of groups) {
        const names = files.map((f) => f.name)
        const m = main(names.filter((f) => !isScan(f))) ?? names[0]
        add(key, `${ROOT}/${folder}/${m}`, files.map((f) => f.name).filter((f) => f !== m).map((f) => `${ROOT}/${folder}/${f}`), Math.max(...files.map((f) => f.mtime)))
      }
      await Promise.all(
        entries
          .filter((e) => e.dir)
          .map(async (e) => {
            const inner = await dir(`${ROOT}/${folder}/${e.name}`)
            const readable = inner.filter((f) => !f.dir && rank(f.name) < 99).map((f) => f.name)
            const m = main(readable.filter((f) => !isScan(f)), e.name) ?? main(readable)
            if (!m) return
            const base = `${ROOT}/${folder}/${e.name}`
            add(e.name, `${base}/${m}`, inner.filter((f) => f.name !== m).map((f) => `${base}/${f.name}`), e.mtime)
          }),
      )
    }
    // A docs or device folder is one item: its README, else its llms-full.txt, else its main file.
    const whole = async (rel: string, name: string, section: string) => {
      const inside = (await dir(`${ROOT}/${rel}`)).filter((f) => !f.name.startsWith("."))
      const names = inside.map((f) => f.name)
      const m = ["README.md", "llms-full.txt"].find((f) => names.includes(f)) ?? main(names.filter((f) => rank(f) < 99))
      if (!m) return
      const n = notes.get(rel)
      out.push({ path: `${ROOT}/${rel}/${m}`, section, title: cap(name.replace(/-/g, " ")), note: n?.note, others: names.filter((f) => f !== m).map((f) => `${ROOT}/${rel}/${f}`), t: Math.max(0, ...inside.map((f) => f.mtime)) })
    }
    const each = (rel: string, f: (name: string) => Promise<unknown>) =>
      dir(`${ROOT}/${rel}`).then((ds) => Promise.all(ds.filter((d) => d.dir && !d.name.startsWith(".")).map((d) => f(d.name))))
    await Promise.all([
      items("reading", "Reading"),
      each("research", (t) => items(`research/${t}`, `Research · ${cap(t)}`)),
      each("software", (t) => whole(`software/${t}`, t, "Docs")),
      each("hardware", (d) => whole(`hardware/${d}`, d, "Hardware")),
    ])
    return out.sort((a, b) => b.t - a.t)
  })()
  cached = { at: Date.now(), items }
  return items
}

export const findItem = async (path: string) => (await library()).find((i) => i.path === path || i.others.includes(path))

// Research is one section per topic ("Research · Interpretability"), kept together after Reading.
const SECTIONS = ["Reading", "Research", "Docs", "Hardware"]
const order = (s: string) => SECTIONS.indexOf(s.split(" · ")[0])

const label = "px-4 pt-5 pb-1.5 text-meta font-medium tracking-wide text-muted-foreground uppercase"

// Sort and filter. Kept as view state (lib/view.ts, key "library.view"; a view, not a reading record). One hook
// (useLibraryView) and one pair of menus (SortMenu, FilterMenu), used by this Library and by the nav shell's
// (components/nav/LibraryNav), so both narrow and order the same items the same way and share the choices.
export const SORTS = {
  added: "Recently added",
  read: "Recently read",
  new: "Year, newest",
  old: "Year, oldest",
  author: "Author A–Z",
  title: "Title A–Z",
  progress: "Progress",
} as const
export type Sort = keyof typeof SORTS
export type Facet = "section" | "status" | "type" | "decade" | "author"
type Filters = Partial<Record<Facet, string>>
export const FACETS: Record<Facet, string> = { section: "Section", status: "Status", type: "Type", decade: "Year", author: "Author" }
type Kept = { sort: Sort; f: Filters }
const VIEW = "library.view"
adopt(VIEW, "log-library-view", JSON.parse)
const NONE: Kept = { sort: "added", f: {} }
const valid = (v: Partial<Kept> | undefined): Kept => ({
  sort: v?.sort && v.sort in SORTS ? v.sort : "added",
  f: v?.f && typeof v.f === "object" ? v.f : {},
})

export const surname = (name: string) => name.trim().split(/\s+/).pop()!.toLowerCase()
const typeOf = (i: Item) => ({ pdf: "PDF", md: "Text", txt: "Text", html: "Web", htm: "Web" })[ext(i.path)] ?? "Other"
export const decadeOf = (i: Item) => (i.year ? `${i.year.slice(0, 3)}0s` : "No year")
// The latest place in any of an item's files (its PDF or its text twin); only papers (Reading, Research) have one.
export const placeOf = (i: Item, read: Record<string, Place>) =>
  tracked(i.path) ? ([i.path, ...i.others].map((p) => read[p]).filter(Boolean).sort((a, b) => b.t - a.t)[0] as Place | undefined) : undefined
const statusOf = (p?: Place) => (!p ? "Unread" : finished(p) ? "Finished" : "In progress")
const valueOf = (i: Item, facet: Facet, read: Record<string, Place>): string[] =>
  facet === "section"
    ? [i.section]
    : facet !== "type" && !tracked(i.path)
      ? []
      : facet === "status"
      ? [statusOf(placeOf(i, read))]
      : facet === "type"
        ? [typeOf(i)]
        : facet === "decade"
          ? [decadeOf(i)]
          : (i.people ?? []).map(surname)
const firstAuthor = (i: Item) => (i.people?.[0] ? surname(i.people[0]) : "￿")
const byYear = (a: Item, b: Item, dir: number) => (a.year ? (b.year ? dir * a.year.localeCompare(b.year) : -1) : b.year ? 1 : 0)

// The items, the places read, the search: what's shown, in what order, in which sections, and the menus' state.
export function useLibraryView(items: Item[] | undefined, read: Record<string, Place>, q: string, setQ: (q: string) => void) {
  const [kept, setView] = useView<Kept>(VIEW, NONE)
  const { sort, f } = valid(kept)
  const setSort = (s: string) => setView((v) => ({ ...valid(v), sort: s as Sort }))
  const filter = (facet: Facet, value?: string) => setView((v) => ({ ...valid(v), f: { ...valid(v).f, [facet]: value } }))
  const active = (Object.keys(FACETS) as Facet[]).filter((k) => f[k])
  const clear = () => {
    setQ("")
    setView((v) => ({ ...valid(v), f: {} }))
  }

  // Search plus every filter but `except` (so a facet's counts say what choosing each value would give).
  const matching = (except?: Facet) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    return (items ?? []).filter(
      (i) =>
        words.every((w) => `${i.title} ${i.authors ?? ""} ${i.year ?? ""} ${i.note ?? ""}`.toLowerCase().includes(w)) &&
        active.every((k) => k === except || valueOf(i, k, read).includes(f[k]!)),
    )
  }
  const shown = useMemo(() => {
    const p = (i: Item) => placeOf(i, read)
    const cmp: Record<Sort, (a: Item, b: Item) => number> = {
      added: (a, b) => b.t - a.t,
      read: (a, b) => (p(b)?.t ?? 0) - (p(a)?.t ?? 0) || b.t - a.t,
      new: (a, b) => byYear(a, b, -1),
      old: (a, b) => byYear(a, b, 1),
      author: (a, b) => firstAuthor(a).localeCompare(firstAuthor(b)) || a.title.localeCompare(b.title),
      title: (a, b) => a.title.localeCompare(b.title),
      progress: (a, b) => (finished(p(b)) ? 1 : (progress(p(b)) ?? -1)) - (finished(p(a)) ? 1 : (progress(p(a)) ?? -1)),
    }
    return matching().sort(cmp[sort])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, read, q, f, sort])
  // Each facet's values with counts, for the Filter menu.
  const facets = useMemo(() => {
    const out = {} as Record<Facet, [string, string, number][]>
    for (const k of Object.keys(FACETS) as Facet[]) {
      const counts = new Map<string, [string, number]>()
      for (const i of matching(k))
        valueOf(i, k, read).forEach((v, n) => counts.set(v, [counts.get(v)?.[0] ?? (k === "author" ? i.people![n] : v), (counts.get(v)?.[1] ?? 0) + 1]))
      const list = [...counts].map(([v, [name, c]]) => [v, name, c] as [string, string, number])
      if (k === "author") list.sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]))
      else if (k === "section") list.sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))
      else if (k === "decade") list.sort((a, b) => Number(a[0] === "No year") - Number(b[0] === "No year") || b[0].localeCompare(a[0]))
      else if (k === "status") list.sort((a, b) => ["Unread", "In progress", "Finished"].indexOf(a[0]) - ["Unread", "In progress", "Finished"].indexOf(b[0]))
      out[k] = list
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, read, q, f])
  // The default view keeps the sections; any other sort is one list in that order.
  const sections = useMemo(() => {
    if (sort !== "added") return [["", shown]] as [string, Item[]][]
    const m = new Map<string, Item[]>()
    for (const i of shown) m.set(i.section, [...(m.get(i.section) ?? []), i])
    return [...m].sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
  }, [shown, sort])
  const narrowed = !!q || active.length > 0
  const continuing = useMemo(
    () =>
      narrowed || sort !== "added"
        ? []
        : (items ?? [])
            .filter((i) => placeOf(i, read) && !finished(placeOf(i, read)))
            .sort((a, b) => placeOf(b, read)!.t - placeOf(a, read)!.t)
            .slice(0, 3),
    [items, read, narrowed, sort],
  )
  const chipName = (k: Facet) => (k === "author" ? (facets.author.find((a) => a[0] === f.author)?.[1] ?? cap(f.author!)) : f[k])
  return { sort, setSort, f, filter, active, clear, shown, facets, sections, narrowed, continuing, chipName }
}
export type LibraryView = ReturnType<typeof useLibraryView>

export function SortMenu({ v, className }: { v: LibraryView; className?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={className ?? "h-7 gap-1 px-2 text-xs font-normal text-muted-foreground"} data-library-sort>
          <ArrowUpDown className="size-3.5" />
          {SORTS[v.sort]}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        <DropdownMenuRadioGroup value={v.sort} onValueChange={v.setSort}>
          {Object.entries(SORTS).map(([k, name]) => (
            <DropdownMenuRadioItem key={k} value={k} data-library-sort-item={k}>
              {name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function FilterMenu({ v, className, align = "start" }: { v: LibraryView; className?: string; align?: "start" | "end" }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={className ?? "h-7 gap-1 px-2 text-xs font-normal text-muted-foreground"} data-library-filter>
          <ListFilter className="size-3.5" />
          Filter
        </Button>
      </DropdownMenuTrigger>
      {/* One flat list in groups, not submenus: a submenu has no room beside its menu at phone width. */}
      <DropdownMenuContent align={align} className="max-h-[70vh] w-56">
        {(Object.keys(FACETS) as Facet[]).map((k, n) => {
          // Authors: only those with more than one item (any author is a tap on a byline away), and the chosen one.
          const values = k === "author" ? v.facets.author.filter(([x, , c]) => c > 1 || x === v.f.author) : v.facets[k]
          if (!values.length) return null
          return (
            <DropdownMenuGroup key={k}>
              {n > 0 && <DropdownMenuSeparator />}
              <DropdownMenuLabel className="text-meta font-medium tracking-wide text-muted-foreground uppercase">{FACETS[k]}</DropdownMenuLabel>
              {values.map(([x, name, c]) => (
                <DropdownMenuCheckboxItem key={x} checked={v.f[k] === x} onCheckedChange={(on) => v.filter(k, on ? x : undefined)} data-library-facet={`${k}:${x}`}>
                  <span className="truncate">{name}</span>
                  <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums">{c}</span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// The chosen filters as removable chips, and "n of m" with Clear when anything narrows the list.
export function Chips({ v, total }: { v: LibraryView; total: number }) {
  return (
    <>
      {v.active.map((k) => (
        <Badge key={k} variant="secondary" asChild>
          <button onClick={() => v.filter(k, undefined)} title={`${FACETS[k]}: remove`} className="h-6 cursor-pointer font-normal" data-library-chip={k}>
            {v.chipName(k)}
            <X data-icon="inline-end" />
          </button>
        </Badge>
      ))}
      <span className="ml-auto flex items-center gap-1 pr-2 text-xs text-muted-foreground tabular-nums">
        {v.narrowed ? `${v.shown.length} of ${total}` : `${total} items`}
        {v.narrowed && (
          <Button variant="link" size="sm" onClick={v.clear} className="h-7 px-1 text-xs font-normal text-muted-foreground hover:text-foreground">
            Clear
          </Button>
        )}
      </span>
    </>
  )
}

// A byline whose names and year are their own small buttons, filtering by that author or decade. `tap` styles them
// (they sit on top of a row-wide tap target).
export function Byline({ item, filter, tap }: { item: Item; filter: (facet: Facet, v: string) => void; tap: string }) {
  const names = item.people ?? []
  const shown = names.length > 2 ? names.slice(0, 1) : names
  return (
    <>
      {shown.map((n, k) => (
        <span key={k}>
          {k > 0 && " & "}
          <button className={tap} onClick={() => filter("author", surname(n))} data-library-byline="author">
            {n}
          </button>
        </span>
      ))}
      {names.length > 2 && " et al."}
      {names.length > 0 && item.year && " · "}
      {item.year && (
        <button className={tap} onClick={() => filter("decade", decadeOf(item))} data-library-byline="decade">
          {item.year}
        </button>
      )}
      {!names.length && !item.year && item.note}
    </>
  )
}

// A row is a whole-width tap target (the title's button stretched over it) with two lines of text; the names and the
// year in the byline are their own small buttons on top, filtering by that author or decade.
function Row({ item, place, open, filter }: { item: Item; place?: Place; open: (path: string) => void; filter: (facet: Facet, v: string) => void }) {
  const names = item.people ?? []
  const tap = "relative z-[1] -my-1 py-1 hover:text-foreground hover:underline"
  const done = finished(place)
  return (
    <UiItem asChild className="relative flex-nowrap items-baseline gap-3 rounded-none border-0 px-4 py-2.5 text-[length:inherit] leading-[inherit] transition-none hover:bg-muted/60">
    <li>
      <span className="min-w-0 flex-1">
        <button onClick={() => open(item.path)} className="block text-left font-serif text-base leading-snug text-pretty outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/50">
          {item.title}
        </button>
        {(names.length > 0 || item.year || item.note) && (
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            <Byline item={item} filter={filter} tap={tap} />
          </span>
        )}
      </span>
      {(done || place?.label) && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{done ? "Finished" : place?.label}</span>}
    </li>
    </UiItem>
  )
}

export default function Library({ open, all }: { open: (path: string) => void; all: () => void }) {
  const [items, setItems] = useState<Item[]>()
  const [read, setRead] = useState<Record<string, Place>>({})
  const [q, setQ] = useState("")
  useEffect(() => {
    let live = true
    library().then((x) => live && setItems(x), () => live && setItems([]))
    library(true).then((x) => live && setItems(x), () => {})
    refreshPlaces().then((p) => live && setRead({ ...p }))
    return () => {
      live = false
    }
  }, [])
  const v = useLibraryView(items, read, q, setQ)
  const { shown, sections, continuing, active, clear, filter } = v
  if (!items) return <Skeleton className="m-4 h-24 rounded-lg bg-black/5 dark:bg-white/5" />
  return (
    <div className="mx-auto max-w-2xl pb-6">
      <div className="sticky top-0 z-10 bg-background/90 px-4 pt-3 pb-1.5 backdrop-blur">
        <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className="text-base md:text-sm" />
        <div className="-mx-2 mt-1.5 flex flex-wrap items-center gap-1">
          <SortMenu v={v} />
          <FilterMenu v={v} />
          <Chips v={v} total={items.length} />
        </div>
      </div>
      {continuing.length > 0 && (
        <section>
          <h2 className={label}>Continue</h2>
          <ul>
            {continuing.map((i) => (
              <Row key={i.path} item={i} place={placeOf(i, read)} open={open} filter={filter} />
            ))}
          </ul>
        </section>
      )}
      {sections.map(([name, list]) => (
        <section key={name}>
          {name ? <h2 className={label}>{name}</h2> : <div className="h-2" />}
          <ul>
            {list.map((i) => (
              <Row key={i.path} item={i} place={placeOf(i, read)} open={open} filter={filter} />
            ))}
          </ul>
        </section>
      ))}
      {!shown.length && (
        <div className="flex flex-col items-start gap-2 p-6 text-sm text-muted-foreground">
          Nothing matches{q && ` “${q}”`}
          {active.length > 0 && ` with ${active.map(v.chipName).join(", ")}`}.
          <Button variant="outline" size="sm" onClick={clear}>
            Clear search and filters
          </Button>
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center">
        <Button variant="link" onClick={all} className="h-auto px-4 text-xs font-normal text-muted-foreground hover:text-foreground">
          Browse all files
        </Button>
      </div>
    </div>
  )
}
