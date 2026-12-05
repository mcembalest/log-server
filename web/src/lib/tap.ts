// A gate's answer buttons and the tap line, as plain logic (no React; briefs/BRIEF-tap-once.md). The modal draws what
// this says. Every button sends the user's word as an ordinary [todo <id>] message (/api/send).
export type TapGate = { review?: unknown[]; choices?: string[] }
export type GateButton = { label: string; pressed: boolean; quiet: boolean; disabled: boolean; outline: boolean; word: string }

export const isApproved = (s: string) => /^approved?$/i.test(s.trim())
// "Approved" when the tap was "approved" (the server's word for the Approve button), otherwise the choice as tapped.
export const tapLabel = (text: string) => (isApproved(text) ? "Approved" : text)
// Pending "approved" counts as pressing a choice labelled "Approve" (case-insensitive).
export const pressedBy = (tap: string | undefined, label: string) => !!tap && (tap === label || (isApproved(tap) && /^approve$/i.test(label.trim())))

// The buttons a gate offers. tap: the user's answer as the view knows it (pending, or tapped just now); busy: a request is
// in flight. A pressed button is inert; all of them are while busy. Null for a gate the review list draws.
export function gateButtons(g: TapGate, tap: string | undefined, busy: boolean): GateButton[] | null {
  const b = (label: string, word: string, outline = false): GateButton => {
    const pressed = pressedBy(tap, label)
    return { label, pressed, quiet: outline || (!!tap && !pressed), disabled: pressed || busy, outline, word }
  }
  if (g.review?.length) return null
  if (g.choices?.length) return g.choices.map((c) => b(c, c))
  return [b("Approve", "approved")]
}

// What the gate shows: the answered line (no buttons) when there is an answer and he hasn't asked to change it,
// otherwise the buttons.
export function gateView(g: TapGate, tap: { text: string; at: number } | undefined, changing: boolean, busy: boolean) {
  const answered = !!tap && !changing
  return { answered, line: tap ? `✓ ${tapLabel(tap.text)}` : undefined, buttons: answered ? [] : gateButtons(g, tap?.text, busy) }
}
