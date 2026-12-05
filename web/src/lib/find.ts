// Find and replace in the artifact editor (components/FindBar). Pure helpers, so node can run them.

/** Start offsets of every non-overlapping match of `q` in `text`, in order. No regex: `q` is literal. */
export function findAll(text: string, q: string, matchCase: boolean): number[] {
  if (!q) return []
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi")
  return [...text.matchAll(re)].map((m) => m.index)
}

/** The index in `starts` of the match at `at`, else the first one after it, wrapping to the first. -1 if none. */
export function currentMatch(starts: number[], at: number): number {
  if (!starts.length) return -1
  const i = starts.findIndex((s) => s >= at)
  return i < 0 ? 0 : i
}

/** The text with every match of `q` replaced by `to`. */
export function replaceAll(text: string, q: string, to: string, matchCase: boolean): string {
  if (!q) return text
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi")
  return text.replace(re, () => to)
}

/** Where the text at `pos` sits inside a textarea, in px from its top: a hidden copy with the same wrapping is measured. */
export function offsetTop(ta: HTMLTextAreaElement, pos: number): number {
  const cs = getComputedStyle(ta)
  const m = document.createElement("div")
  for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "tabSize", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderLeftWidth", "borderRightWidth", "boxSizing"] as const)
    m.style[p] = cs[p]
  m.style.cssText += ";position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;top:0;left:-9999px"
  m.style.width = `${ta.clientWidth}px`
  m.textContent = ta.value.slice(0, pos)
  const mark = document.createElement("span")
  mark.textContent = "​"
  m.append(mark)
  document.body.append(m)
  const top = mark.offsetTop
  m.remove()
  return top
}
