// "Give log a secret…" (#secrets, from the contact card's More…): a token goes from this field to the macOS Keychain
// (service = the name, account log) and nowhere else. Not the chat, log.sqlite, a backup, log_state use or a log line.
// The value is read from the field when Save is tapped and the field is cleared in the same step. Server: secrets.mjs.
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Modal } from "@/components/Modal"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

type Stored = { name: string; at: number }
const NAME = /^[a-z0-9-]{1,40}$/
const HEAD = { "x-log-secret": "1", "content-type": "application/json" }
const when = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })

export function SecretsModal({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("cloudflare-api")
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [list, setList] = useState<Stored[] | undefined>()
  const load = useCallback(() => {
    fetch("/api/secrets")
      .then((r) => r.json())
      .then((d) => setList(d.secrets))
      .catch(() => setList([]))
  }, [])
  useEffect(load, [load])

  const ok = NAME.test(name) && value.trim() !== "" && !saving
  const save = async () => {
    if (!ok) return
    const body = JSON.stringify({ name, value })
    setValue("") // gone from state the moment it is sent
    setSaving(true)
    const r = await fetch("/api/secrets", { method: "POST", headers: HEAD, body }).catch(() => undefined)
    setSaving(false)
    if (r?.ok) {
      toast.success(`Stored ${name} in Keychain`)
      load()
    } else toast.error("Not stored", { description: "Paste it again and tap Save." })
  }
  const remove = async (n: string) => {
    const r = await fetch(`/api/secrets/${encodeURIComponent(n)}`, { method: "DELETE", headers: HEAD }).catch(() => undefined)
    if (r?.ok) load()
    else toast.error("Not deleted")
  }

  return (
    <Modal compact title="Give log a secret" sub="Goes to the Keychain, not the chat" onClose={onClose} data-modal="secrets">
      <form
        className="flex flex-col gap-4 p-4"
        data-use-ignore
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label className="flex flex-col gap-1.5 text-sm">
          Name
          <Input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} maxLength={40} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" aria-invalid={!NAME.test(name)} aria-label="Secret name" className="font-mono" />
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          Value
          <Input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-label="Secret value" placeholder="Paste it here" className="font-mono" />
        </label>
        <Button type="submit" disabled={!ok} className="self-start">
          Save
        </Button>
      </form>
      <div className="flex flex-col gap-1 border-t px-4 py-3">
        <div className="text-xs text-muted-foreground">Stored by log</div>
        {list?.length === 0 && <div className="text-sm text-muted-foreground">None yet.</div>}
        {list?.map((s) => (
          <div key={s.name} className="flex items-center gap-3 text-sm">
            <span className="min-w-0 flex-1 truncate font-mono">{s.name}</span>
            <span className="text-xs text-muted-foreground tabular-nums">{when(s.at)}</span>
            <Button size="sm" variant="ghost" onClick={() => remove(s.name)} aria-label={`Delete ${s.name}`}>
              Delete
            </Button>
          </div>
        ))}
      </div>
    </Modal>
  )
}
