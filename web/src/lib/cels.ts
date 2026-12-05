// Opening Rexcel's Sheet (components/Sheet) from anywhere: its top-bar icon, a "watch" link on an [event] line, a
// todo's worker, or a cel(x) mention in the chat. Kept tiny: it is in the main bundle, the viewer is a lazy chunk.
import { openModal } from "@/lib/modals"

// A cel by its block id, or by its address label (cel(10.1) -> "10.1"), resolved against the live sheet.
export type CelTarget = { block?: string; label?: string; worker?: string }
export type SheetTarget = { cel?: CelTarget }

// It opens at /#sheet, or on one cel: /#sheet/1.0 (an address), /#sheet/maestro (a worker) (lib/modals).
export const openSheet = (t: SheetTarget = {}) => openModal({ kind: "sheet", cel: t.cel })
export const openCel = (cel: CelTarget) => openSheet({ cel })

// cel(0.10), cel(10.1), cel(.) as written in the chat and in event notes.
export const CEL_MENTION = /\bcel\(([01]*\.[01]*)\)/g

// Assistant text with each bare cel(x) mention made a link (#cel=x) the markdown renderer opens live. Fenced code and
// inline code are left alone.
export function celLinks(text: string): string {
  if (!text.includes("cel(")) return text
  return text
    .split(/(^ {0,3}(?:`{3,}|~{3,})[\s\S]*?^ {0,3}(?:`{3,}|~{3,})[ \t]*$)/m)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .split(/(`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\))/)
            .map((s, j) => (j % 2 ? s : s.replace(CEL_MENTION, (m, addr) => `[${m}](#cel=${addr})`)))
            .join(""),
    )
    .join("")
}

export const celHref = (href?: string) => (href?.startsWith("#cel=") ? decodeURIComponent(href.slice(5)) : undefined)
