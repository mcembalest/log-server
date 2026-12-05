// One part of How Log works' pictures, at #teach/<tab>/<part>: the one renderer for every part modal,
// drawn from its entry in ./parts.ts. Its name, a line or two, a small picture of its inside where it has one (each
// inner part opens its own modal, over this one), then its links: other parts, tabs, the code (file#symbol, opened in
// the file viewer at the symbol's line, found when it is opened, so nothing goes stale), the memo and the commits. ‹ steps out one level; close (and Esc) closes every part back to the tab.
import { ChevronRight, FileCode2, GitCommitHorizontal, NotebookText } from "lucide-react"
import { Modal } from "@/components/Modal"
import { Button } from "@/components/ui/button"
import { fileUrl } from "@/lib/files"
import { closeParts, openModal, openPart, openTeach } from "@/lib/modals"
import { LESSONS, type Tab } from "@/lib/teach"
import { cn } from "@/lib/utils"
import { fileOf, type Kind, type Link, PART } from "./parts"

// Each kind drawn the way the pictures draw it (kit.tsx SHAPE, Conv): running outlined, on disk tinted, outside this
// Mac dotted, a conversation in the accent, a crossing as an arrow.
// The dark: twins override the stock outline Button's own dark border and fill (button.tsx), so a kind reads in both themes.
const KIND: Record<Kind, string> = {
  run: "border-foreground/45 bg-transparent dark:border-foreground/45 dark:bg-transparent",
  disk: "border-foreground/25 bg-foreground/[0.045] dark:border-foreground/25 dark:bg-foreground/[0.045]",
  outside: "border-dotted border-foreground/45 bg-transparent dark:border-foreground/45 dark:bg-transparent",
  conv: "border-brand bg-brand/[0.07] dark:border-brand dark:bg-brand/[0.07]",
  loose: "border-dashed border-brand bg-transparent dark:border-brand dark:bg-transparent",
  cross: "border-dashed border-foreground/25 bg-transparent dark:border-foreground/25 dark:bg-transparent",
}

// A code link opens its file at the symbol: the first line that defines it (a function, const, export, TLA+ definition
// or heading), else the first line naming it as a word, else the top of the file.
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
function symbolLine(text: string, sym: string): number | undefined {
  const lines = text.split("\n")
  const e = esc(sym)
  const def = new RegExp(`^\\s*(?:#+\\s+${e}\\s*$|(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class|type|local function|func)\\s+${e}\\b|${e}(?:\\([^)]*\\))?\\s*==|${e}\\s*\\(\\)\\s*\\{)`)
  const word = new RegExp(`(?<![\\w$])${e}(?![\\w$])`)
  const i = lines.findIndex((l) => def.test(l))
  const j = i >= 0 ? i : lines.findIndex((l) => word.test(l))
  return j >= 0 ? j + 1 : undefined
}
async function openCode(l: { file: string; sym?: string }) {
  const { path } = fileOf(l)
  let line: number | undefined
  if (l.sym) {
    const text = await fetch(fileUrl(path), { cache: "no-store" })
      .then((r) => (r.ok ? r.text() : ""))
      .catch(() => "")
    line = symbolLine(text, l.sym)
  }
  openModal({ kind: "file", path, line })
}

const tabTitle = (t: string) => LESSONS.find((l) => l.topic === t)?.title ?? t
const tabShort = (t: string) => LESSONS.find((l) => l.topic === t)?.short ?? t

export default function PartModal({ id, onClose }: { id: string; onClose: () => void }) {
  const p = PART.get(id)
  const tab = id.split("/")[0] as Tab
  if (!p)
    return (
      <Modal title="Not found" back={onClose} onClose={closeParts} data-modal="part">
        <p className="p-5 text-sm text-muted-foreground">No part {id}.</p>
      </Modal>
    )
  const links = p.links ?? []
  const parts = links.filter((l): l is { part: string } => "part" in l)
  const tabs = links.filter((l): l is { tab: string } => "tab" in l)
  const code = links.filter((l): l is Extract<Link, { file: string }> => "file" in l)
  const memos = links.filter((l): l is { memo: string } => "memo" in l)
  const commits = links.filter((l): l is { commit: string; subject: string } => "commit" in l)
  return (
    <Modal title={p.name} sub={p.sub} back={onClose} lesson={tab} onClose={closeParts} data-modal="part" data-part={id}>
      <div className="flex flex-col gap-5 px-5 pt-4 pb-8 sm:px-6">
        <div className="flex max-w-xl flex-col gap-1.5 text-sm leading-relaxed text-muted-foreground">
          {p.lines.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
        {p.inside && (
          <figure className={cn("flex flex-col gap-3 rounded-2xl border-[1.5px] p-3", KIND[p.kind ?? "run"])} aria-label={`Inside ${p.name}`}>
            <figcaption className="font-mono text-xs font-semibold">{p.name}</figcaption>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2">
              {p.inside.map((c) => (
                <Inner key={c} id={c} />
              ))}
            </div>
          </figure>
        )}
        {(parts.length > 0 || tabs.length > 0) && (
          <div className="flex flex-wrap gap-2">
            {parts.map(({ part }) => (
              <Button key={part} variant="outline" size="sm" className="rounded-full font-mono" onClick={() => openPart(part)} data-part-link={part}>
                {PART.get(part)?.name ?? part}
                {/* A part another tab explains says which, so log.sqlite here and log.sqlite there don't read as a loop. */}
                {part.split("/")[0] !== tab && <span className="font-sans text-muted-foreground">· {tabShort(part.split("/")[0])}</span>}
              </Button>
            ))}
            {tabs.map(({ tab: t }) => (
              <Button key={t} variant="outline" size="sm" className="rounded-full" onClick={() => openTeach(t as Tab)} data-tab-link={t}>
                {tabTitle(t)} tab <ChevronRight />
              </Button>
            ))}
          </div>
        )}
        {(code.length > 0 || memos.length > 0 || commits.length > 0) && (
          <ul className="flex flex-col gap-2 text-xs text-muted-foreground">
            {code.map((l) => (
              <li key={`${l.file}#${l.sym ?? ""}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {l.does && <span className="text-note text-foreground">{l.does}</span>}
                <Button variant="link" size="sm" className="h-7 px-0 font-mono text-xs text-muted-foreground" onClick={() => void openCode(l)}>
                  <FileCode2 />
                  {l.file.replace(/^.*node_modules\//, "")}
                  {l.sym ? `#${l.sym}` : ""}
                </Button>
              </li>
            ))}
            {memos.map(({ memo }) => (
              <li key={memo}>
                <Button variant="link" size="sm" className="h-7 px-0 text-xs text-muted-foreground" onClick={() => openModal({ kind: "file", ...fileOf({ file: memo }) })}>
                  <NotebookText />
                  the memo, {memo}
                </Button>
              </li>
            ))}
            {commits.map((c) => (
              <li key={c.commit} className="flex min-h-7 items-center gap-2">
                <GitCommitHorizontal className="size-3.5 shrink-0" />
                <span className="font-mono">{c.commit}</span>
                <span className="min-w-0">{c.subject}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  )
}

// An inner part: drawn as its kind, its name and a few words, and a link to its own modal.
function Inner({ id }: { id: string }) {
  const c = PART.get(id)
  const kind = c?.kind ?? "run"
  return (
    <Button
      variant="outline"
      onClick={() => openPart(id)}
      data-part-link={id}
      className={cn("h-auto min-h-12 flex-col items-start justify-start gap-0.5 rounded-xl border-[1.5px] px-3 py-2 text-left whitespace-normal shadow-none", KIND[kind])}
    >
      {/* Wraps at spaces; only a word wider than the box breaks inside (not break-all: "web/d" / "ist", 11-15 checker). */}
      <span className={cn("font-mono text-note font-semibold wrap-anywhere",(kind === "conv" || kind === "loose") && "text-brand-text")}>
        {kind === "cross" && "→ "}
        {c?.name ?? id}
      </span>
      {c?.sub && <span className="text-xs font-normal text-muted-foreground">{c.sub}</span>}
    </Button>
  )
}
