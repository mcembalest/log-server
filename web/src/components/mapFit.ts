// The Workers Map's layout (BRIEF-map-fit): Rex's frames, refit so the Map fits its box whatever Rex's geometry is.
// Rects are fractions of the sheet, [x, y, w, h]. Only the rows move: every distinct top or bottom edge keeps its
// order, so who is beside and above whom stays, and two cels that shared a border still share it (edge() lands).
// Each cel gets at least `min` px (its address row and one line, with the padding) and at most half the Map, then the rows renormalize.
export type Rect = [number, number, number, number]

const EPS = 1e-6

// The Map's height in px: the sheet's own shape (width / aspect), capped at maxHeight, but never less than the
// deepest stack of cels needs: `roomy` px each (an address and two lines) while the cap allows, `min` px each always
// (a phone's width over a wide sheet would squeeze them to nothing).
export function mapHeight(rects: Rect[], width: number, aspect: number, maxHeight: number, min = 48, roomy = 64) {
  const deepest = Math.max(1, ...rects.map(([x, , w]) => rects.filter(([x2, , w2]) => x2 < x + w / 2 && x + w / 2 < x2 + w2).length))
  return Math.max(Math.min(Math.max(width / aspect, deepest * roomy), maxHeight), deepest * min)
}

export function fit(rects: Rect[], height: number, min = 48, maxShare = 0.5): Rect[] {
  if (!rects.length || height <= 0) return rects
  // The row edges, and each cel as the span of row bands it covers.
  const ys: number[] = []
  for (const [, y, , h] of rects) for (const v of [y, y + h]) if (!ys.some((u) => Math.abs(u - v) < EPS)) ys.push(v)
  ys.sort((a, b) => a - b)
  const idx = (v: number) => ys.findIndex((u) => Math.abs(u - v) < EPS)
  const spans = rects.map(([, y, , h]) => [idx(y), idx(y + h)] as const)
  const top = ys[0]
  const span = ys[ys.length - 1] - top || 1
  let bands = ys.slice(1).map((v, i) => ((v - ys[i]) / span) * height)
  const lo = Math.min(min, height / 2)
  const hi = Math.max(height * maxShare, lo)
  // Grow each too-short cel's bands and shrink each too-tall one's, renormalize to the height, and repeat until
  // every cel is within [lo, hi] (or it stops moving: some sheets can't satisfy both).
  for (let n = 0; n < 200; n++) {
    // A band a short cel needs grown is grown, even if a tall cel over it wants it shrunk; the others give way.
    const grow = bands.map(() => 1)
    const shrink = bands.map(() => 1)
    let off = 0
    for (const [a, b] of spans) {
      const s = bands.slice(a, b).reduce((t, v) => t + v, 0)
      if (s < lo - 0.5) for (let i = a; i < b; i++) grow[i] = Math.max(grow[i], lo / s)
      else if (s > hi + 0.5) for (let i = a; i < b; i++) shrink[i] = Math.min(shrink[i], hi / s)
      else continue
      off++
    }
    if (!off) break
    bands = bands.map((v, i) => v * (grow[i] > 1 ? grow[i] : shrink[i]))
    const sum = bands.reduce((t, v) => t + v, 0)
    bands = bands.map((v) => (v / sum) * height)
  }
  const at = [0]
  for (const v of bands) at.push(at[at.length - 1] + v / height)
  return rects.map(([x, , w], i) => [x, at[spans[i][0]], w, at[spans[i][1]] - at[spans[i][0]]])
}
