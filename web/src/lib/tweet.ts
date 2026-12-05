// What a tweet card needs from a snapshot (tweets.mjs), shared by the web card and share/build.mjs (node strips the types,
// so this stays erasable TypeScript with no imports).

export type Facet = { type: string; indices: [number, number]; original?: string; display?: string; replacement?: string }
export type Piece = { text: string; href?: string }

// A tweet link on its own: https://x.com/<user>/status/<id>, twitter.com too, with an optional query string.
const TWEET_URL = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(\w{1,15})\/status\/(\d{5,25})\/?(?:\?[^#\s]*)?$/
export const tweetRef = (href: unknown): { user: string; id: string } | undefined => {
  const m = typeof href === "string" ? TWEET_URL.exec(href.trim()) : null
  return m ? { user: m[1], id: m[2] } : undefined
}

// raw_text arrives HTML-escaped from X ("&gt;"), and its facet indices count that escaped text, so pieces() splits first and
// decodes each piece after.
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
export const decodeEntities = (s: string): string =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (m, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? m
    const n = hex ? parseInt(hex, 16) : Number(dec)
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m
  })

// raw_text expanded by its facets: t.co links as their display text linking to the real URL, @mentions and #tags as links to
// X, and the trailing pic.x.com link (a "media" facet) dropped. Only the text inside display_text_range is kept, so a reply's
// leading @mentions are dropped as on x.com. Facet indices count code points, not UTF-16 units.
export function pieces(raw: { text?: string; display_text_range?: [number, number]; facets?: Facet[] } | undefined, fallback = ""): Piece[] {
  const all = Array.from(raw?.text ?? fallback)
  const r = raw?.display_text_range
  const lo = r ? Math.max(0, r[0]) : 0
  const chars = r ? all.slice(0, Math.max(lo, r[1])) : all
  const out: Piece[] = []
  let at = lo
  const plain = (to: number) => {
    if (to > at) out.push({ text: decodeEntities(chars.slice(at, to).join("")) })
    at = Math.max(at, to)
  }
  for (const f of [...(raw?.facets ?? [])].sort((a, b) => a.indices[0] - b.indices[0])) {
    const [from, to] = f.indices
    if (from < at || to > chars.length) continue
    plain(from)
    at = to
    if (f.type === "media") continue
    if (f.type === "url") out.push({ text: f.display ?? f.original ?? decodeEntities(chars.slice(from, to).join("")), href: f.replacement ?? f.original })
    else if (f.type === "mention") out.push({ text: `@${f.original}`, href: `https://x.com/${f.original}` })
    else if (f.type === "hashtag") out.push({ text: `#${f.original}`, href: `https://x.com/hashtag/${f.original}` })
    else out.push({ text: decodeEntities(chars.slice(from, to).join("")) })
  }
  plain(chars.length)
  const first = out[0]
  if (first && !first.href) first.text = first.text.replace(/^\s+/, "")
  if (first && !first.text) out.shift()
  const last = out.at(-1)
  if (last && !last.href) last.text = last.text.replace(/\s+$/, "")
  if (last && !last.text) out.pop()
  return out
}

// "25 Nov 2026", in UTC so a card reads the same wherever it is rendered.
export const cardDate = (created_at: string): string => {
  const d = new Date(created_at)
  if (Number.isNaN(d.getTime())) return ""
  return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()}`
}
