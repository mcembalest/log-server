// Saving a file from the reader without ever navigating log away from itself (the user's iPhone, 11-17 08:57: a plain
// download link opened the PDF in place in the home-screen app, with no way back and no file saved).
// - Where the share sheet takes files (iOS, Android): navigator.share({ files }), whose sheet has Save to Files. The
//   share needs the tap's user activation, so the file is fetched ahead (prepare(), when the button shows) and shared
//   synchronously on the tap; if it isn't ready yet, the tap opens it in a new browser tab instead.
// - Elsewhere (Mac, desktop browsers): an <a download> to ?download=1 (Content-Disposition: attachment), in a new tab
//   when it can't download, so the log view itself is never replaced.
import { fileUrl } from "@/lib/files"

const ready = new Map<string, File>()
const shareable = () => typeof navigator !== "undefined" && "canShare" in navigator && /iPhone|iPad|iPod|Android/.test(navigator.userAgent)
const withDownload = (url: string) => `${url}${url.includes("?") ? "&" : "?"}download=1`

// Any URL log serves (a file, an artifact's PDF), saved as `name`.
export function prepareUrl(url: string, name: string) {
  if (!shareable() || ready.has(url)) return
  fetch(url)
    .then((r) => (r.ok ? r.blob() : Promise.reject()))
    .then((b) => {
      const f = new File([b], name, { type: b.type || "application/octet-stream" })
      if (navigator.canShare({ files: [f] })) ready.set(url, f)
    })
    .catch(() => {})
}

export function downloadUrl(url: string, name: string) {
  const f = ready.get(url)
  if (shareable()) {
    if (f) {
      navigator.share({ files: [f] }).catch(() => {})
      return
    }
    window.open(url, "_blank", "noopener")
    return
  }
  const a = document.createElement("a")
  a.href = withDownload(url)
  a.download = name
  a.target = "_blank"
  a.rel = "noopener"
  document.body.append(a)
  a.click()
  a.remove()
}

export const prepare = (path: string) => prepareUrl(fileUrl(path), path.split("/").pop()!)
export const download = (path: string) => downloadUrl(fileUrl(path), path.split("/").pop()!)
