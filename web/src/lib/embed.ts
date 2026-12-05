// The embed origin (origin.mjs, briefs/BRIEF-origin-split.md): log serves what others wrote (an artifact's frame, a
// memo's embedded .tsx/.html, active /media files) from another origin than this view's, so nothing there runs with
// the view's authority. The server says where it is for this view (/api/origins: the same host at the embed port on
// localhost, the configured EMBED_ORIGIN on the tailnet); frames are fetched from there (CORS for this origin only)
// and shown as before, in a sandboxed srcdoc frame.
let base: Promise<string> | undefined

export const embedBase = () =>
  (base ??= fetch("/api/origins")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((o: { embed?: string | null }) => o.embed ?? "")
    .catch(() => {
      base = undefined // try again next time
      return ""
    }))

// GET a path (/api/artifacts/…/frame, /api/artifacts/embed?…) from the embed origin.
export const embedFetch = async (path: string) => fetch(`${await embedBase()}${path}`)
