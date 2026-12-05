// When a live block's log.send may go out (briefs/BRIEF-origin-split-2.md). A ```live block is HTML a thread wrote,
// running in a sandboxed frame (App.tsx LiveBlock). Its send is forwarded only within CLICK_MS of the user's own click or key
// inside that frame, at most once per click, and it goes out marked via "card" (the server prefixes "(via a card) " for
// the model and keeps data.via on the entry). So a block never speaks on load, and never as the user typing.
//
// The parent can't see events inside a cross-origin frame, so it keeps its own record of when one went in (touchedAt):
// - the view's window blurs with the frame as its activeElement: a click (or a tab) just moved focus into the frame;
// - the frame's bridge (BRIDGE in App.tsx, injected by the view ahead of the block's own code) reports a trusted
//   pointerdown or keydown ("log:touch"). A block can post that message itself, so the parent counts it only while its
//   own navigator.userActivation.isActive is true (a trusted click or key in a frame activates its ancestors too, HTML's
//   activation notification, and no script can set it) and the frame holds focus (a click elsewhere in the view moves
//   focus away). A forged touch can therefore only stretch a real click in that frame to the browser's activation
//   window (a few seconds), never make one.
// A send then needs, at that moment: the bridge's own `act` (the frame's navigator.userActivation.isActive), the
// parent's activation, the frame still focused, and touchedAt within CLICK_MS; touchedAt is spent by the send.
// Without navigator.userActivation (an old browser) parentActive is undefined and only the blur record counts.
export const CLICK_MS = 1000

export type Activation = { parentActive: boolean | undefined; focused: boolean }

// A "log:touch" from the frame's bridge: recorded only when the parent's own evidence agrees.
export const touchCounts = ({ parentActive, focused }: Activation): boolean => parentActive === true && focused

export type LiveSendFacts = Activation & {
  act: unknown // the bridge's report: true when the frame had transient activation as it sent
  touchedAt: number | undefined
  now: number
}

export function maySend({ act, parentActive, focused, touchedAt, now }: LiveSendFacts): boolean {
  if (act !== true) return false
  if (parentActive === false) return false
  if (!focused) return false
  return touchedAt !== undefined && now - touchedAt >= 0 && now - touchedAt <= CLICK_MS
}

// A block's log.expand (round 3, briefs/BRIEF-origin-split-3.md): laying a block over the whole view is the same kind
// of act as a send, so it needs the same evidence of the user's own click or key in that frame (it doesn't spend the click).
// Putting it back (on: false) and Esc always work; the view's own Expand button needs nothing from the block.
export const mayExpand = (facts: LiveSendFacts): boolean => maySend(facts)

// How tall a block may draw in its slot: what it asks for (log:resize, or its measured content), never more than
// LIVE_CAP of the view, and the overflow scrolls inside the frame. The CSS height LiveBlock gives the iframe, and the
// pixel height it comes to for a view of a given height (the bench's check).
export const LIVE_CAP = 0.6
export const MAX_ASK = 100_000 // a number no block needs; keeps a huge or odd ask out of the CSS
export const liveHeight = (asked: number, mobile = false) =>
  `min(${Math.max(0, Math.min(MAX_ASK, Math.ceil(asked)))}px, ${LIVE_CAP * 100}${mobile ? "dvh" : "vh"})`
export const liveHeightPx = (asked: number, viewport: number) => Math.min(Math.max(0, Math.ceil(asked)), Math.floor(LIVE_CAP * viewport))
