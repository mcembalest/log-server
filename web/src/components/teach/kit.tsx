// The kit every How Log works picture is drawn with: completely faithful and simple, each organ's system in motion,
// in Tufte's spirit.
//
// Each organ is its own picture, in its own shape. Up is purpose: the user on top. Words sit on the page: names, and a word or
// two on a line only where a reader would otherwise guess. No boxes, fills, bands or row labels; containment is position
// and whitespace. Thin lines are the paths things really take, and a dot rides a line only for a real trip, in the right
// direction, one dot per trip, in story order on one cycle per picture (Trip). The one accent: the dots, and what the user sees.
// Reduced motion: the lines stay, the dots go. Depth is in the part modals (./parts.ts), one tap away.
// Every word is at least 14 of 440 units, so it is 11px in the 350px frame at 390 and nothing scrolls sideways.
// Nothing here is placed by hand: ELK lays every picture out (./graphs.ts, ./layout.mjs) and ./Diagram.tsx draws it with
// these pieces, so Flow, Label and Trip only ever get ELK's routes and label boxes.
import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type SVGProps } from "react"
import { cn } from "@/lib/utils"
import { lesson, MIN_TEXT_PX, type Topic } from "@/lib/teach"
import { openPart, openTeach } from "@/lib/modals"
import { PART } from "./parts"

export type Box = { x: number; y: number; w: number; h: number }
type Anchor = "start" | "middle" | "end"

export const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace"
export const DIAGRAM = "h-auto w-full select-none font-sans"
export const W = 440
export const SMALL = 14
// Average advance per character, for hit boxes.
const adv = (size: number, mono?: boolean) => size * (mono ? 0.61 : 0.53)

const reducedQuery = typeof window === "undefined" ? undefined : window.matchMedia("(prefers-reduced-motion: reduce)")
export const useReducedMotion = () =>
  useSyncExternalStore(
    (fn) => {
      reducedQuery?.addEventListener("change", fn)
      return () => reducedQuery?.removeEventListener("change", fn)
    },
    () => reducedQuery?.matches ?? false,
  )

// A picture's cycle, in seconds: every Trip in it is placed on this one clock.
const Cycle = createContext(0)

// A picture: 440 wide, the same at every width, at most 560px wide, and no words round it (no title, no caption:
// graphs.ts). T: its cycle, when things move in it.
export function Pic({ h, label, T = 0, children }: { h: number; label: string; T?: number; children: ReactNode }) {
  return (
    <figure>
      <div ref={legible} className={cn("mx-auto w-full max-w-[560px]", LEGIBLE)}>
        <svg viewBox={`0 0 ${W} ${h}`} className={DIAGRAM} role="img" aria-label={label} data-teach-cycle={T || undefined}>
          <Cycle.Provider value={T}>{children}</Cycle.Provider>
        </svg>
      </div>
    </figure>
  )
}

// One real trip: a dot rides the path d (drawn by a Flow already, in the direction it is written) from second t0 to
// second t1 of the picture's cycle, and is gone the rest of it. Under reduced motion, nothing.
export function Trip({ d, at: [t0, t1] }: { d: string; at: [number, number] }) {
  const T = useContext(Cycle)
  const reduced = useReducedMotion()
  if (reduced || !T) return null
  const f = (t: number) => Math.min(Math.max(t / T, 0.001), 0.999).toFixed(4)
  const a = f(t0)
  const b = f(t1)
  return (
    <circle r={4.5} opacity={0} strokeWidth={1.5} className="pointer-events-none fill-brand stroke-(--panel)" aria-hidden>
      <animateMotion dur={`${T}s`} repeatCount="indefinite" path={d} keyPoints="0;0;1;1" keyTimes={`0;${a};${b};1`} calcMode="linear" />
      <animate attributeName="opacity" dur={`${T}s`} repeatCount="indefinite" values="0;1;0" keyTimes={`0;${a};${b}`} calcMode="discrete" />
    </circle>
  )
}

// ---- Words ----

// A label on a line: a word or two, with a halo of the panel (--panel, set in Host.tsx) so it reads over the line.
export function Label({
  x,
  y,
  children,
  anchor = "start",
  size = SMALL,
  part,
  mono,
  rotate,
}: {
  x: number
  y: number
  children: string
  anchor?: Anchor
  size?: number
  part?: string
  mono?: boolean
  rotate?: boolean
}) {
  const t = (
    <text
      x={x}
      y={y}
      textAnchor={anchor}
      fontSize={size}
      fontFamily={mono ? MONO : undefined}
      transform={rotate ? `rotate(-90 ${x} ${y})` : undefined}
      strokeWidth={5}
      strokeLinejoin="round"
      style={{ paintOrder: "stroke" }}
      className="fill-muted-foreground stroke-(--panel)"
    >
      {children.includes("\n")
        ? children.split("\n").map((l, i) => (
            <tspan key={i} x={x} dy={i ? size + LABEL_GAP : 0}>
              {l}
            </tspan>
          ))
        : children}
    </text>
  )
  if (!part) return t
  const b = around(x, y, children, size, anchor, mono)
  return <PartLink id={part} b={rotate ? { x: x - b.h + 4, y: y - b.w + (anchor === "start" ? 0 : b.w / 2), w: b.h, h: b.w } : b} rx={6}>{t}</PartLink>
}

// ---- Lines ----

export type Dir = "r" | "d" | "l" | "u"
export function Arrow({ x, y, dir }: { x: number; y: number; dir: Dir }) {
  const k = 4.5
  const pts =
    dir === "r"
      ? [[x, y], [x - k * 1.4, y - k * 0.8], [x - k * 1.4, y + k * 0.8]]
      : dir === "l"
        ? [[x, y], [x + k * 1.4, y - k * 0.8], [x + k * 1.4, y + k * 0.8]]
        : dir === "d"
          ? [[x, y], [x - k * 0.8, y - k * 1.4], [x + k * 0.8, y - k * 1.4]]
          : [[x, y], [x - k * 0.8, y + k * 1.4], [x + k * 0.8, y + k * 1.4]]
  return <polygon points={pts.map((p) => p.join(",")).join(" ")} className="fill-foreground/45" />
}

// A path: a hairline, an arrowhead at each end something arrives at, and its label where given.
// dotted: a view drawn from records, or a line that is only sometimes there.
export function Flow({
  d,
  ends = [],
  label,
  at,
  anchor = "start",
  part,
  dotted,
  mono,
}: {
  d: string
  ends?: { x: number; y: number; dir: Dir }[]
  label?: string
  at?: [number, number]
  anchor?: Anchor
  part?: string
  dotted?: boolean
  mono?: boolean
}) {
  const body = (
    <g>
      <path d={d} strokeWidth={1.1} strokeDasharray={dotted ? "2 4" : undefined} strokeLinecap="round" strokeLinejoin="round" className="fill-none stroke-foreground/35 transition-colors group-hover:stroke-brand group-active:stroke-brand" />
      {ends.map((e) => (
        <Arrow key={`${e.x},${e.y}`} {...e} />
      ))}
      {label && at && <Label x={at[0]} y={at[1]} anchor={anchor} mono={mono}>{label}</Label>}
    </g>
  )
  if (!part) return body
  // As a part: the line's own span and its label, at least a finger wide.
  const pts = absolute(d)
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const lb = label && at ? around(at[0], at[1], label, SMALL, anchor, mono) : undefined
  const x0 = Math.min(...xs, lb?.x ?? Infinity) - 6
  const y0 = Math.min(...ys, lb?.y ?? Infinity) - 4
  const x1 = Math.max(...xs, lb ? lb.x + lb.w : -Infinity) + 6
  const y1 = Math.max(...ys, lb ? lb.y + lb.h : -Infinity) + 4
  // Hit only along the line itself (and its label), so an elbow's corner never covers another part.
  const hit = (
    <g>
      <path d={d} strokeWidth={18} strokeLinecap="round" strokeLinejoin="round" pointerEvents="stroke" className="fill-none stroke-transparent" />
      {lb && <rect x={lb.x} y={lb.y} width={lb.w} height={lb.h} className="fill-transparent" />}
    </g>
  )
  return <PartLink id={part} b={{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }} rx={6} hit={hit}>{body}</PartLink>
}

// The points of a path of M, L, H and V commands (absolute), for a line's hit box.
function absolute(d: string): [number, number][] {
  const out: [number, number][] = []
  let x = 0
  let y = 0
  for (const m of d.matchAll(/([MLHV])\s*([-\d.,\s]+)/g)) {
    const n = m[2].trim().split(/[\s,]+/).map(Number)
    if (m[1] === "H") for (const v of n) out.push([(x = v), y])
    else if (m[1] === "V") for (const v of n) out.push([x, (y = v)])
    else for (let i = 0; i + 1 < n.length; i += 2) out.push([(x = n[i]), (y = n[i + 1])])
  }
  return out
}

// ---- Links ----

// iOS Safari applies :active (the press outline, group-active) only to an element with a touch listener.
const pressable = () => {}

// A name, and when it opens something (link) a faint underline under it, as the app's other links have (underline
// decoration-muted-foreground/40), the accent on hover or press. The underline is the drawn text's own width, measured.
export function Name({ link, children, ...text }: SVGProps<SVGTextElement> & { link?: boolean; children: string }) {
  const ref = useRef<SVGTextElement>(null)
  const [span, setSpan] = useState<[number, number]>()
  useLayoutEffect(() => {
    if (!link || !ref.current) return
    const b = ref.current.getBBox()
    setSpan([b.x, b.x + b.width])
  }, [link, children, text.x, text.y, text.fontSize])
  return (
    <>
      <text ref={ref} {...text}>
        {children}
      </text>
      {link && span && <path d={`M${span[0]},${Number(text.y) + 3} H${span[1]}`} strokeWidth={1} className="pointer-events-none fill-none stroke-muted-foreground/40 transition-colors group-hover:stroke-brand group-active:stroke-brand" />}
    </>
  )
}

// A thing another tab explains: a link to that tab over the box b. Nothing changes until it is hovered or focused;
// then b is outlined in the accent.
export function To({ topic, b, rx = 8, children }: { topic: Topic; b: Box; rx?: number; children?: ReactNode }) {
  const go = (e: { preventDefault: () => void }) => {
    e.preventDefault()
    openTeach(topic)
  }
  return (
    <a href={`#teach/${topic}`} onClick={go} onTouchStart={pressable} aria-label={lesson(topic).title} className="group cursor-pointer outline-none" data-teach-link={topic}>
      <title>{`${lesson(topic).title} →`}</title>
      <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={rx} className="fill-transparent" />
      {children}
      <rect x={b.x - 3} y={b.y - 3} width={b.w + 6} height={b.h + 6} rx={rx + 3} strokeWidth={2} className="pointer-events-none fill-none stroke-brand opacity-0 transition-opacity group-hover:opacity-70 group-active:opacity-100 group-focus-visible:opacity-100" />
    </a>
  )
}

// A part of a picture: the part as drawn, made a link to its part modal (./parts.ts) over the box b. The hit area is
// at least 32 units tall, so a part is a finger's width on a phone.
export function PartLink({ id, b, rx = 8, hit: hitArea, children }: { id: string; b: Box; rx?: number; hit?: ReactNode; children?: ReactNode }) {
  const name = PART.get(id)?.name ?? id
  const h = Math.max(b.h, 32)
  const hit = { ...b, y: b.y - (h - b.h) / 2, h }
  const go = (e: { preventDefault: () => void }) => {
    e.preventDefault()
    openPart(id)
  }
  return (
    <a href={`#teach/${id}`} onClick={go} onTouchStart={pressable} aria-label={name} className="group cursor-pointer outline-none" data-teach-part={id}>
      <title>{`${name} →`}</title>
      {hitArea ?? <rect x={hit.x} y={hit.y} width={hit.w} height={hit.h} rx={rx} className="fill-transparent" />}
      {children}
      <rect x={hit.x - 3} y={hit.y - 3} width={hit.w + 6} height={hit.h + 6} rx={rx + 3} strokeWidth={2} className={cn("pointer-events-none fill-none stroke-brand opacity-0 transition-opacity group-focus-visible:opacity-100", !hitArea && "group-hover:opacity-70 group-active:opacity-100")} />
    </a>
  )
}

// The box around a label (its estimated width), to make a labelled line a part.
// A label's lines (a label may break with \n, one line under the other, LABEL_GAP apart).
export const LABEL_GAP = 4
export function around(x: number, y: number, text: string, size: number, anchor: Anchor = "start", mono?: boolean): Box {
  const lines = text.split("\n")
  const w = Math.max(...lines.map((l) => l.length)) * adv(size, mono) + 12
  const left = anchor === "start" ? x - 6 : anchor === "middle" ? x - w / 2 : x - w + 6
  return { x: left, y: y - size - 4, w, h: size + 10 + (lines.length - 1) * (size + LABEL_GAP) }
}

// ---- The tab ----

// A tab's surface: its pictures and nothing else (no line under them, no "tap" hint: a name that opens something is
// underlined, as the app's other links are, and outlined on hover or press).
export function Surface({ tab, children }: { tab: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6" data-teach-surface={tab}>
      {children}
    </div>
  )
}

// The one rule for diagram text (lib/teach MIN_TEXT_PX): a frame's picture is never drawn narrower than the width at
// which its smallest text renders at 11px; past that the frame scrolls sideways. Put on the frame holding the svg.
export const LEGIBLE = "overflow-x-auto overscroll-x-contain"
export function legible(frame: HTMLElement | null) {
  const svg = frame?.querySelector("svg")
  if (!svg) return
  const sizes = [...svg.querySelectorAll("text, tspan")].map((t) => parseFloat(getComputedStyle(t).fontSize)).filter((s) => s > 0)
  const vw = svg.viewBox.baseVal?.width
  if (!sizes.length || !vw) return
  svg.style.minWidth = `${Math.ceil((vw * MIN_TEXT_PX) / Math.min(...sizes))}px`
}
