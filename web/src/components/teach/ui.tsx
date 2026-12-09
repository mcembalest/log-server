// The UI tab: one app, the same window on the Mac and the phone. From the code at HEAD:
// - Every view is one window: a stock Dialog on the Mac, a Drawer on the phone (components/Modal.tsx, lib/mobile.ts).
// - The UI thread keeps the rules in its memo, ~/Artifacts/Log/UI.md, and briefs workers; workers read the memo first,
//   build from stock shadcn components and commit to web/; a change to a view the user uses waits for their yes.
// - What the user opens and taps goes to log_state use, never what they type (web/src/lib/use.ts, usage/use-api.ts handleUse).
//
// Drawn by ELK from ./graphs.ts (the "ui" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function UiPicture() {
  return <Diagram id="ui" />
}

export default function UiLesson() {
  return (
    <Surface tab="ui">
      <UiPicture />
    </Surface>
  )
}
