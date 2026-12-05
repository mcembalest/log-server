// The Memory tab: what a thread has in mind, and where it comes from. From the code at HEAD:
// - In mind, before every model call, in order (memory.mjs pinnedSection; standing.mjs; keys.mjs; compaction.mjs
//   compactionText): the prompt (log.mjs preamble; code, not a row, so it is a part linked from every thread, not drawn), the pinned topics, the thread's standing asks, its keys, the latest
//   compaction's text, and the entries since it, verbatim.
// - Kept, all rows of log.sqlite: memory (every version of every topic, memtable.mjs; bfe181d), pins (pins.mjs),
//   standing (standing.mjs; 7626d6f), keys, entries.
// - the user pins and edits in the Memory window (components/MemoryModal.tsx; memory.mjs handleMemory); a thread writes
//   facts, keys, asks and every entry (memtable.mjs memoryTool, keys.mjs keysTool, standing.mjs standingTool).
//
// Drawn by ELK from ./graphs.ts (the "memory" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function MemoryPicture() {
  return <Diagram id="memory" />
}

export default function MemoryLesson() {
  return (
    <Surface tab="memory">
      <MemoryPicture />
    </Surface>
  )
}
