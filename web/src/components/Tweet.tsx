import { useEffect, useState, type ReactNode } from "react"
import { cardDate, pieces, tweetRef, type Facet } from "@/lib/tweet"

// A tweet link on a line of its own, drawn as a static card from its snapshot (tweets.mjs: frozen on the first look, its
// pictures served from /media/tweets). No X script, no counts. Until the snapshot loads, or if it never does, the plain link.

type Media = { type: string; url?: string; thumbnail_url?: string; width?: number; height?: number; altText?: string }
type Snap = {
  id: string
  url: string
  text?: string
  raw_text?: { text: string; facets?: Facet[] }
  author: { name: string; screen_name: string; avatar_url?: string }
  created_at: string
  replying_to?: string | null
  media?: { all?: Media[] }
  card?: { url: string; title?: string; domain?: string; image?: { url: string } } | null
  quote?: Snap | null
}

const cache = new Map<string, Promise<Snap | undefined>>()
const load = (id: string, user: string) => {
  let p = cache.get(id)
  if (!p) {
    p = fetch(`/api/tweet/${id}?user=${encodeURIComponent(user)}`)
      .then((r) => (r.ok ? (r.json() as Promise<Snap>) : undefined))
      .catch(() => undefined)
    cache.set(id, p)
    void p.then((s) => s || cache.delete(id)) // a failure is tried again the next time one is shown
  }
  return p
}

const link = "text-brand-text underline-offset-2 hover:underline"

function Body({ t, quoted }: { t: Snap; quoted?: boolean }) {
  const parts = pieces(t.raw_text, t.text)
  if (!parts.length) return null
  return (
    <div className="mt-1.5">
    <p className={`text-sm leading-snug break-words whitespace-pre-wrap ${quoted ? "line-clamp-4 print:line-clamp-none" : ""}`}>
      {parts.map((p, i) =>
        p.href ? (
          <a key={i} href={p.href} target="_blank" rel="noopener noreferrer" className={link} onClick={(e) => e.stopPropagation()}>
            {p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </p>
    </div>
  )
}

function Pictures({ t, quoted }: { t: Snap; quoted?: boolean }) {
  const all = (t.media?.all ?? []).filter((m) => (m.type === "photo" ? m.url : m.thumbnail_url)).slice(0, 4)
  if (!all.length) return null
  return (
    <div className={`mt-2 grid gap-0.5 overflow-hidden rounded-lg border ${all.length > 1 ? "grid-cols-2" : ""}`}>
      {all.map((m, i) => {
        const src = (m.type === "photo" ? m.url : m.thumbnail_url)!
        const video = m.type !== "photo"
        const img = <img src={src} alt={m.altText ?? ""} loading="lazy" className={`block w-full object-cover ${quoted ? "max-h-40 print:max-h-40" : "max-h-[510px] print:max-h-[300px]"}`} />
        return video ? (
          <a key={i} href={t.url} target="_blank" rel="noopener noreferrer" className="relative block" onClick={(e) => e.stopPropagation()}>
            {img}
            <span aria-hidden className="absolute top-1/2 left-1/2 flex size-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 pl-0.5 text-lg text-white">
              ▶
            </span>
          </a>
        ) : (
          <a key={i} href={src} target="_blank" rel="noopener noreferrer" className="block" onClick={(e) => e.stopPropagation()}>
            {img}
          </a>
        )
      })}
    </div>
  )
}

function LinkCard({ t }: { t: Snap }) {
  const c = t.card
  return c ? (
        <a href={c.url} target="_blank" rel="noopener noreferrer" className="mt-2 flex items-center gap-2 overflow-hidden rounded-lg border text-foreground no-underline hover:bg-muted/60" onClick={(e) => e.stopPropagation()}>
          {c.image && <img src={c.image.url} alt="" loading="lazy" className="size-16 shrink-0 object-cover print:size-12" />}
          <span className="min-w-0 py-1.5 pr-2 pl-1">
            <span className="block truncate text-sm font-medium">{c.title ?? c.domain}</span>
            {c.domain && <span className="block truncate text-xs text-muted-foreground">{c.domain}</span>}
          </span>
        </a>
  ) : null
}

function Head({ t, size }: { t: Snap; size: number }) {
  return (
    <div className="flex items-center gap-2">
      {t.author.avatar_url && <img src={t.author.avatar_url} alt="" style={{ width: size, height: size }} className="shrink-0 rounded-full object-cover" />}
      <div className="min-w-0 leading-tight">
        <span className="font-semibold">{t.author.name}</span> <span className="text-muted-foreground">@{t.author.screen_name}</span>
      </div>
    </div>
  )
}

function Inner({ t, quoted }: { t: Snap; quoted?: boolean }): ReactNode {
  return (
    <>
      <Head t={t} size={quoted ? 20 : 32} />
      {t.replying_to && <div className="mt-1 text-xs text-muted-foreground">Replying to @{t.replying_to}</div>}
      <Body t={t} quoted={quoted} />
      <Pictures t={t} quoted={quoted} />
      <LinkCard t={t} />
    </>
  )
}

function View({ t }: { t: Snap }) {
  const date = cardDate(t.created_at)
  return (
    <figure className="my-2 max-w-[min(550px,100%)] min-w-0 [&_img]:max-w-full rounded-xl border bg-card p-3 text-card-foreground not-prose break-inside-avoid print:text-black">
      <Inner t={t} />
      {t.quote && (
        <div className="mt-2 rounded-lg border p-2.5 text-[13px]">
          <Inner t={t.quote} quoted />
        </div>
      )}
      <div className="mt-2 text-xs text-muted-foreground">
        <a href={t.url} target="_blank" rel="noopener noreferrer" className="!text-muted-foreground [&:not(:hover)]:!no-underline hover:!underline" onClick={(e) => e.stopPropagation()}>
          {date}
        </a>
        <span className="hidden print:inline"> · {t.url}</span>
      </div>
    </figure>
  )
}

export function Tweet({ href, children }: { href: string; children: ReactNode }) {
  const ref = tweetRef(href)
  const [snap, setSnap] = useState<Snap>()
  useEffect(() => {
    if (!ref) return
    let live = true
    void load(ref.id, ref.user).then((s) => live && setSnap(s))
    return () => {
      live = false
    }
  }, [ref?.id, ref?.user]) // eslint-disable-line react-hooks/exhaustive-deps
  return snap ? <View t={snap} /> : <>{children}</>
}
