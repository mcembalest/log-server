import { openModal } from "@/lib/modals"

// Which links and paths in the chat open the file viewer, and how to open it. Kept tiny: it is in the main bundle,
// while the viewer itself (components/FileViewer) loads only when something is opened.

// A path log may write: ~/… or /Users/<me>/…, under one of the roots the server lets the view read.
const ROOTED = /^(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.rexcel|Ref(?:erence)?|Work)(?:\/[^\s`'"<>]*)?$/
// "file.ts:12" or "file.ts:12:3" — the viewer jumps to the line.
const LINE = /:(\d+)(?::\d+)?$/

export type FileTarget = { path: string; line?: number }

function fromPath(text: string): FileTarget | undefined {
  let path = text.trim()
  let line: number | undefined
  const m = LINE.exec(path)
  if (m) {
    line = Number(m[1])
    path = path.slice(0, m.index)
  }
  path = path.replace(/[.,;:)]+$/, "")
  return ROOTED.test(path) ? { path, line } : undefined
}

// Hosts that are this log server: the page's own, localhost:4747, or a tailnet name for it.
const ours = (u: URL) => u.host === location.host || /^(localhost|127\.0\.0\.1):4747$/.test(u.host) || u.hostname.endsWith(".ts.net")
const IMAGE = /\.(jpe?g|png|gif|webp|avif|svg)$/i

// A link's href, or a link's text, or inline code: the file it names, if the viewer should open it.
export function fileTarget(s: string | undefined, { images = true } = {}): FileTarget | undefined {
  if (!s) return undefined
  if (s.startsWith("~/") || s.startsWith("/Users/") || s.startsWith("/home/")) {
    try {
      return fromPath(decodeURI(s))
    } catch {
      return fromPath(s)
    }
  }
  let u: URL
  try {
    u = new URL(s, location.href)
  } catch {
    return undefined
  }
  if (!/^https?:$/.test(u.protocol) || !ours(u)) return undefined
  if (u.pathname === "/api/file") {
    const path = u.searchParams.get("path")
    return path ? { path } : undefined
  }
  const media = /^\/media\/([^/]+)$/.exec(u.pathname)
  if (media && (images || !IMAGE.test(media[1]))) return { path: `/media/${decodeURIComponent(media[1])}` }
  return undefined
}

// A modal at #file/<path> (lib/modals); ~/Ref is the Library, #library.
export function openFile(target: FileTarget | string) {
  const t = typeof target === "string" ? { path: target } : target
  openModal({ kind: "file", path: t.path, line: t.line })
}

// The URL the bytes of a viewer path come from.
export const fileUrl = (path: string) => `/api/file?path=${encodeURIComponent(path)}`

// The folder a path is in, and a path relative to a file resolved against it ("./a.md", "../b/c.md", "d.png").
export const dirname = (path: string) => path.replace(/\/[^/]*$/, "") || "/"
export function resolveFrom(file: string, rel: string): string {
  if (rel.startsWith("/") || rel.startsWith("~")) return rel
  // /media/x is a name in the media folder; its neighbours are too.
  const parts = (file.startsWith("/media/") ? "/media" : dirname(file)).split("/")
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length > 1) parts.pop()
    }
    else parts.push(seg)
  }
  return parts.join("/")
}
