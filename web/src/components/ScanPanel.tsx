// The Scan control panel, at /scan: every switch, mode and threshold of Scan.app (the CZUR page scanner, ~/Code/scan),
// changed live. Scan serves GET /state, POST /set, POST /action and an SSE /events on 127.0.0.1:4789; log.mjs proxies them
// as /api/scan/* (scan.mjs), so this works from the phone too. Scan sends the whole state on every change (a key pressed
// in the app arrives here as it happens), and the page never keeps a value of its own except while a change is on the way.
// Hand-rolled: this is a page, not a modal, because Scan opens it in its own window (⌘, in the app).
import { useCallback, useEffect, useState } from "react"
import { InfoIcon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { Toaster } from "@/components/ui/sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

type Value = boolean | number | string
type Schema = { group: string; type: "bool" | "number" | "choice" | "text"; default: Value; min?: number; max?: number; step?: number; options?: string[] }
type Tile = { id: string; label: string; ok: boolean; checked: boolean; issues: string[]; notes: string[]; manual: boolean; selected: boolean }
type Status = {
  camera: string
  scene: string
  cue: string
  event: string
  eventAt: string | null
  pages: number
  good: number
  total: number | null
  next: number
  name: string
  checking: number
  ocrReady: boolean
  problems: string[]
}
type ScanState = { settings: Record<string, Value>; schema: Record<string, Schema>; status: Status; tiles: Tile[] }

// What each setting is called and says. The line is always visible; the detail is in the tooltip.
type Row = {
  key: string
  title: string
  line: string
  detail: string
  unit?: (v: number) => string
  needs?: string // another switch this one only matters under
  choices?: Record<string, string>
  placeholder?: string
}
const GROUPS: { id: string; title: string; blurb: string; rows: Row[] }[] = [
  {
    id: "capture",
    title: "Capture",
    blurb: "When a page is taken.",
    rows: [
      {
        key: "auto",
        title: "Auto-capture",
        line: "Take each page by itself once it holds still.",
        detail: "Always off when Scan starts. Space, the foot pedal and the Capture button work whether this is on or off.",
      },
      {
        key: "holdTime",
        title: "Hold time",
        line: "How long a page must stay still before it is taken.",
        detail: "Shorter is faster but can catch a page that is still settling; longer is safer for a fanned stack.",
        unit: (v) => `${v.toFixed(1)} s`,
      },
      {
        key: "motionLimit",
        title: "Motion limit",
        line: "How much movement still counts as holding still.",
        detail:
          "The average brightness change between two looks of the camera (0–255). A resting page is under 0.5; a hand or a turning page is well over 3. Raise it if a flickering lamp keeps the page from counting as still.",
        unit: (v) => v.toFixed(1),
      },
      {
        key: "requireMove",
        title: "Wait for a page turn",
        line: "After a capture, take no more until something moves.",
        detail:
          "Stops a page that stays on the mat from being captured again and again (seven copies of one sheet). Turn it off only to re-shoot a page without lifting it.",
      },
      {
        key: "look",
        title: "Colour or grey",
        line: "How pages are saved, from the next capture on.",
        detail: "Colour keeps pen colours. Grey drops colour and adds contrast, which suits pencil and photocopies.",
        choices: { color: "Colour", gray: "Grey" },
      },
      {
        key: "total",
        title: "Page total",
        line: "How many pages the paper has. 0 means not set.",
        detail: "Scan also picks the total up from an “N of M” on a page, or when you type digits and Return in the app. The cue says Done once it is reached.",
        unit: (v) => (v ? String(v) : "not set"),
      },
      { key: "sound", title: "Capture sound", line: "Play the pop when a page is taken.", detail: "The white flash on the live view always shows." },
    ],
  },
  {
    id: "checks",
    title: "Checks",
    blurb: "What Scan looks at after each capture.",
    rows: [
      {
        key: "checkSharp",
        title: "Blur check",
        line: "Flag pages that are out of focus.",
        detail: "A flagged page makes the cue ask you to flip back and hold it again.",
      },
      {
        key: "sharpLimit",
        title: "Blur limit",
        line: "A page sharper than this passes.",
        detail: "The 99.5th percentile of edge strength on the text. Sharp pages read about 150–370, a blurred one 15–45. Default 90.",
        needs: "checkSharp",
        unit: (v) => String(Math.round(v)),
      },
      {
        key: "checkCrop",
        title: "Crop check",
        line: "Flag pages cut off by the camera view or oddly shaped.",
        detail: "A page running along the edge of the view is cut off. A page that is not roughly letter or A4 shaped is odd.",
      },
      {
        key: "checkGlare",
        title: "Glare check",
        line: "Flag pages with a blown-out patch of white.",
        detail: "More than 3% of the page pure white, usually a reflection of the lamp.",
      },
      {
        key: "checkHands",
        title: "Hand check",
        line: "Flag pages with a hand on them.",
        detail: "Skin-coloured pixels over 1.5% of the page.",
      },
      {
        key: "skipBlank",
        title: "Skip blank sides",
        line: "Do not capture a side with nothing on it.",
        detail: "Less than 0.2% ink. A blurred page has smudge, so it is not mistaken for blank.",
      },
      {
        key: "readNumbers",
        title: "Read page numbers",
        line: "Find each printed page number to put pages in order.",
        detail:
          "Looks in the footer centre and the header corners. Switched off, the text is still read for the searchable PDF, and pages are numbered in the order taken.",
      },
      {
        key: "autoOrient",
        title: "Auto-orient",
        line: "Turn sideways or upside-down pages upright.",
        detail: "Reads the text to find which way is up. Switched off, pages are saved the way they lay on the mat (R still rotates the last one).",
      },
      {
        key: "skipSame",
        title: "Skip repeats",
        line: "Do not capture a sheet Scan already has.",
        detail:
          "Printed pages are compared by their word pairs, handwriting and drawings by the picture. Switched off, only “Wait for a page turn” stops the same page being taken twice.",
      },
      {
        key: "sameThreshold",
        title: "Repeat threshold",
        line: "How alike two shots must be to count as one sheet.",
        detail: "The same sheet scores about 0.99, different pages of one paper up to about 0.84. Default 0.85; lower catches more repeats and risks skipping a real page.",
        needs: "skipSame",
        unit: (v) => v.toFixed(2),
      },
    ],
  },
  {
    id: "output",
    title: "Output",
    blurb: "Where a finished scan goes and how big it is.",
    rows: [
      {
        key: "savePanel",
        title: "Ask where to save",
        line: "Show the save dialog on the Mac when you finish.",
        detail:
          "Off, Scan saves straight into the folder below, never replaces a file (it numbers the name, name-2.pdf), then starts the next paper. The finished run is kept as run-discarded until the next one.",
      },
      {
        key: "saveDir",
        title: "Save folder",
        line: "Where saves go. Empty means the folder you last saved to.",
        detail: "In ~/Ref/reading a scan goes to <name>/annotated.pdf beside the clean copy; anywhere else it is <name>.pdf.",
        placeholder: "last-used folder",
      },
      {
        key: "jpegQuality",
        title: "JPEG quality",
        line: "Higher is sharper, and the PDF is bigger.",
        detail: "About 0.3–1 MB a page at the default of 50.",
        unit: (v) => String(Math.round(v * 100)),
      },
      {
        key: "pdfDPI",
        title: "PDF resolution",
        line: "Pixels per inch, which sets how large a page is in the PDF.",
        detail: "The camera gives 4160 pixels across an A3 bed, about 340 dpi, so pages come out near real size.",
        unit: (v) => `${Math.round(v)} dpi`,
      },
      {
        key: "resume",
        title: "Resume prompt",
        line: "What Scan does at launch when an unsaved scan is waiting.",
        detail: "Applies the next time Scan starts. Start new keeps a copy of the old run in run-discarded.",
        choices: { ask: "Ask", resume: "Resume", new: "Start new" },
      },
    ],
  },
  {
    id: "hardware",
    title: "Hardware",
    blurb: "The pedal and the live view.",
    rows: [
      {
        key: "pedal",
        title: "Foot pedal",
        line: "Capture with the pedal. On a page already captured it saves.",
        detail: "The pedal is read while the camera streams. Off, presses are ignored.",
      },
      {
        key: "overlay",
        title: "Page outline",
        line: "Draw the green outline around the page in the live view.",
        detail: "Only the drawing: page detection still runs for capture either way.",
      },
    ],
  },
]

const ago = (iso: string | null) => {
  if (!iso) return ""
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 5 ? "just now" : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
}

// The state, kept live: one GET for the first paint, then the event stream. Scan being down is a plain state here, not an error.
function useScan() {
  const [state, setState] = useState<ScanState | null>(null)
  const [running, setRunning] = useState<boolean | null>(null)
  useEffect(() => {
    let gone = false
    let es: EventSource | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    const down = () => {
      if (gone) return
      setRunning(false)
      es?.close()
      retry = setTimeout(connect, 2000)
    }
    const connect = () => {
      fetch("/api/scan/state")
        .then((r) => (r.ok ? r.json() : Promise.reject(r)))
        .then((s: ScanState) => {
          if (gone) return
          setState(s)
          setRunning(true)
          es = new EventSource("/api/scan/events")
          es.onmessage = (e) => !gone && (setState(JSON.parse(e.data)), setRunning(true))
          es.onerror = down // Scan quit, or log restarted: wait for it to come back
        })
        .catch(down)
    }
    connect()
    return () => {
      gone = true
      es?.close()
      clearTimeout(retry)
    }
  }, [])
  return { state, running, setState }
}

async function post(path: string, body: object) {
  const r = await fetch(`/api/scan/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  return { ok: r.ok, status: r.status, ...j } as { ok: boolean; status: number; message?: string; errors?: Record<string, string>; state?: ScanState; running?: boolean }
}

function Control({ row, schema, value, disabled, set }: { row: Row; schema: Schema; value: Value; disabled: boolean; set: (k: string, v: Value) => void }) {
  const [draft, setDraft] = useState<number | null>(null) // a slider being dragged, sent on release
  const [text, setText] = useState<string | null>(null) // a field being typed in, sent on Enter or blur
  if (schema.type === "bool") return <Switch checked={value as boolean} disabled={disabled} onCheckedChange={(v) => set(row.key, v)} aria-label={row.title} />
  if (schema.type === "choice")
    return (
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={value as string}
        disabled={disabled}
        onValueChange={(v) => v && set(row.key, v)}
        aria-label={row.title}
      >
        {schema.options!.map((o) => (
          <ToggleGroupItem key={o} value={o} className="px-2.5 text-xs">
            {row.choices?.[o] ?? o}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    )
  if (schema.type === "text")
    return (
      <Input
        className="h-8 w-full text-base sm:w-56 sm:text-sm"
        value={text ?? (value as string)}
        placeholder={row.placeholder}
        disabled={disabled}
        aria-label={row.title}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        onBlur={() => {
          if (text !== null && text !== value) set(row.key, text)
          setText(null)
        }}
      />
    )
  // number: a slider with the value beside it; "total" is a count you type, so it is a field
  const n = draft ?? (value as number)
  const shown = row.unit ? row.unit(n) : String(n)
  if (row.key === "total")
    return (
      <Input
        type="number"
        inputMode="numeric"
        min={schema.min}
        max={schema.max}
        className="h-8 w-20 text-base sm:text-sm"
        value={text ?? String(value)}
        disabled={disabled}
        aria-label={row.title}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        onBlur={() => {
          const v = Number(text)
          if (text !== null && text !== "" && v !== value) set(row.key, v)
          setText(null)
        }}
      />
    )
  return (
    <div className="flex w-full items-center gap-3 sm:w-56">
      <Slider
        className="flex-1"
        min={schema.min}
        max={schema.max}
        step={schema.step}
        value={[n]}
        disabled={disabled}
        aria-label={row.title}
        onValueChange={([v]) => setDraft(v)}
        onValueCommit={([v]) => {
          setDraft(null)
          if (v !== value) set(row.key, v)
        }}
      />
      <span className="w-14 text-right font-mono text-xs text-muted-foreground tabular-nums">{shown}</span>
    </div>
  )
}

function SettingRow({ row, state, set }: { row: Row; state: ScanState; set: (k: string, v: Value) => void }) {
  const schema = state.schema[row.key]
  if (!schema) return null
  const blocked = row.needs ? !state.settings[row.needs] : false
  return (
    <div className={cn("flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6", blocked && "opacity-50")}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* focusable so a tap on the phone opens the detail, as hover does on the laptop */}
          <div tabIndex={0} className="min-w-0 flex-1 cursor-help rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
            <div className="text-sm font-medium">{row.title}</div>
            <div className="text-note text-muted-foreground">{row.line}</div>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" align="start" className="max-w-xs text-xs leading-snug">
          {row.detail}
        </TooltipContent>
      </Tooltip>
      <div className="shrink-0 sm:flex sm:justify-end">
        <Control row={row} schema={schema} value={state.settings[row.key]} disabled={blocked} set={set} />
      </div>
    </div>
  )
}

export default function ScanPanel() {
  const { state, running, setState } = useScan()
  const [confirm, setConfirm] = useState<null | { kind: "save" | "new"; text: string }>(null)
  const [, tick] = useState(0)

  useEffect(() => {
    document.title = "Scan"
    const dark = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () => document.documentElement.classList.toggle("dark", dark.matches)
    apply()
    dark.addEventListener("change", apply)
    const t = setInterval(() => tick((n) => n + 1), 15_000) // keeps “2 min ago” honest
    return () => (dark.removeEventListener("change", apply), clearInterval(t))
  }, [])

  const set = useCallback(
    async (key: string, value: Value) => {
      setState((s) => s && { ...s, settings: { ...s.settings, [key]: value } }) // show it now; Scan's answer replaces it
      const r = await post("set", { [key]: value }).catch(() => ({ ok: false, status: 0 }) as Awaited<ReturnType<typeof post>>)
      if (r.state) setState(r.state)
      if (!r.ok) toast.error(r.errors?.[key] ?? (r.status === 503 ? "Scan isn't running" : "Scan didn't take that"))
    },
    [setState],
  )

  const act = useCallback(
    async (action: string, args: object = {}, quiet = false) => {
      const r = await post("action", { action, ...args }).catch(() => ({ ok: false, status: 0 }) as Awaited<ReturnType<typeof post>>)
      if (r.state) setState(r.state)
      if (!r.ok && r.status === 409 && action === "finish" && !("force" in args)) setConfirm({ kind: "save", text: r.message ?? "" })
      else if (!r.ok && r.status === 409 && action === "new-run" && !("force" in args)) setConfirm({ kind: "new", text: r.message ?? "" })
      else if (!r.ok) toast.error(r.message ?? (r.status === 503 ? "Scan isn't running" : "Scan didn't do that"))
      else if (!quiet && r.message) toast(r.message)
    },
    [setState],
  )

  const st = state?.status
  const selected = state?.tiles.find((t) => t.selected)

  return (
    <div className="min-h-svh bg-background text-foreground">
      <Toaster position="top-center" />
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 py-6 sm:py-10">
        <header className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold">Scan</h1>
            {running !== null && (
              <Badge variant={running ? "secondary" : "outline"} className="font-normal">
                {running ? "Connected" : "Not running"}
              </Badge>
            )}
          </div>
          <p className="text-note text-muted-foreground">Switches and thresholds for Scan.app. A change takes effect at once, and a key pressed in the app shows up here.</p>
        </header>

        {running === null && <p className="text-sm text-muted-foreground">Looking for Scan…</p>}

        {running === false && (
          <div className="rounded-lg border p-4">
            <p className="text-sm font-medium">Scan isn’t running.</p>
            <p className="mt-1 text-note text-muted-foreground">
              Open Scan.app on the Mac. This page connects by itself within a couple of seconds,.
            </p>
          </div>
        )}

        {state && st && (
          <>
            <section aria-label="Now" className={cn("flex flex-col gap-3 rounded-lg border p-4", running === false && "opacity-50")}>
              <p className="text-sm">
                <span className="font-medium">{st.cue || "…"}</span>
              </p>
              <p className="text-note text-muted-foreground">
                Camera {st.camera}. {st.pages === 0 ? "No pages yet" : `${st.good} of ${st.total ?? st.pages} page${(st.total ?? st.pages) === 1 ? "" : "s"} ✓`}
                {st.checking > 0 && `, checking ${st.checking}`}
                {st.name && `. Named ${st.name}`}.{!st.ocrReady && " Text reading is still warming up."}
                {st.event && ` Last: ${st.event}${st.eventAt ? ` (${ago(st.eventAt)})` : ""}.`}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={running === false} onClick={() => act("capture", {}, true)}>
                  Capture
                </Button>
                <Button size="sm" variant="outline" disabled={running === false || st.pages === 0} onClick={() => act("finish")}>
                  Save…
                </Button>
                <Button size="sm" variant="outline" disabled={running === false || st.pages === 0} onClick={() => act("rotate", {}, true)}>
                  Rotate last
                </Button>
                <Button size="sm" variant="outline" disabled={running === false || st.pages === 0} onClick={() => act("delete-selected", {}, true)}>
                  {selected ? `Delete ${selected.label}` : "Delete last"}
                </Button>
                <Button size="sm" variant="outline" disabled={running === false} onClick={() => act("new-run")}>
                  New run
                </Button>
              </div>
              {state.tiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5" aria-label="Pages">
                  {state.tiles.map((t) => (
                    <Tooltip key={t.id}>
                      <TooltipTrigger asChild>
                        <Button
                          size="sm"
                          variant={t.selected ? "default" : "outline"}
                          className="h-7 gap-1 px-2 text-xs"
                          disabled={running === false}
                          onClick={() => act("select", { id: t.id }, true)}
                        >
                          {t.label}
                          {!t.checked ? "…" : t.issues.length ? <TriangleAlertIcon className="size-3 text-orange-500" /> : t.notes.length ? "?" : "✓"}
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent className="text-xs">
                        {!t.checked ? "Checking…" : [...t.issues, ...t.notes].join(", ") || "Checked, no problems"}
                        {t.manual && " (page number typed by hand)"}
                        {" · click to select it for Delete"}
                      </TooltipContent>
                    </Tooltip>
                  ))}
                </div>
              )}
            </section>

            <Tabs defaultValue="capture" className={cn(running === false && "pointer-events-none opacity-50")}>
              <TabsList className="w-full">
                {GROUPS.map((g) => (
                  <TabsTrigger key={g.id} value={g.id}>
                    {g.title}
                  </TabsTrigger>
                ))}
              </TabsList>
              {GROUPS.map((g) => (
                <TabsContent key={g.id} value={g.id} className="mt-3">
                  <p className="flex items-center gap-1.5 text-note text-muted-foreground">
                    <InfoIcon className="size-3.5" />
                    {g.blurb} Hover or press a name for the detail.
                  </p>
                  <div className="divide-y">
                    {g.rows.map((r) => (
                      <SettingRow key={r.key} row={r} state={state} set={set} />
                    ))}
                  </div>
                </TabsContent>
              ))}
            </Tabs>

            <p className="text-meta text-muted-foreground">
              Saved settings come back at the next launch, except auto-capture, which always starts off.
            </p>
          </>
        )}
      </main>

      <AlertDialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.kind === "save" ? "Not everything is ✓" : "Start a new run?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === "save"
                ? `${confirm.text.replace(/^not everything is ✓: /, "")}. Save anyway?`
                : `${confirm?.text.replace("; send force to drop them", "")}. They are kept as run-discarded until the next new run.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{confirm?.kind === "save" ? "Keep scanning" : "Cancel"}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const k = confirm?.kind
                setConfirm(null)
                void act(k === "save" ? "finish" : "new-run", { force: true })
              }}
            >
              {confirm?.kind === "save" ? "Save anyway" : "Start new"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
