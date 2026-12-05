// @ts-nocheck: share/build.ts inlines this file into shared pages as plain JS, so it carries no types yet
// The interactive history timeline. Any markdown table inside <div class="timeline"> becomes
// a fisheye timeline; nothing about the events is known here, everything comes from the table's rows:
// - the date is the first column whose cells parse as a year (1854, ~1677 approximate, 1936–1937 a range); a row whose date
//   doesn't parse is kept, placed after the last date;
// - the picture is the row's first image (none: a plain dot);
// - the label under a marker is the first text column (more than two people: the first plus "et al.");
// - the label above the axis, one per marker, is the column headed "What" (any case), else the last text column, as plain
//   text (no link) and cut with an ellipsis; none when that is the same column as the name below;
// - a row opens as a popup, gwern.net-style:
//   hovering a marker opens a small window by it with the picture, the date, every other column as-is (links live, in a
//   new tab), and the rows it came from and led to; hovering one of those opens a popup of its own, nested; a click goes
//   there. The pointer can move into a popup; leaving closes it. Touch: a tap opens it as a popin under the timeline;
// - branches (escape total order: branch in y, keep x as time):
//   a column headed "From" names, per row, the earlier rows it came from, by their What (else Who), separated by ";".
//   The first named is its parent: a row continues its parent's line when the parent is that line's latest row, else it
//   starts a branch in the free lane nearest the parent's, joined to the parent by a curve; any others get a fainter
//   curve. An empty From starts a line of its own. No From column: the whole table is one line, drawn as before.
//   Selecting a row brings out its lineage (everything it came from and everything that came from it).
// Plain browser JS with no imports, so the viewer (Prose.tsx imports mountTimeline) and the share (share/build.ts inlines
// this file, `export` stripped) run the same code. The table stays in the page: shown when printing or without script.

const D = 4 // Sarkar–Brown distortion: magnification at the focus is D + 1
const SAME = 0.006 // equal dates are spread by this fraction of the time span, in table order
const SERIF = 'Georgia, "Iowan Old Style", "Times New Roman", serif'
const INK = "#222"
const SOFT = "#999"

const CSS = `
@media screen { [data-tl="on"] > :not(.tl) { display: none !important; } }
@media print { .tl { display: none !important; } }
.tl { position: relative; box-sizing: border-box; background: #fff; color: ${INK}; font: 16px/1.45 ${SERIF}; padding: 20px 0 8px; outline: none; -webkit-tap-highlight-color: transparent; }
.tl *, .tl *::before, .tl *::after { box-sizing: border-box; }
.tl img { display: block; margin: 0; padding: 0; border: 0; border-radius: 0; box-shadow: none; background: none; max-width: none; }
.tl a { color: ${INK}; text-decoration: underline; text-decoration-color: ${SOFT}; text-decoration-thickness: 1px; text-underline-offset: 3px; overflow-wrap: anywhere; }
.tl a:hover { text-decoration-color: ${INK}; }
.tl-pop { position: fixed; z-index: 2147483000; width: min(340px, calc(100vw - 24px)); max-height: min(70vh, 520px); overflow: auto; background: #fff; color: ${INK}; border: 1px solid ${SOFT}; box-shadow: 0 2px 10px rgba(0,0,0,.18); font: 15px/1.45 ${SERIF}; opacity: 0; transition: opacity 120ms; }
.tl-pop.tl-in { opacity: 1; }
.tl-pop.tl-hl { outline: 2px solid ${INK}; outline-offset: -1px; }
.tl-pop *, .tl-popin * { box-sizing: border-box; }
.tl-bar { display: flex; align-items: baseline; gap: 8px; padding: 3px 8px; border-bottom: 1px solid #ddd; background: #f6f6f6; font-size: 13px; color: ${SOFT}; font-variant-numeric: oldstyle-nums; letter-spacing: .03em; }
.tl-bar span { flex: 1; }
.tl-x { all: unset; cursor: pointer; padding: 0 2px; color: ${SOFT}; font-size: 15px; line-height: 1; }
.tl-x:hover { color: ${INK}; }
.tl-body { padding: 8px 10px 10px; }
.tl-body img { display: block; width: 100%; height: auto; margin: 0 0 8px; }
.tl-col { margin-top: 2px; }
.tl-col:first-of-type { font-size: 18px; line-height: 1.25; }
.tl-col p { margin: 0; }
.tl-pop a, .tl-popin a { color: ${INK}; text-decoration: underline; text-decoration-color: ${SOFT}; text-underline-offset: 3px; overflow-wrap: anywhere; }
.tl-rel { margin-top: 8px; font-size: 13px; color: ${SOFT}; }
.tl-ref { color: ${INK}; cursor: pointer; border-bottom: 1px dotted ${SOFT}; }
.tl-ref:hover { border-bottom-color: ${INK}; }
.tl-popin { margin: 10px 16px 0; border: 1px solid ${SOFT}; background: #fff; }
.tl-track { position: relative; margin: 18px 16px 0; touch-action: pan-y; user-select: none; -webkit-user-select: none; cursor: crosshair; }
.tl-svg { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
.tl-mark { position: absolute; left: 0; top: 0; transform-origin: 0 0; will-change: transform, opacity; pointer-events: none; }
.tl-dot { position: absolute; left: 0; top: 0; width: 7px; height: 7px; border-radius: 50%; background: ${INK}; pointer-events: none; }
.tl-name, .tl-tick { position: absolute; left: 0; top: 0; white-space: nowrap; pointer-events: none; transition: opacity 160ms; }
.tl-name { font-size: 13px; color: ${SOFT}; }
.tl-name.tl-on { color: ${INK}; }
.tl-tick { font-size: 11px; color: ${SOFT}; font-variant-numeric: oldstyle-nums; }
.tl-tick.tl-now { color: ${INK}; }
`

// "1854", "~1677", "c. 1500", "1936–1937", "1936-37", "-300". Returns { start, end, approx } or null.
const DATE = /^(~|≈|c\.\s*|ca\.\s*|circa\s+)?(-?\d{1,4})(?:\s*(?:–|—|-|to)\s*(-?\d{1,4}))?$/i
export function parseDate(s) {
  const m = DATE.exec(String(s ?? "").trim().replace(/\s+/g, " "))
  if (!m) return null
  const start = Number(m[2])
  let end = m[3] == null ? start : Number(m[3])
  if (m[3] != null && start >= 0 && m[3].length < m[2].length) {
    const p = 10 ** m[3].length
    end = Math.floor(start / p) * p + end
    if (end < start) end += p
  }
  if (end < start) end = start
  return { start, end, approx: !!m[1] }
}

// "Bowe, Chiesa, Green, Miers, Mishra & Wu" -> "Bowe et al."; two people or one stay as they are.
export function shortName(s) {
  const parts = s.split(/\s*,\s*|\s+&\s+|\s+and\s+/).filter(Boolean)
  return parts.length > 2 ? `${parts[0]} et al.` : s
}

const text = (c) => (c?.textContent ?? "").replace(/\s+/g, " ").trim()

// The table's rows as timeline rows, in table order.
export function readTable(table) {
  const trs = [...table.rows].filter((tr) => tr.parentElement?.tagName !== "THEAD" && !(tr.cells[0]?.tagName === "TH" && tr === table.rows[0]))
  const cells = trs.map((tr) => [...tr.cells])
  const hr = table.rows[0] && (table.rows[0].parentElement?.tagName === "THEAD" || table.rows[0].cells[0]?.tagName === "TH") ? table.rows[0] : null
  const heads = hr ? [...hr.cells].map((c) => text(c).toLowerCase()) : []
  const ncol = Math.max(0, ...cells.map((r) => r.length))
  const mostly = (j, ok) => {
    const vals = cells.map((r) => text(r[j])).filter(Boolean)
    return vals.length > 0 && vals.filter(ok).length * 2 >= vals.length
  }
  let dateCol = -1
  for (let j = 0; j < ncol && dateCol < 0; j++) if (mostly(j, parseDate)) dateCol = j
  let nameCol = -1
  for (let j = 0; j < ncol && nameCol < 0; j++) if (j !== dateCol && j !== heads.indexOf("from") && mostly(j, () => true)) nameCol = j
  // The "What" column: headed so (among the columns with text), else the last one; not the name's own column.
  const fromCol = heads.indexOf("from")
  const texty = []
  for (let j = 0; j < ncol; j++) if (j !== dateCol && j !== fromCol && mostly(j, () => true)) texty.push(j)
  const whatCol = texty.find((j) => heads[j] === "what") ?? texty[texty.length - 1] ?? -1
  const aboveCol = whatCol === nameCol ? -1 : whatCol
  return cells.map((row, i) => {
    const img = row.map((c) => c.querySelector("img")).find(Boolean)
    const dateText = dateCol >= 0 ? text(row[dateCol]) : ""
    return {
      i,
      date: dateCol >= 0 ? parseDate(dateText) : null,
      dateText,
      src: img ? img.currentSrc || img.src : "",
      alt: img?.getAttribute("alt") ?? "",
      name: nameCol >= 0 ? text(row[nameCol]) : "",
      what: aboveCol >= 0 ? text(row[aboveCol]) : "",
      // Every other column with text, in table order (the picture's own cell has none).
      cols: row.filter((c, j) => j !== dateCol && j !== fromCol && text(c)),
      // null: the table has no From column (one line); else the names this row came from.
      from: fromCol < 0 ? null : text(row[fromCol]).split(/\s*;\s*/).filter(Boolean),
    }
  })
}

// Lines and lanes for rows sorted by time. Each row gets .parents (earlier rows), .line (rows sharing a lane, in time
// order) and .lane (0 = bottom); returns the number of lanes.
const key = (s) => s.toLowerCase().replace(/[*_`]/g, "").trim()
export function branch(rows) {
  const by = new Map()
  rows.forEach((r, k) => {
    r.k = k
    r.parents = []
    if (r.from === null) {
      if (k) r.parents = [rows[k - 1]]
    } else
      for (const f of r.from) {
        const p = by.get(key(f))
        if (p && !r.parents.includes(p)) r.parents.push(p)
      }
    for (const n of [r.what, r.name]) if (n && !by.has(key(n))) by.set(key(n), r)
  })
  const lines = []
  for (const r of rows) {
    const p = r.parents[0]
    if (p && p.line.at(-1) === p) (r.line = p.line), r.line.push(r)
    else (r.line = [r]), (r.line.parent = p ?? null), lines.push(r.line)
  }
  // Lanes: parent's lines first, each in the free lane nearest its parent's (a root: the lowest free one).
  const used = new Map()
  const gap = 0.02
  const free = (l, a, b) => !(used.get(l) ?? []).some(([x, y]) => a < y + gap && b > x - gap)
  const place = (line) => {
    const a = line[0].u, b = line.at(-1).u
    const want = line.parent ? line.parent.line.lane : 0
    for (let d = 0; ; d++)
      for (const l of line.parent ? (d ? [want + d, want - d] : [want]) : [d]) {
        if (!free(l, a, b)) continue
        used.set(l, [...(used.get(l) ?? []), [a, b]])
        return (line.lane = l)
      }
  }
  const kids = new Map(lines.map((l) => [l, []]))
  for (const l of lines) if (l.parent) kids.get(l.parent.line).push(l)
  const visit = (l) => (place(l), kids.get(l).forEach(visit))
  lines.filter((l) => !l.parent).forEach(visit)
  const lo = Math.min(...lines.map((l) => l.lane))
  for (const l of lines) l.lane -= lo
  for (const r of rows) r.lane = r.line.lane
  return { lines, lanes: Math.max(0, ...lines.map((l) => l.lane)) + 1 }
}
// A row's lineage: itself, everything it came from, everything that came from it.
function lineage(rows, r) {
  const set = new Set([r])
  const up = (x) => x.parents.forEach((p) => set.has(p) || (set.add(p), up(p)))
  up(r)
  const down = new Set([r])
  for (const x of rows) if (x.parents.some((p) => down.has(p))) down.add(x), set.add(x)
  return set
}

const clamp = (x, a, b) => Math.max(a, Math.min(b, x))
const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c])
let measurer
const measure = (s, font) => {
  measurer ??= document.createElement("canvas").getContext("2d")
  measurer.font = font
  return measurer.measureText(s).width
}

export function mountTimeline(host) {
  const source = () => [...host.children].find((c) => !c.classList.contains("tl"))?.querySelector("table") ?? null
  if (!source()) return { destroy() {} }
  if (!document.getElementById("tl-style")) {
    const st = document.createElement("style")
    st.id = "tl-style"
    st.textContent = CSS
    document.head.appendChild(st)
  }
  const el = document.createElement("div")
  el.className = "tl"
  el.tabIndex = 0
  el.setAttribute("role", "group")
  el.setAttribute("aria-label", "Timeline: arrow keys step")
  el.innerHTML = `<div class="tl-track"><svg class="tl-svg" aria-hidden="true"></svg></div>`
  host.appendChild(el)
  host.dataset.tl = "on"
  const track = el.querySelector(".tl-track")
  const svg = el.querySelector(".tl-svg")

  let rows = [] // sorted: dated by time (stable), then undated in table order
  let d0 = 0, d1 = 1, axisEnd = 1, step = 10
  let W = 300, narrow = false, minW = 12, maxW = 84, aspect = 0.47
  let yb = 0, ya = 0
  let lanes = 1, lines = [], band = 0, axisY = 0, nameDY = 22, lin = null
  let focus = 0, target = 0, sel = 0, pinned = false
  let raf = 0, last = 0

  const U = (t) => (t - d0) / (d1 - d0)
  const g = (x) => ((D + 1) * x) / (D * x + 1)
  const gp = (x) => (D + 1) / (D * x + 1) ** 2
  const X = (u, f) => (u >= f ? f + (1 - f) * g(f < 1 ? (u - f) / (1 - f) : 0) : f - f * g((f - u) / f))
  const M = (u, f) => (u >= f ? gp(f < 1 ? (u - f) / (1 - f) : 0) : gp((f - u) / f))

  function build() {
    const table = source()
    const read = table ? readTable(table) : []
    for (const r of rows) (r.mark.remove(), r.label.remove(), r.wlabel.remove())
    const dated = read.filter((r) => r.date).sort((a, b) => a.date.start + a.date.end - (b.date.start + b.date.end) || a.i - b.i)
    const undated = read.filter((r) => !r.date)
    rows = [...dated, ...undated]
    const tmin = dated.length ? Math.min(...dated.map((r) => r.date.start)) : 0
    const tmax = dated.length ? Math.max(...dated.map((r) => r.date.end)) : Math.max(1, undated.length)
    const span = Math.max(tmax - tmin, 10)
    const pad = 0.02 * span
    d0 = tmin - pad
    axisEnd = tmax + pad
    const slot = 0.05 * span
    d1 = axisEnd + undated.length * slot
    step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find((s) => span / s <= 24) ?? 5000
    // Equal dates: spread by a fixed small offset, in table order.
    const groups = new Map()
    for (const r of dated) {
      const k = `${r.date.start}:${r.date.end}`
      groups.set(k, [...(groups.get(k) ?? []), r])
    }
    for (const g of groups.values()) g.forEach((r, k) => (r.t = (r.date.start + r.date.end) / 2 + (k - (g.length - 1) / 2) * SAME * span))
    undated.forEach((r, k) => (r.t = axisEnd + (k + 0.5) * slot))
    for (const r of rows) {
      r.u = U(r.t)
      r.label = Object.assign(document.createElement("div"), { className: "tl-name", textContent: shortName(r.name) })
      r.label.style.opacity = 0
      r.labelW = measure(r.label.textContent, `13px ${SERIF}`)
      r.wlabel = Object.assign(document.createElement("div"), { className: "tl-name tl-what" })
      r.wlabel.style.opacity = 0
      if (r.src) {
        r.mark = Object.assign(document.createElement("img"), { className: "tl-mark", src: r.src, alt: "", draggable: false })
        r.aspect = 0.47
        const known = () => r.mark.naturalWidth && (r.aspect = r.mark.naturalHeight / r.mark.naturalWidth)
        if (r.mark.complete) known()
        else r.mark.addEventListener("load", () => known() && (geometry(), draw()), { once: true })
      } else r.mark = Object.assign(document.createElement("div"), { className: "tl-dot" })
      track.append(r.mark, r.label, r.wlabel)
    }
    ;({ lines, lanes } = branch(rows))
    laneE = []
    tallest = 0
    sel = clamp(sel, 0, Math.max(0, rows.length - 1))
    fit()
    if (rows.length) focus = target = rows[sel].u
    closePops(0)
    draw()
  }

  // The widget may be wider than the text column: up to the scrolling area around it, less 16 px a side.
  function scroller() {
    for (let p = host.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p)
      if (/auto|scroll/.test(s.overflowY) || /auto|scroll|hidden/.test(s.overflowX)) return p
    }
    return document.documentElement
  }
  function fit() {
    const c = scroller()
    const cw = c.clientWidth
    const cl = c === document.documentElement ? 0 : c.getBoundingClientRect().left + c.clientLeft
    const hr = host.getBoundingClientRect()
    const w = Math.max(Math.min(cw - 32, 1040), Math.min(hr.width, cw))
    el.style.width = `${w}px`
    el.style.marginLeft = `${Math.round(cl + (cw - w) / 2 - hr.left)}px`
    W = Math.max(120, w - 32)
    narrow = w < 600
    tallest = 0
    el.classList.toggle("tl-narrow", narrow)
    minW = 12
    maxW = lanes > 1 ? (narrow ? 36 : 48) : narrow ? 60 : 84
    geometry()
  }
  // The row of labels above the markers sits on top; a picture hangs below it, a dot just under it.
  let WHATH = 20
  function geometry() {
    aspect = Math.max(0.2, ...rows.filter((r) => r.src).map((r) => r.aspect))
    // Labels are cut to the width the narrow-mode collision rule keeps around the focus.
    for (const r of rows) {
      const cap = W * 0.3
      let s = r.what
      if (measure(s, `13px ${SERIF}`) > cap) {
        let a = 0, b = s.length
        while (a < b) {
          const mid = (a + b + 1) >> 1
          if (measure(s.slice(0, mid).trimEnd() + "…", `13px ${SERIF}`) <= cap) a = mid
          else b = mid - 1
        }
        s = s.slice(0, a).trimEnd() + "…"
      }
      r.wlabel.textContent = s
      r.whatW = measure(s, `13px ${SERIF}`)
    }
    WHATH = narrow ? 16 : 20
    const above = rows.some((r) => r.what) ? WHATH : 0
    yb = above + (rows.some((r) => r.src) || !above ? Math.round(maxW * aspect) : 10) + 4
    ya = yb + 22
    // One line: the line is the time axis, ticks just under it, names under those. Branched: lane 0 at the bottom, each
    // lane a band (What, pictures, its line, names), and the time axis with its ticks under them all.
    // Branched, a lane is only its What, its marks and its line (the Who is in the popup), so many lanes fit a phone.
    if (lanes > 1) {
      yb = above + (rows.some((r) => r.src) ? Math.round(maxW * aspect) : 6) + 2
      ya = yb + 6
    }
    nameDY = 22
    band = lanes > 1 ? ya + (narrow ? 4 : 10) : ya + 44
    axisY = ya
    if (lanes < 2) track.style.height = `${ya + 44}px`
  }

  // Where everything sits for focus f (0..1): each row's axis point, its marker's centre and width, and its opacity.
  function layout(f) {
    const marks = rows.map((r) => {
      const ax = X(clamp(r.u, 0, 1), f) * W
      const w = clamp(20 * M(clamp(r.u, 0, 1), f), minW, maxW)
      return { r, ax, x: ax, w }
    })
    if (!marks.length) return marks
    // Each lane spreads its own markers (lanes don't collide).
    for (let l = 0; l < lanes; l++) spread(marks.filter((m) => m.r.lane === l), f)
    const fx = X(f, f) * W
    for (const m of marks) m.alpha = 0.35 + 0.65 * Math.exp(-(((m.x - fx) / (W * 0.3)) ** 2))
    return marks
  }
  function spread(marks, f) {
    if (!marks.length) return
    // Magnified markers near the focus never overlap: from the row nearest the focus, neighbours are pushed outward.
    let a = 0
    marks.forEach((m, i) => Math.abs(m.r.u - f) < Math.abs(marks[a].r.u - f) && (a = i))
    const big = (m) => m.w > minW + 6
    const half = (m) => (m.r.src ? m.w / 2 : 4)
    // The chain of magnified markers around it: pushed apart outward from it, then kept inside the track. A chain too wide
    // for the track loses its smallest end markers (they keep their place and may overlap, as far ones do).
    let lo = a, hi = a
    while (lo > 0 && big(marks[lo - 1])) lo--
    while (hi < marks.length - 1 && big(marks[hi + 1])) hi++
    const sep = []
    for (let i = lo; i < hi; i++) sep[i] = half(marks[i]) + half(marks[i + 1]) + 4
    const need = () => sep.slice(lo, hi).reduce((t, v) => t + v, 0) + half(marks[lo]) + half(marks[hi])
    while (need() > W && (lo < a || hi > a)) lo < a && (hi === a || marks[lo].w <= marks[hi].w) ? lo++ : hi--
    for (let i = a + 1; i <= hi; i++) marks[i].x = Math.max(marks[i].x, marks[i - 1].x + sep[i - 1])
    for (let i = a - 1; i >= lo; i--) marks[i].x = Math.min(marks[i].x, marks[i + 1].x - sep[i])
    marks[lo].x = Math.max(marks[lo].x, half(marks[lo]))
    for (let i = lo + 1; i <= hi; i++) marks[i].x = Math.max(marks[i].x, marks[i - 1].x + sep[i - 1])
    marks[hi].x = Math.min(marks[hi].x, W - half(marks[hi]))
    for (let i = hi - 1; i >= lo; i--) marks[i].x = Math.min(marks[i].x, marks[i + 1].x - sep[i])
  }
  // Branched, a lane is as tall as it is near the focus in time: a lane whose rows are all far from it folds to its line,
  // so the tree starts short and grows as the reader scrolls into the years its lanes live in. The selected row's lane
  // stays open. Lane 0 is at the bottom; each lane's band (What, marks, line) hangs from its bottom.
  // Mild and short (a tall tree is hard to read on a phone): a folded
  // lane is a thin strip (its line and faint dots), heights ease, the open lanes together never take more than a share of
  // the screen (the least near fold first), and the whole tree only grows up to that (it never shrinks back as the
  // reader scrolls on).
  const LANEMIN = 7
  let linFor = null, drawn = [], svgWas = "", ticksWas = ""
  let laneTop = [], laneK = [], laneE = [], easedAt = 0, tallest = 0, settled = true
  function lanesAt(marks, f) {
    if (lanes < 2) return
    const fx = X(f, f) * W
    // A lane is as open as its row nearest the focus is near (a line merely passing the focus doesn't open it).
    const near = Array(lanes).fill(0)
    for (const m of marks) near[m.r.lane] = Math.max(near[m.r.lane], Math.exp(-(((m.ax - fx) / (W * 0.2)) ** 2)))
    // The lanes of what the selected row came from stay open (its descendants open as the reader reaches them).
    if (lin && rows[sel]) for (const r of lin) if (r.u <= rows[sel].u) near[r.lane] = 1
    if (rows[sel]) near[rows[sel].lane] = 1
    const cap = narrow ? Math.max(150, innerHeight * 0.28) : Math.max(220, innerHeight * 0.33)
    const height = () => near.reduce((t, k) => t + LANEMIN + (band - LANEMIN) * k, 0)
    for (const l of near.map((k, l) => l).sort((a, b) => near[a] - near[b]))
      if (height() > cap && !(rows[sel] && l === rows[sel].lane)) near[l] = Math.max(0, near[l] - (height() - cap) / (band - LANEMIN))
    const now = performance.now()
    const a = easedAt ? 1 - Math.exp(-Math.min(100, now - easedAt) / 180) : 1
    easedAt = now
    settled = true
    let sum = 0
    for (let l = 0; l < lanes; l++) {
      laneE[l] = laneE[l] == null ? near[l] : laneE[l] + (near[l] - laneE[l]) * a
      if (Math.abs(laneE[l] - near[l]) < 0.002) laneE[l] = near[l]
      laneK[l] = laneE[l]
      settled &&= laneE[l] === near[l]
      sum += laneH(l)
    }
    // The lanes sit on the axis; room the tree once took stays, empty, above them.
    tallest = Math.max(tallest, sum + 32)
    let y = tallest - 32 - sum
    for (let l = lanes - 1; l >= 0; l--) (laneTop[l] = y), (y += laneH(l))
    axisY = y + 4
    track.style.height = `${tallest}px`
  }
  // The top of a row's band, as if the lane were full height (a folded lane's band starts above its own top).
  const laneH = (l) => LANEMIN + (band - LANEMIN) * laneK[l]
  const bandTop = (r) => (lanes > 1 ? laneTop[r.lane] + laneH(r.lane) - band : 0)


  function draw() {
    if (!rows.length) return (svg.innerHTML = "")
    const marks = layout(focus)
    const fx = X(focus, focus) * W
    const tree = lanes > 1
    if (tree && linFor !== rows[sel]) (linFor = rows[sel]), (lin = lineage(rows, rows[sel]))
    if (!tree) lin = null
    lanesAt(marks, focus)
    let s = `<line x1="0" x2="${X(U(axisEnd), focus) * W}" y1="${axisY}" y2="${axisY}" stroke="${tree ? SOFT : INK}" stroke-width="1"/>`
    // Branched: each line along its lane, and a curve from a row's parent (and fainter, its other parents) to it; the
    // selected row's lineage in ink, the rest faded.
    const at = new Map(marks.map((m) => [m.r, m]))
    const ly = (r) => bandTop(r) + ya
    const lit = (...rs) => (rs.every((r) => lin.has(r)) ? 1 : 0.25)
    if (tree) {
      for (const l of lines)
        if (l.length > 1) s += `<line x1="${at.get(l[0]).ax}" x2="${at.get(l.at(-1)).ax}" y1="${ly(l[0])}" y2="${ly(l[0])}" stroke="${INK}" stroke-opacity="${lit(...l) < 1 && l.some((r) => lin.has(r)) ? 0.6 : lit(...l)}" stroke-width="1"/>`
      for (const r of rows)
        r.parents.forEach((p, k) => {
          if (!k && p.line === r.line) return
          const x1 = at.get(p).ax, y1 = ly(p), x2 = at.get(r).ax, y2 = ly(r)
          const mx = Math.max(x1, x2 - Math.min(24, Math.max(6, (x2 - x1) / 2)))
          const o = lit(p, r) * (k ? 0.45 : 1)
          s += `<path d="M${x1},${y1} H${mx} C${(mx + x2) / 2},${y1} ${(mx + x2) / 2},${y2} ${x2},${y2}" fill="none" stroke="${INK}" stroke-opacity="${o}" stroke-width="${k ? 0.75 : 1}"/>`
        })
    }
    // Ticks every `step` years; labels where there's room, placed outward from the focus.
    const ticks = []
    for (let y = Math.ceil(d0 / step) * step; y <= axisEnd; y += step) ticks.push({ y, x: X(U(y), focus) * W })
    for (const t of ticks) s += `<line x1="${t.x}" x2="${t.x}" y1="${axisY}" y2="${axisY + 4}" stroke="${SOFT}" stroke-width="1"/>`
    const tickUsed = []
    const tickFont = `11px ${SERIF}`
    let tickHtml = ""
    // The selected row's own date, dark on the axis under it (a reader asked: "nice if the highlighted entry had a year").
    const sm = marks[sel], sd = rows[sel]?.dateText
    if (sm && sd) {
      const w = measure(sd, tickFont), l = clamp(sm.ax - w / 2, 0, W - w)
      tickUsed.push([l, l + w])
      tickHtml += `<div class="tl-tick tl-now" style="transform:translate(${l}px,${axisY + 6}px)">${esc(sd)}</div>`
    }
    for (const t of [...ticks].sort((p, q) => Math.abs(p.x - fx) - Math.abs(q.x - fx))) {
      const w = measure(String(t.y), tickFont)
      const l = t.x - w / 2
      if (l < 0 || l + w > W || tickUsed.some(([a, b]) => l < b + 10 && l + w > a - 10)) continue
      tickUsed.push([l, l + w])
      tickHtml += `<div class="tl-tick" style="transform:translate(${l}px,${axisY + 6}px)">${t.y}</div>`
    }
    // Names under the markers and the "What" row above them: the selected first, then outward from the focus, only where
    // they fit (each row has its own collision list).
    const order = marks.map((m, i) => i).sort((p, q) => (p === sel ? -1 : q === sel ? 1 : Math.abs(marks[p].ax - fx) - Math.abs(marks[q].ax - fx)))
    const place = (text, width, y) => {
      const used = new Map() // per lane
      const shown = new Set()
      for (const i of order) {
        const m = marks[i]
        if (!m.r[text] || (lanes > 1 && laneK[m.r.lane] < 0.9) || (narrow && i !== sel && Math.abs(m.x - fx) > W * 0.3)) continue
        const w = m.r[width]
        const l = clamp(m.x - w / 2, 0, Math.max(0, W - w))
        const u = used.get(m.r.lane) ?? []
        if (u.some(([a, b]) => l < b + 12 && l + w > a - 12)) continue
        used.set(m.r.lane, [...u, [l, l + w]])
        shown.add(i)
        m[text] = [l, bandTop(m.r) + y, w]
        m.r[text === "name" ? "label" : "wlabel"].style.transform = `translate(${l}px,${bandTop(m.r) + y}px)`
      }
      return shown
    }
    const named = place("name", "labelW", ya + nameDY)
    const whatShown = place("what", "whatW", 0)
    const rank = marks.map((m, i) => i).sort((p, q) => Math.abs(marks[q].x - fx) - Math.abs(marks[p].x - fx))
    rank.forEach((i, z) => (marks[i].z = z + 1))
    marks.forEach((m, i) => {
      const r = m.r
      const on = i === sel
      const y0 = bandTop(r)
      // A folded lane's marks sit on its line, as small dots, so its strip stays thin.
      const top0 = y0 + (r.src ? yb - m.w * r.aspect : yb - 7)
      const top = tree ? y0 + ya - 3.5 + (top0 - (y0 + ya - 3.5)) * laneK[r.lane] : top0
      const op = on ? 1 : m.alpha * (lin && !lin.has(r) ? 0.3 : 1) * (tree ? 0.2 + 0.8 * laneK[r.lane] : 1)
      m.top = top
      m.bottom = y0 + ya
      m.shown = op > 0.15
      if (r.src) {
        r.mark.style.width = `${m.w}px`
        r.mark.style.transform = `translate(${m.x - m.w / 2}px,${top}px)`
      } else r.mark.style.transform = `translate(${m.x - 3.5}px,${top}px)`
      r.mark.style.opacity = op
      r.mark.classList.toggle("tl-sel", on)
      r.mark.style.zIndex = on ? rows.length + 1 : m.z
      const fade = lin && !lin.has(r) ? 0.45 : 1
      r.label.style.opacity = named.has(i) && !tree ? fade : 0
      r.label.classList.toggle("tl-on", on)
      r.wlabel.style.opacity = whatShown.has(i) ? fade * (tree ? clamp((laneK[r.lane] - 0.9) / 0.1, 0, 1) : 1) : 0
      r.wlabel.classList.toggle("tl-on", on)
      const dash = r.date?.approx ? ` stroke-dasharray="2 2"` : ""
      const yl = y0 + ya
      s += `<line x1="${m.x}" x2="${m.ax}" y1="${y0 + yb + 2}" y2="${yl}" stroke="${INK}" stroke-opacity="${op * 0.7}" stroke-width="0.75"${dash}/>`
      if (r.date && r.date.end > r.date.start) {
        const x1 = X(U(r.date.start), focus) * W, x2 = X(U(r.date.end), focus) * W
        s += `<line x1="${x1}" x2="${x2}" y1="${yl}" y2="${yl}" stroke="${INK}" stroke-opacity="${Math.max(op, 0.5)}" stroke-width="3"/>`
      }
      if (on) s += `<circle cx="${m.ax}" cy="${yl}" r="4" fill="${INK}"/>`
      else if (r.date?.approx) s += `<circle cx="${m.ax}" cy="${yl}" r="3" fill="none" stroke="${INK}" stroke-opacity="${op}" stroke-width="0.75" stroke-dasharray="1.5 1.5"/>`
      else s += `<circle cx="${m.ax}" cy="${yl}" r="1.6" fill="${INK}" fill-opacity="${tree ? Math.max(op, 0.3) : op}"/>`
    })
    drawn = marks
    if (s !== svgWas) (svg.innerHTML = s), (svgWas = s)
    if (tickHtml !== ticksWas) {
      for (const t of track.querySelectorAll(".tl-tick")) t.remove()
      track.insertAdjacentHTML("beforeend", tickHtml)
      ticksWas = tickHtml
    }
  }

  function tick(ts) {
    raf = 0
    const dt = last ? Math.min(64, ts - last) : 16
    last = ts
    focus += (target - focus) * (1 - Math.exp(-dt / 90))
    if (Math.abs(target - focus) < 0.0002) focus = target
    draw()
    if (focus !== target || !settled) raf = requestAnimationFrame(tick)
    else (last = 0), (easedAt = 0)
  }
  const kick = () => (raf ||= requestAnimationFrame(tick))

  // Popups. A row's window: a title bar (date, close), the picture, every other column, then what it came from and led to,
  // each a reference that opens its own popup on hover (or the same window, on touch) and goes there on click.
  function card(r, level, touch) {
    const box = document.createElement("div")
    const bar = document.createElement("div")
    bar.className = "tl-bar"
    bar.innerHTML = `<span></span><button class="tl-x" aria-label="Close">×</button>`
    bar.firstChild.textContent = r.dateText
    bar.lastChild.onclick = () => (touch ? closePopin() : closePops(level))
    const body = document.createElement("div")
    body.className = "tl-body"
    if (r.src) body.appendChild(Object.assign(document.createElement("img"), { src: r.src, alt: r.alt || r.name }))
    for (const c of r.cols) {
      const d = document.createElement("div")
      d.className = "tl-col"
      for (const n of c.childNodes) d.appendChild(n.cloneNode(true))
      for (const img of d.querySelectorAll("img")) if ((img.currentSrc || img.src) === r.src) (img.closest("a") ?? img).remove()
      for (const a of d.querySelectorAll("a")) (a.target = "_blank"), (a.rel = "noopener noreferrer")
      body.appendChild(d)
    }
    const rel = (label, list) => {
      if (!list.length) return
      const p = document.createElement("div")
      p.className = "tl-rel"
      p.append(`${label} `)
      list.forEach((x, j) => {
        const a = Object.assign(document.createElement("span"), { className: "tl-ref", textContent: x.what || x.name, tabIndex: 0 })
        a.onclick = () => goTo(x, touch)
        // A row already open in this chain (this popup or one it came from) is never opened again: hovering its
        // reference lights up the open one instead, so the chain can't loop (gwern does the same).
        if (!touch) {
          a.onmouseenter = () => {
            clearTimeout(popTimer)
            const open = pops.slice(0, level + 1).find((p) => p.r === x)
            if (open) return closePops(level + 1), open.el.classList.add("tl-hl")
            popTimer = setTimeout(() => openPop(x, level + 1, a.getBoundingClientRect()), 150)
          }
          a.onmouseleave = () => (clearTimeout(popTimer), pops.forEach((p) => p.el.classList.remove("tl-hl")))
        }
        p.append(...(j ? [", ", a] : [a]))
      })
      body.appendChild(p)
    }
    if (rows.some((x) => x.from)) {
      rel("From", r.parents)
      rel("Led to", rows.filter((x) => x.parents.includes(r)))
    }
    box.append(bar, body)
    return box
  }
  // The stack of open popups (0: the one by a marker, then each nested one).
  const pops = []
  let popTimer = 0, hovered = -2 // the popup under the pointer; -1: the first popup's marker; -2: neither
  function closePops(from) {
    for (const p of pops.splice(from)) p.el.remove()
  }
  function openPop(r, level, rect) {
    closePops(level)
    const p = card(r, level, false)
    p.className = "tl-pop"
    document.body.appendChild(p)
    // By the anchor: above it if it fits, else below; nested ones beside their reference.
    const w = p.offsetWidth, h = p.offsetHeight, vw = innerWidth, vh = innerHeight
    let x = level ? rect.right + 4 : rect.left + rect.width / 2 - w / 2
    let y = level ? rect.top - 12 : rect.top - h - 4
    if (level && x + w > vw - 8) x = rect.left - w - 4
    if (!level && y < 8) y = rect.bottom + 4
    p.style.left = `${clamp(x, 8, Math.max(8, vw - w - 8))}px`
    p.style.top = `${clamp(y, 8, Math.max(8, vh - h - 8))}px`
    p.onmouseenter = () => ((hovered = level), clearTimeout(popTimer), clearTimeout(closeTimer))
    p.onmouseleave = () => ((hovered = level - 1 < 0 ? -2 : level - 1), prune())
    pops.push({ el: p, r })
    requestAnimationFrame(() => p.classList.add("tl-in"))
  }
  // Leaving: after a moment, close every popup above the one the pointer is in (all of them, if it's in none).
  let closeTimer = 0
  function prune() {
    clearTimeout(closeTimer)
    closeTimer = setTimeout(() => closePops(hovered + 1), 600)
  }
  function goTo(r, touch) {
    closePops(0)
    pinned = true
    select(r.k, true)
    if (touch) openPopin(r)
    else setTimeout(() => pinned && sel === r.k && openPop(r, 0, anchor(r.k)), 300)
  }
  // Touch: one popin under the timeline.
  let popin = null
  function closePopin() {
    popin?.remove()
    popin = null
  }
  function openPopin(r) {
    const p = card(r, 0, true)
    p.className = "tl-popin"
    if (popin) popin.replaceWith(p)
    else el.appendChild(p)
    popin = p
  }
  // Hovering a marker opens its popup (at once when another is already open); off every marker, popups close.
  // A row's anchor on screen: its marker and, when shown, its What label.
  function anchor(k) {
    const m = drawn.find((d) => d.r.k === k), t = track.getBoundingClientRect()
    if (!m) return rows[k].mark.getBoundingClientRect()
    const half = m.r.src ? m.w / 2 : 4
    let l = m.x - half, r = m.x + half, top = m.what && m.r.wlabel.style.opacity > 0.3 ? Math.min(m.top, m.what[1]) : m.top
    if (m.what && m.r.wlabel.style.opacity > 0.3) (l = Math.min(l, m.what[0])), (r = Math.max(r, m.what[0] + m.what[2]))
    return { left: t.left + l, right: t.left + r, width: r - l, top: t.top + top, bottom: t.top + m.bottom, height: m.bottom - top }
  }
  // Hovering opens the popup of the row under the pointer once the timeline has settled under it (the fisheye moves
  // words as the pointer moves, so the test is made when the pointer rests, on the layout as it then stands).
  let rest = null
  function hoverAt(e) {
    rest = [local(e), localY(e)]
    clearTimeout(popTimer)
    clearTimeout(closeTimer)
    hovered = Math.max(hovered, -1)
    popTimer = setTimeout(function settle() {
      if (focus !== target) return (popTimer = setTimeout(settle, 30))
      const k = hit(...rest)
      if (k == null) return ((hovered = -2), pops.length && prune())
      if (pops[0]?.r.k !== k) (pinned || select(k, false), openPop(rows[k], 0, anchor(k)))
    }, pops.length ? 160 : 120)
  }

  function select(i, glide) {
    if (!rows.length) return
    sel = clamp(i, 0, rows.length - 1)
    if (glide) target = rows[sel].u
    kick()
  }
  // The row whose marker is nearest x (track px), laid out for focus f (by default as it will be once the focus arrives).
  // Under a picture: that picture (the one drawn on top), so a tap takes what it lands on.
  function nearest(x, f = target, y = null) {
    let marks = layout(f)
    // Branched: only the lane under the pointer (the nearest lane that has rows).
    if (lanes > 1 && y != null) {
      let l = lanes - 1
      while (l > 0 && y >= laneTop[l - 1]) l--
      const has = [...new Set(marks.map((m) => m.r.lane))].sort((a, b) => Math.abs(a - l) - Math.abs(b - l))[0]
      marks = marks.filter((m) => m.r.lane === has)
    }
    const fx = f * W
    const under = marks.filter((m) => Math.abs(m.x - x) <= (m.r.src ? m.w / 2 : 6))
    // Tapping the selected picture where smaller ones hide under it takes the hidden one nearest the focus.
    const others = under.filter((m) => m.r.k !== sel)
    if (others.length) return others.sort((p, q) => Math.abs(p.x - fx) - Math.abs(q.x - fx))[0].r.k
    if (under.length) return under[0].r.k
    let best = marks[0]
    for (const m of marks) Math.abs(m.x - x) < Math.abs(best.x - x) && (best = m)
    return best.r.k
  }
  // The row under the pointer, from the layout as last drawn: its marker (with a generous margin, down to its line) or
  // either of its words, whichever is nearest; none when the pointer is on empty ground.
  function hit(x, y, near = 24) {
    let best = null, bd = Infinity
    const box = (bx, by, bw, bh, k) => {
      const dx = Math.max(bx - x, 0, x - (bx + bw)), dy = Math.max(by - y, 0, y - (by + bh))
      const d = Math.hypot(dx, dy)
      if (d < bd) (bd = d), (best = k)
    }
    for (const m of drawn) {
      if (!m.shown) continue
      const half = m.r.src ? m.w / 2 : 4
      box(m.x - half, m.top, half * 2, m.bottom - m.top + 4, m.r.k)
      if (m.what && m.r.wlabel.style.opacity > 0.3) box(m.what[0], m.what[1], m.what[2], 18, m.r.k)
      if (m.name && m.r.label.style.opacity > 0.3) box(m.name[0], m.name[1], m.name[2], 18, m.r.k)
    }
    // The selected row (the one the pointer brought out) wins whenever it is near, so hovering its word or dot is enough.
    if (best !== sel && drawn.some((m) => m.r.k === sel)) {
      const keep = [best, bd]
      ;(best = null), (bd = Infinity)
      const m = drawn.find((d) => d.r.k === sel)
      const half = m.r.src ? m.w / 2 : 4
      box(m.x - half, m.top, half * 2, m.bottom - m.top + 4, sel)
      if (m.what) box(m.what[0], m.what[1], m.what[2], 18, sel)
      if (bd > near) [best, bd] = keep
    }
    return bd <= near ? best : null
  }
  function stop() {}
  const stepBy = (d) => {
    stop()
    select(sel + d, true)
    const k = sel
    clearTimeout(popTimer)
    popTimer = setTimeout(() => sel === k && openPop(rows[k], 0, anchor(k)), 300)
  }

  const local = (e) => e.clientX - track.getBoundingClientRect().left
  const localY = (e) => e.clientY - track.getBoundingClientRect().top
  let drag = null
  const onMove = (e) => {
    const touchy = e.pointerType !== "mouse"
    if (touchy && !drag) return
    if (drag && Math.abs(e.clientX - drag.x) > 6) drag.moved = true
    if (touchy && !drag.moved) return
    if (e.movementX || e.movementY || drag) stop()
    // A mouse resting on a word or marker holds the timeline still (so what it points at stays under it, as a link
    // does); on empty ground it scrubs through time.
    // While a popup is open the timeline holds still too, so the mouse can travel to it across empty ground; resting on
    // another word switches the popup to it.
    const on = !drag && !touchy ? hit(local(e), localY(e), 8) : null
    if (on != null || (!drag && !touchy && pops.length)) {
      if (on != null && !pinned && !pops.length) select(on, false)
    } else {
      target = clamp(local(e) / W, 0, 1)
      if (drag || !pinned) select(nearest(local(e), target, localY(e)), false)
    }
    if (!touchy) hoverAt(e)
    kick()
  }
  const onDown = (e) => {
    if (e.button > 0) return
    stop()
    el.focus({ preventScroll: true })
    drag = { x: e.clientX, id: e.pointerId, moved: false }
    if (e.pointerType !== "mouse") track.setPointerCapture?.(e.pointerId)
  }
  // A click or tap pins the row it lands on (in the layout as drawn) and the focus glides to it; after a drag, the row
  // the drag ended on. A pin holds against hover until the pointer comes back to the timeline.
  const onUp = (e) => {
    if (!drag) return
    const moved = drag.moved
    drag = null
    pinned = true
    select(moved ? nearest(local(e), target, localY(e)) : nearest(local(e), focus, localY(e)), true)
    if (e.pointerType !== "mouse" && (!moved || popin)) openPopin(rows[sel])
  }
  const onEnter = (e) => e.pointerType === "mouse" && (pinned = false)
  const onCancel = () => (drag = null)
  const onLeave = (e) => {
    if (e.pointerType === "mouse") (clearTimeout(popTimer), hovered === -1 && (hovered = -2), prune())
    if (e.pointerType === "mouse" && pinned && rows.length) (target = rows[sel].u), kick()
  }
  const onKey = (e) => {
    if (e.target !== el) return
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") (e.preventDefault(), stepBy(e.key === "ArrowLeft" ? -1 : 1))
    else if (e.key === "Escape") closePops(0)
    else stop()
  }
  let moveEv = null, moveRaf = 0
  track.addEventListener("pointermove", (e) => {
    moveEv = e
    moveRaf ||= requestAnimationFrame(() => ((moveRaf = 0), onMove(moveEv)))
  })
  track.addEventListener("pointerdown", onDown)
  track.addEventListener("pointerup", onUp)
  track.addEventListener("pointercancel", onCancel)
  track.addEventListener("pointerleave", onLeave)
  track.addEventListener("pointerenter", onEnter)
  el.addEventListener("keydown", onKey)
  el.addEventListener("wheel", stop, { passive: true })

  let resizeQueued = 0
  const ro = new ResizeObserver(() => {
    cancelAnimationFrame(resizeQueued)
    resizeQueued = requestAnimationFrame(() => {
      const before = W
      fit()
      if (before !== W) closePops(0)
      draw()
    })
  })
  ro.observe(host)
  ro.observe(scroller())
  // The table changed under us (the viewer re-rendered a new version): read it again, keeping the selection.
  let rebuildQueued = 0
  const mo = new MutationObserver(() => {
    clearTimeout(rebuildQueued)
    rebuildQueued = setTimeout(build, 50)
  })
  const watch = () => {
    mo.disconnect()
    mo.observe(host, { childList: true })
    for (const c of host.children) if (c !== el) mo.observe(c, { childList: true, subtree: true, characterData: true, attributes: true })
  }
  const mo2 = new MutationObserver(watch)
  mo2.observe(host, { childList: true })
  watch()
  build()

  return {
    destroy() {
      stop()
      cancelAnimationFrame(raf)
      cancelAnimationFrame(resizeQueued)
      clearTimeout(rebuildQueued)
      ro.disconnect()
      mo.disconnect()
      mo2.disconnect()
      closePops(0)
      el.remove()
      delete host.dataset.tl
    },
  }
}

// Every <div class="timeline"> under root that isn't mounted yet (the share calls this on load and after a live update).
export function mountAll(root) {
  for (const host of root.querySelectorAll("div.timeline")) if (host.dataset.tl !== "on") mountTimeline(host)
}
