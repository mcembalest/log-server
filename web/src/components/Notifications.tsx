import { useEffect, useId, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { currentSubscription, pushSupport, sendTest, subscribe, unsubscribe } from "@/lib/push"

// The contact card's Notifications switch: Web Push for each new gate, a decision waiting on the user (push.mjs).
// On an iPhone it works only from the Home Screen app, so in Safari it says how to get there instead.
export function Notifications() {
  const support = pushSupport()
  const id = useId()
  const [reg, setReg] = useState<ServiceWorkerRegistration>()
  const [key, setKey] = useState<string>()
  const [sub, setSub] = useState<PushSubscription | null>(null)
  const [busy, setBusy] = useState(false)
  // Everything the tap needs is fetched first, so subscribe() runs straight from the gesture.
  useEffect(() => {
    if (support !== "ok") return
    navigator.serviceWorker.ready.then(setReg)
    currentSubscription().then(setSub)
    fetch("/api/push/key").then((r) => r.json()).then((k) => setKey(k.key), () => {})
  }, [support])

  if (support === "homescreen") return <p className="text-note text-muted-foreground">Add log to the Home Screen first: Share → Add to Home Screen, then open it from there.</p>
  if (support === "unsupported") return <p className="text-note text-muted-foreground">This browser can't show notifications.</p>

  const on = !!sub && Notification.permission === "granted"
  const toggle = async (next: boolean) => {
    if (!reg || !key) return
    setBusy(true)
    try {
      if (next) setSub(await subscribe(reg, key))
      else if (sub) {
        await unsubscribe(sub)
        setSub(null)
      }
    } catch (e) {
      toast.error(Notification.permission === "denied" ? "Notifications are blocked for log. Allow them in Settings → Notifications → log." : `Couldn't turn notifications on: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  const test = async () => {
    const r = await sendTest().catch(() => undefined)
    if (!r || r.failed.length) toast.error(`Test failed${r ? `: ${r.failed[0]}` : ""}`)
  }
  return (
    <div className="flex items-center gap-3">
      <Switch id={id} aria-label="Notify me" checked={on} disabled={busy || !reg || !key} onCheckedChange={toggle} />
      <label htmlFor={id} className="text-sm">When a decision waits on you</label>
      {on && (
        <Button variant="link" className="ml-auto h-auto p-0 text-xs font-normal text-muted-foreground" onClick={test}>
          Test
        </Button>
      )}
    </div>
  )
}
