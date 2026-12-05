// The Ref tab: what the work reads and cites. From the code at HEAD:
// - the user reads Ref (components/systems.tsx SYSTEMS, components/Library.tsx); the reader keeps their place in log_state
//   reading (reading.mjs handleReading).
// - ~/Ref is the user's own files: reading/, software/, hardware/, images/; README.md in it is a generated view of the
//   log_state ref-catalog records (scripts/ref-catalog.mjs STORE, render; f1d6128).
// - Scan.app writes annotated scans beside a paper (~/Code/scan); log and workers add sources and set catalog records.
//
// Drawn by ELK from ./graphs.ts (the "ref" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function RefPicture() {
  return <Diagram id="ref" />
}

export default function RefLesson() {
  return (
    <Surface tab="ref">
      <RefPicture />
    </Surface>
  )
}
