// A full-screen terminal app (a cel on the alternate screen: a tui canvas, a game, a dashboard) drawn as pixels.
// xterm parses each frame off-screen; this paints its cells into a <canvas>, block elements (▀▄█▌▐ and the shades) as
// exact rectangles, so half-block pixel art comes out as square pixels in its true colours rather than font glyphs
// with seams. Cells are twice as tall as wide. It fills the width it's given, keeping the terminal's shape.
// In control, the pointer and keys go to the app as a terminal would send them (SGR mouse reports when the app asked
// for the mouse, keys as their escape sequences), through onData.
import { Terminal as XTerm, type IBufferCell } from "@xterm/xterm"
import { useEffect, useRef, useState } from "react"
import { cn } from "@/lib/utils"

type Frame = { cols: number; rows: number; vt: string }
type Feed = { frame?: Frame; subs: Set<() => void> }

// Does this frame belong to a full-screen app? Rex puts the terminal's modes at the head of each frame.
export const isCanvasFrame = (f?: Frame) => !!f && /\x1b\[\?1049h/.test(f.vt)

const BG = "#141414"
const FG = "#e6e6e6"
const ANSI = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"]
const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`
const palette = (i: number) => {
  if (i < 16) return ANSI[i]
  if (i >= 232) {
    const v = 8 + (i - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  const c = i - 16
  const step = (x: number) => (x ? 55 + x * 40 : 0)
  return `rgb(${step(Math.floor(c / 36))},${step(Math.floor(c / 6) % 6)},${step(c % 6)})`
}
const fgOf = (c: IBufferCell) => (c.isFgRGB() ? hex(c.getFgColor()) : c.isFgPalette() ? palette(c.getFgColor()) : FG)
const bgOf = (c: IBufferCell) => (c.isBgRGB() ? hex(c.getBgColor()) : c.isBgPalette() ? palette(c.getBgColor()) : BG)

// Block elements as fractions of the cell: [x, y, w, h], drawn in the foreground colour.
const BLOCKS: Record<string, [number, number, number, number]> = {
  "▀": [0, 0, 1, 0.5], "▄": [0, 0.5, 1, 0.5], "█": [0, 0, 1, 1], "▌": [0, 0, 0.5, 1], "▐": [0.5, 0, 0.5, 1],
  "▁": [0, 7 / 8, 1, 1 / 8], "▂": [0, 6 / 8, 1, 2 / 8], "▃": [0, 5 / 8, 1, 3 / 8], "▅": [0, 3 / 8, 1, 5 / 8], "▆": [0, 2 / 8, 1, 6 / 8], "▇": [0, 1 / 8, 1, 7 / 8],
  "▔": [0, 0, 1, 1 / 8], "▕": [7 / 8, 0, 1 / 8, 1], "▏": [0, 0, 1 / 8, 1],
}
const QUADS: Record<string, number> = { "▖": 4, "▗": 8, "▘": 1, "▝": 2, "▙": 13, "▚": 9, "▛": 7, "▜": 11, "▞": 6, "▟": 14 } // bits: TL 1, TR 2, BL 4, BR 8
const SHADES: Record<string, number> = { "░": 0.25, "▒": 0.5, "▓": 0.75 }

const KEYS: Record<string, string> = {
  Enter: "\r", Tab: "\t", Backspace: "\x7f", Escape: "\x1b", ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
  Home: "\x1b[H", End: "\x1b[F", PageUp: "\x1b[5~", PageDown: "\x1b[6~", Delete: "\x1b[3~",
}

// fill: take the box's whole height too (a cel's own view); else as wide as it can be up to maxHeight px tall
// (default 40% of the window), centred.
// sizeTo: the app's terminal follows the box (a cel detached for a panel): about 8×16 px a cell, so half-blocks are
// square pixels; told after the box settles.
export function CelCanvas({ feed, control, onData, fill, maxHeight, sizeTo }: { feed: Feed; control?: boolean; onData?: (d: string) => void; fill?: boolean; maxHeight?: number; sizeTo?: (cols: number, rows: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [shape, setShape] = useState<[number, number]>([80, 24])
  const mouse = useRef({ on: false, motion: false, held: -1, last: "" })
  const send = useRef(onData)
  send.current = onData
  const ctl = useRef(control)
  ctl.current = control

  useEffect(() => {
    const t = new XTerm({ cols: 80, rows: 24, scrollback: 0, allowProposedApi: true })
    const cell = t.buffer.active.getNullCell()
    let raf = 0
    let shown: string | undefined
    let disposed = false
    const draw = () => {
      raf = 0
      const c = canvas.current
      const b = box.current
      if (!c || !b || disposed) return
      const { cols, rows } = t
      const dpr = window.devicePixelRatio || 1
      const cw = Math.max(1, Math.floor(Math.min((b.clientWidth * dpr) / cols, ((fill ? b.clientHeight : (maxHeight ?? Math.min(window.innerHeight * 0.4, 420))) * dpr) / (2 * rows))))
      const ch = cw * 2
      if (c.width !== cw * cols || c.height !== ch * rows) {
        c.width = cw * cols
        c.height = ch * rows
      }
      c.style.width = `${(cw * cols) / dpr}px`
      c.style.height = `${(ch * rows) / dpr}px`
      const g = c.getContext("2d", { alpha: false })!
      g.textBaseline = "middle"
      g.font = `${Math.round(ch * 0.78)}px ui-monospace, SFMono-Regular, Menlo, monospace`
      const buf = t.buffer.active
      for (let y = 0; y < rows; y++) {
        const line = buf.getLine(buf.viewportY + y)
        for (let x = 0; x < cols; x++) {
          if (!line?.getCell(x, cell)) continue
          let fg = fgOf(cell)
          let bg = bgOf(cell)
          if (cell.isInverse()) [fg, bg] = [bg === BG ? FG : bg, fg === FG ? BG : fg]
          const px = x * cw
          const py = y * ch
          g.fillStyle = bg
          g.fillRect(px, py, cw, ch)
          const s = cell.getChars()
          if (!s || s === " " || cell.isInvisible()) continue
          g.fillStyle = fg
          const r = BLOCKS[s]
          if (r) {
            g.fillRect(px + Math.round(r[0] * cw), py + Math.round(r[1] * ch), Math.round(r[2] * cw), Math.round(r[3] * ch))
            continue
          }
          const q = QUADS[s]
          if (q) {
            const hw = cw / 2
            const hh = ch / 2
            if (q & 1) g.fillRect(px, py, hw, hh)
            if (q & 2) g.fillRect(px + hw, py, cw - hw, hh)
            if (q & 4) g.fillRect(px, py + hh, hw, ch - hh)
            if (q & 8) g.fillRect(px + hw, py + hh, cw - hw, ch - hh)
            continue
          }
          const shade = SHADES[s]
          if (shade) {
            g.globalAlpha = shade
            g.fillRect(px, py, cw, ch)
            g.globalAlpha = 1
            continue
          }
          g.globalAlpha = cell.isDim() ? 0.6 : 1
          g.font = `${cell.isBold() ? "600 " : ""}${Math.round(ch * 0.78)}px ui-monospace, SFMono-Regular, Menlo, monospace`
          g.fillText(s, px, py + ch / 2, cw * Math.max(1, cell.getWidth()))
          g.globalAlpha = 1
        }
      }
    }
    const schedule = () => void (raf ||= requestAnimationFrame(draw))
    const update = () => {
      const f = feed.frame
      if (!f || f.vt === shown) return
      shown = f.vt
      const cols = Math.max(2, f.cols || 80)
      const rows = Math.max(1, f.rows || 24)
      if (t.cols !== cols || t.rows !== rows) {
        t.resize(cols, rows)
        setShape([cols, rows])
      }
      const m = f.vt.match(/\x1b\[\?(1000|1002|1003)h/g)
      mouse.current.on = !!m
      mouse.current.motion = !!m?.some((x) => x.includes("1003"))
      t.write(`\x1bc${f.vt}`, schedule)
    }
    feed.subs.add(update)
    update()
    const ro = new ResizeObserver(schedule)
    ro.observe(box.current!)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      feed.subs.delete(update)
      ro.disconnect()
      t.dispose()
    }
  }, [feed, fill, maxHeight])

  useEffect(() => {
    if (control) canvas.current?.focus()
  }, [control])

  const told = useRef(sizeTo)
  told.current = sizeTo
  const sized = !!sizeTo
  useEffect(() => {
    if (!sized) return
    let timer = 0
    let last = ""
    const tell = () => {
      const b = box.current
      if (!b) return
      // the panel's height: as set, else what its garment leaves below the cel's own header
      const g = b.closest("[data-garment]")
      const h = maxHeight ?? (g ? g.getBoundingClientRect().bottom - b.getBoundingClientRect().top - 8 : Math.min(window.innerHeight * 0.4, 420))
      if (b.clientWidth < 100) return
      const cols = Math.max(20, Math.min(400, Math.floor(b.clientWidth / 8)))
      const rows = Math.max(6, Math.min(200, Math.floor(h / 16)))
      if (`${cols}x${rows}` === last) return
      last = `${cols}x${rows}`
      told.current?.(cols, rows)
    }
    const ro = new ResizeObserver(() => (clearTimeout(timer), (timer = window.setTimeout(tell, 300))))
    ro.observe(box.current!)
    const g = box.current!.closest("[data-garment]")
    if (g) ro.observe(g)
    return () => (clearTimeout(timer), ro.disconnect())
  }, [sized, fill, maxHeight])

  // SGR mouse report for a pointer event; motion only when it moves to another cell.
  const report = (e: React.PointerEvent | React.WheelEvent, kind: "down" | "up" | "move" | "wheel") => {
    const m = mouse.current
    if (!ctl.current || !m.on) return
    const c = canvas.current!
    const r = c.getBoundingClientRect()
    const x = Math.min(shape[0], Math.max(1, Math.floor(((e.clientX - r.left) / r.width) * shape[0]) + 1))
    const y = Math.min(shape[1], Math.max(1, Math.floor(((e.clientY - r.top) / r.height) * shape[1]) + 1))
    let b: number
    if (kind === "wheel") b = (e as React.WheelEvent).deltaY < 0 ? 64 : 65
    else if (kind === "move") {
      if (m.held < 0 && !m.motion) return
      b = (m.held < 0 ? 3 : m.held) + 32
    } else b = (e as React.PointerEvent).button === 1 ? 1 : (e as React.PointerEvent).button === 2 ? 2 : 0
    if (kind === "down") m.held = b
    if (kind === "up") m.held = -1
    const seq = `\x1b[<${b};${x};${y}${kind === "up" ? "m" : "M"}`
    if (kind === "move" && seq === m.last) return
    m.last = seq
    send.current?.(seq)
  }

  return (
    <div ref={box} className={cn("grid w-full place-items-center", fill && "h-full")}>
      <canvas
        ref={canvas}
        tabIndex={control ? 0 : -1}
        className={cn("block outline-none", control && "cursor-crosshair")}
        onContextMenu={(e) => control && mouse.current.on && e.preventDefault()}
        onPointerDown={(e) => (control && canvas.current?.focus(), report(e, "down"))}
        onPointerUp={(e) => report(e, "up")}
        onPointerMove={(e) => report(e, "move")}
        onWheel={(e) => report(e, "wheel")}
        onKeyDown={(e) => {
          if (!ctl.current || e.metaKey) return
          const k = e.ctrlKey && e.key.length === 1 ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 31) : KEYS[e.key] ?? (e.key.length === 1 ? e.key : "")
          if (!k) return
          e.preventDefault()
          e.stopPropagation()
          send.current?.(k)
        }}
      />
    </div>
  )
}
