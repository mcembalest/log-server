// log's service worker: Web Push only (push.mjs on the server). No fetch handler and no caching, so every view still
// loads the newest build and reloads itself after `bun run build`.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))

self.addEventListener("push", (e) => {
  let d = {}
  try {
    d = e.data ? e.data.json() : {}
  } catch {
    d = { body: e.data?.text() }
  }
  // A gate's tag is its own (gate-<id>), so one gate's notification never replaces another's.
  e.waitUntil(
    self.registration.showNotification(d.title || "log", {
      body: d.body || "",
      tag: d.tag || "log",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: d.url || "/" },
    }),
  )
})

// Tap: an open log window is focused and told the url (lib/push.ts opens its #todo/<id>); with none, one opens there.
self.addEventListener("notificationclick", (e) => {
  e.notification.close()
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => new URL(c.url).origin === self.location.origin)
      // ?via=push: the new view records that a notification opened it (lib/use.ts), then drops it from the address.
      const fresh = new URL(url)
      fresh.searchParams.set("via", "push")
      return open ? open.focus().then((c) => (c ?? open).postMessage({ open: url })) : self.clients.openWindow(fresh.href)
    }),
  )
})
