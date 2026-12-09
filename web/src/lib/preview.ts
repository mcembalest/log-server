// Preview flags from a link, so a before/after gate opens the same way in every client: the Mac app (its own
// WKWebView store, no devtools), desktop Safari/Chrome and the iPhone PWA (UI.md §Rules 9).
//   /?preview=latent#teach/log     turns latent on (localStorage.latent = "1") on this client, then opens the hash
//   /?preview=latent,hw            several at once
//   /?preview=nav:0                sets a value (nav = "0": the old views)
//   /?preview=-latent              turns it off (removes the key)
//   /?preview=a.b                  a dotted key too
// The query is dropped from the address once applied. Imported first in main.tsx: flags are read when their modules
// load (e.g. components/nav/flag.ts), so this must run before App's imports do.
try {
  const url = new URL(location.href)
  const list = url.searchParams.get("preview")
  if (list !== null) {
    for (const item of list.split(",")) {
      const m = /^(-)?([a-z0-9.]+)(?::([a-z0-9]+))?$/i.exec(item.trim())
      if (!m) continue
      // eslint-disable-next-line no-restricted-properties -- developer switches, per device, read before any view loads
      if (m[1]) localStorage.removeItem(m[2])
      // eslint-disable-next-line no-restricted-properties -- developer switches, per device, read before any view loads
      else localStorage.setItem(m[2], m[3] ?? "1")
    }
    url.searchParams.delete("preview")
    history.replaceState(history.state, "", url.pathname + url.search + url.hash)
  }
} catch {
  // no storage (private mode) or no history: the link just opens the page as it is
}

// A flag set this way, read once when a module loads (after the link above applied it): on when it is "1".
//   latent   on by default (App.tsx latentOn); latent:0 turns the folding off on this client
// A flag on by default: on unless this device set it to "0" (pages:0).
export const previewDefaultOn = (key: string) => {
  try {
    // eslint-disable-next-line no-restricted-properties -- developer switches, per device, read before any view loads
    return localStorage.getItem(key) !== "0"
  } catch {
    return true
  }
}
export const previewOn = (key: string) => {
  try {
    // eslint-disable-next-line no-restricted-properties -- developer switches, per device, read before any view loads
    return localStorage.getItem(key) === "1"
  } catch {
    return false
  }
}
