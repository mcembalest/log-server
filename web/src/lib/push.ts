// Web Push (server: push.mjs, which pushes each new gate). The service worker (public/sw.js) shows the notifications
// and opens the gate's todo when one is tapped; this registers it, and subscribes from the contact card.

// This view, on the events stream (artifacts.mjs keeps which artifact each view has open).
export const viewId = Math.random().toString(36).slice(2, 12)
export const eventsUrl = () => `/api/events?view=${viewId}`

// A tapped notification while log is open: the service worker posts its url here, and its #todo/<id> opens the modal.
export function startPush() {
  if (!("serviceWorker" in navigator)) return
  navigator.serviceWorker.register("/sw.js").catch(() => {})
  navigator.serviceWorker.addEventListener("message", (e) => {
    const hash = typeof e.data?.open === "string" ? new URL(e.data.open, location.origin).hash : ""
    if (hash) location.hash = hash
  })
}

const ios = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true
// "ok", or why the switch can't work here.
export const pushSupport = (): "ok" | "homescreen" | "unsupported" =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
    ? "ok"
    : ios() && !standalone()
      ? "homescreen"
      : "unsupported"

export const currentSubscription = async () => {
  const reg = await navigator.serviceWorker.ready
  return reg.pushManager.getSubscription()
}

const post = (path: string, body: unknown) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

// Called straight from the tap (iOS asks for permission only from a user gesture), with the key fetched beforehand.
export async function subscribe(reg: ServiceWorkerRegistration, key: string) {
  const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw })
  const r = await post("/api/push/subscribe", sub.toJSON())
  if (!r.ok) throw new Error(`log answered ${r.status}`)
  return sub
}
export async function unsubscribe(sub: PushSubscription) {
  await post("/api/push/unsubscribe", { endpoint: sub.endpoint })
  await sub.unsubscribe()
}
export const sendTest = async (): Promise<{ sent: number; failed: string[] }> => (await post("/api/push/test", {})).json()
