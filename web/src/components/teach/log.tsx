// How Log works, the Log tab: the whole, at the highest level only.
// The user's drawing (~/Artifacts/Log/drawing.jpg; decisions.md: "User on top -> main chat
// -> four organs (Ref, Memory, Todos, Artifacts) -> message bus -> Workers; Usage and UI cross-cut"): the user over the main
// chat, the four organs hanging from it and Workers off it by a brief. UI and Usage cut across everything, so they are
// not peers in the graph: the tab's one line names them, with log.sqlite, the one record (state.mjs: "One system of
// record"), and the user's own files beside it.
//
// Drawn by ELK from ./graphs.ts (the "log" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function LogPicture() {
  return <Diagram id="log" />
}

export default function LogLesson() {
  return (
    <Surface tab="log">
      <LogPicture />
    </Surface>
  )
}
