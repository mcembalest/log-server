// The Artifacts tab: the user's documents, each with its own thread, homed in one room. Drawn as the original did (7fd4d8d^
// threads.tsx): rooms nested from the main chat down, now by indent and a hairline home tree instead of boxes. From the
// code at HEAD:
// - Every artifact and room has one home room (a66fd61: references and co-owners cut), so homes make a tree from the
//   main chat (artifacts.mjs; components/ArtifactView.tsx shows it).
// - An artifact's thread writes its versions with the artifact tool (artifactTool); every version is kept with its
//   writer (rexcel.artifact); the user talks to the thread, or saves a version themselves (httpWriter { kind: "max" }).
// - A file can back an artifact: each version is written to it, and an edit on disk comes back as a version (writeThrough).
// - A thread flags up one room (flagUp); at the main chat a flag becomes a gated todo; tell reaches any thread.
//
// Drawn by ELK from ./graphs.ts (the "artifacts" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function ArtifactsPicture() {
  return <Diagram id="artifacts" />
}

export default function ArtifactsLesson() {
  return (
    <Surface tab="artifacts">
      <ArtifactsPicture />
    </Surface>
  )
}
