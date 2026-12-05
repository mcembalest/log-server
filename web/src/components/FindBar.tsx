// The artifact editor's find and replace bar (ArtifactView, edit mode): Find with its count, previous and next and match
// case, then Replace and All. Replacements go through execCommand("insertText") on the textarea so ⌘Z undoes them.
import { useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { ArrowDown, ArrowUp, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Toggle } from "@/components/ui/toggle"
import { currentMatch, findAll, offsetTop, replaceAll } from "@/lib/find"

export type FindMarks = { starts: number[]; cur: number; len: number }

export function FindBar({
  ta,
  text,
  setText,
  onClose,
  onMarks,
}: {
  ta: RefObject<HTMLTextAreaElement | null>
  text: string
  setText: (s: string) => void
  onClose: () => void
  /** The matches (start offsets, current index, length) for the highlight layer; null when the bar goes away. */
  onMarks: (m: FindMarks | null) => void
}) {
  const findRef = useRef<HTMLInputElement>(null)
  const [q, setQ] = useState(() => {
    const t = ta.current
    const sel = t ? t.value.slice(t.selectionStart, t.selectionEnd) : ""
    return sel && !sel.includes("\n") ? sel : ""
  })
  const [to, setTo] = useState("")
  const [matchCase, setMatchCase] = useState(false)
  // Where the current match starts (or, after a replace, where to look from).
  const [at, setAt] = useState(() => ta.current?.selectionStart ?? 0)
  const starts = useMemo(() => findAll(text, q, matchCase), [text, q, matchCase])
  const cur = currentMatch(starts, at)

  useEffect(() => {
    onMarks(q ? { starts, cur, len: q.length } : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starts, cur, q])
  useEffect(() => () => onMarks(null), [])  // eslint-disable-line react-hooks/exhaustive-deps

  // Select the match in the textarea and scroll it into view, leaving focus where it is.
  const show = (start: number) => {
    const t = ta.current
    if (!t) return
    t.setSelectionRange(start, start + q.length)
    const top = offsetTop(t, start)
    if (top < t.scrollTop || top > t.scrollTop + t.clientHeight - 40) t.scrollTop = Math.max(0, top - t.clientHeight / 3)
  }
  const go = (i: number) => {
    if (!starts.length) return
    const s = starts[(i + starts.length) % starts.length]
    setAt(s)
    show(s)
  }
  useEffect(() => {
    findRef.current?.focus()
    findRef.current?.select()
  }, [])
  // A new query or case setting selects its first match from the cursor on.
  useEffect(() => {
    const s = starts[currentMatch(starts, at)]
    if (s !== undefined) show(s)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, matchCase])

  // Put `rep` over [from, end) in the textarea as one undoable edit; the bar keeps focus.
  const insert = (from: number, end: number, rep: string) => {
    const t = ta.current
    if (!t) return false
    t.focus()
    t.setSelectionRange(from, end)
    const done = document.execCommand("insertText", false, rep)
    if (!done) {
      const next = t.value.slice(0, from) + rep + t.value.slice(end)
      setText(next)
      t.value = next
    }
    findRef.current?.focus()
    return true
  }
  const replaceOne = () => {
    if (cur < 0) return
    const s = starts[cur]
    if (insert(s, s + q.length, to)) setAt(s + to.length)
    // the next match is the first at or after the end of the replacement, wrapping (resolved once the text updates)
    requestAnimationFrame(() => {
      const t = ta.current
      if (!t) return
      const next = findAll(t.value, q, matchCase)
      const i = currentMatch(next, s + to.length)
      if (i >= 0) show(next[i])
    })
  }
  const replaceEvery = () => {
    if (!starts.length) return
    const n = starts.length
    const t = ta.current
    if (t && insert(0, t.value.length, replaceAll(t.value, q, to, matchCase))) toast.success(`Replaced ${n}`)
    setAt(0)
  }
  const close = () => {
    onClose()
    ta.current?.focus()
  }

  return (
    <div
      className="flex flex-col gap-1 border-b bg-background px-2 py-1 min-[500px]:flex-row min-[500px]:items-center"
      data-find-bar
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          close()
        } else if ((e.metaKey || e.ctrlKey) && e.key === "f") {
          e.preventDefault()
          findRef.current?.focus()
          findRef.current?.select()
        }
      }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <Input
          ref={findRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            setAt(ta.current?.selectionStart ?? at)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              go(cur + (e.shiftKey ? -1 : 1))
            }
          }}
          placeholder="Find"
          aria-label="Find"
          spellCheck={false}
          data-find-input
          className="h-7 min-w-0 flex-1"
        />
        <span className="min-w-[4.5rem] text-xs whitespace-nowrap text-muted-foreground tabular-nums" data-find-count>
          {q ? (starts.length ? `${cur + 1} of ${starts.length}` : "No results") : ""}
        </span>
        <Button variant="ghost" size="icon-sm" onClick={() => go(cur - 1)} disabled={!starts.length} aria-label="Previous match" data-find-prev>
          <ArrowUp />
        </Button>
        <Button variant="ghost" size="icon-sm" onClick={() => go(cur + 1)} disabled={!starts.length} aria-label="Next match" data-find-next>
          <ArrowDown />
        </Button>
        <Toggle size="sm" variant="outline" pressed={matchCase} onPressedChange={setMatchCase} aria-label="Match case" title="Match case" data-find-case>
          Aa
        </Toggle>
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <Input
          value={to}
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              replaceOne()
            }
          }}
          placeholder="Replace"
          aria-label="Replace with"
          spellCheck={false}
          data-find-replace-input
          className="h-7 min-w-0 flex-1"
        />
        <Button variant="outline" size="sm" onClick={replaceOne} disabled={!starts.length} data-find-replace>
          Replace
        </Button>
        <Button variant="outline" size="sm" onClick={replaceEvery} disabled={!starts.length} data-find-all>
          All
        </Button>
        <Button variant="ghost" size="icon-sm" onClick={close} aria-label="Close" data-find-close>
          <X />
        </Button>
      </div>
    </div>
  )
}
