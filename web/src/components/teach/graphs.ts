// How Log works' pictures as graphs: names, the real flows between them, and the order things travel them. No
// coordinates: ELK lays every picture out (./layout.mjs writes ./layout.json, check.ts fails if it is stale or if a
// picture carries a hand-written coordinate), and ./Diagram.tsx draws ELK's boxes and routes: proper diagram
// software, nothing hand-rolled.
//
// Show, don't describe: a picture is names, plain verbs on its edges, and the
// motion. No title, no caption, no sublabel that explains: a node's sub is only ever itself a name (a real path, a
// result's names), and check.ts fails on a title or a non-mono sub over 3 words. If a picture needs words to make
// sense, fix its names and edges. Up is purpose: the user is the first partition, on top. An edge is a real flow, in its
// direction, with a plain verb where a reader would otherwise guess; its part (./parts.ts) holds the file#symbol, and
// depth (a lifecycle's other actions, its invariants) is in the part modals, a tap away. trip: the edge's
// place in the story, so its dot plays in order (equal numbers play together); back: a trip the other way along a
// two-way edge. The one accent: the dots, and what the user sees (sees).
//
// Data only (Node imports this file for layout.ts and check.ts, stripping the types): no imports, no JSX.

export type GNode = {
  id: string
  name: string
  sub?: string[] // under the name, one entry per line: only ever itself a name (a path, a result), never an explanation
  part?: string
  topic?: string // a link to another tab
  sees?: boolean // what the user sees: the accent
  mono?: boolean // a real name: a file, a table, a branch
  view?: boolean // a generated view of records, or a heading: muted, italic
  size?: number
  p?: number // ELK partition: 0 is the top
  in?: string // the group it sits in
}
export type GEdge = {
  from: string
  to: string
  label?: string
  part?: string
  mono?: boolean
  dotted?: boolean // a view drawn from records, or a file that only sometimes backs it
  both?: boolean // an arrowhead at each end
  plain?: boolean // no arrowhead: a home, not a flow
  trip?: number
  back?: number
  straight?: boolean // the main path: ELK keeps it on one straight line
  loop?: boolean // a lifecycle's back edge: one U, on the main path's left
  tail?: boolean // its label sits by its source, taking no row of its own
  aside?: boolean // a side path off the main path: it leaves and rejoins the main path on the left
}
// A group: outline is a hairline round it (the shape is the fact: the Mac's screen, the phone); divider is a dotted
// line under it (a lifecycle's "open" states); none is only a name at its top left.
export type GGroup = { id: string; name?: string; part?: string; mono?: boolean; style: "outline" | "divider" | "none"; round?: number; p?: number }
export type Graph = {
  id: string
  label: string // what a screen reader hears
  dir?: "DOWN" | "RIGHT"
  elk?: Record<string, string> // this picture's own ELK options
  nodes: GNode[]
  edges: GEdge[]
  groups?: GGroup[]
}

// A TLA+ action, as drawn: check.ts finds each in its spec (parts.ts SPECS; "job" unless named).
const act = (name: string, spec = "job") => (void spec, name)

// Type, in the 440-unit frame: 14 units is 11px at 390.
export const SIZE = { max: 18, big: 16, name: 15, small: 14 }
export const SUB = 14
export const LINE = 18 // a sub line's height
export const PAD = { across: 7, down: 5 } // round a name, so a line stops short of it
// A text's width, from Geist's and the mono font's average advance (ELK needs sizes before anything is drawn).
export const textWidth = (s: string, size: number, mono?: boolean) => s.length * size * (mono ? 0.61 : 0.55)
export const nodeSize = (n: GNode) => {
  const size = n.size ?? SIZE.name
  const w = Math.max(textWidth(n.name, size, n.mono), ...(n.sub ?? []).map((l) => textWidth(l, SUB)))
  return { w: Math.ceil(w + 2 * PAD.across), h: Math.ceil(size + 2 * PAD.down + (n.sub?.length ?? 0) * LINE) }
}
// A label may break onto a second line (\n), the lines LABEL_GAP apart (kit.tsx).
export const labelSize = (e: GEdge) => {
  const lines = (e.label ?? "").split("\n")
  return { w: Math.ceil(Math.max(...lines.map((l) => textWidth(l, SIZE.small, e.mono))) + 8), h: SIZE.small + 6 + (lines.length - 1) * (SIZE.small + 4) }
}

// ---- Log: the whole ----

const log: Graph = {
  id: "log",
  label:
    "The user asks the main chat, and it answers them. Ref, Memory, Todos and Artifacts hang from the main chat; it sets Workers a job only for long or parallel work, and the report comes back to it. UI and Usage cut across all of it.",
  // The user's drawing (~/Artifacts/Log/drawing.jpg): the user over the main chat, the organs hanging from it, Workers at the end
  // of its line. UI and Usage cut across everything, so they are the tab's one line, not peers in the graph.
  elk: { "elk.layered.crossingMinimization.forceNodeModelOrder": "true", "elk.spacing.nodeNode": "22" },
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "log/max", p: 0 },
    { id: "main", name: "the main chat", size: SIZE.big, part: "log/main", p: 1 },
    { id: "ref", name: "Ref", topic: "ref", p: 2 },
    { id: "memory", name: "Memory", topic: "memory", p: 2 },
    { id: "todos", name: "Todos", topic: "todos", p: 2 },
    { id: "artifacts", name: "Artifacts", topic: "artifacts", p: 2 },
    { id: "workers", name: "Workers", topic: "workers", p: 3 },
  ],
  edges: [
    // ev: server/inputs.ts:userInput; most of the user's messages go to the main chat (a count of log.user entries per thread)
    { from: "max", to: "main", label: "asks · answers", both: true, straight: true, part: "log/talks", trip: 1, back: 5 },
    // ev: home, not a flow: the user's drawing ~/Artifacts/Log/drawing.jpg hangs Ref from the main chat; Ref is an organ thread (usage/cost-items.ts:ORGAN_THREADS)
    { from: "main", to: "ref", plain: true },
    // ev: home, not a flow: the user's drawing ~/Artifacts/Log/drawing.jpg; Memory is an organ thread (usage/cost-items.ts:ORGAN_THREADS)
    { from: "main", to: "memory", plain: true },
    // ev: log.ts#rexcel (a thread sets its own job, only for long or parallel work, and lands it); job notes back to the setter: log.ts:deliver
    { from: "main", to: "workers", label: "jobs", both: true, straight: true, part: "log/bus", trip: 3, back: 4 },
    // ev: todos/todos.ts:todoTool; todo tool calls: main chat 107 (Todos thread 345)
    { from: "main", to: "todos", part: "todos/tool", trip: 2 },
    // ev: home, not a flow: the user's drawing ~/Artifacts/Log/drawing.jpg; every artifact's rooms climb to the main chat (artifacts/rooms.ts:flagUp)
    { from: "main", to: "artifacts", plain: true },
  ],
}

// ---- Ref ----

const ref: Graph = {
  id: "ref",
  label:
    "Scan.app scans into ~/Ref; log and workers add sources to it and set ref-catalog records, which render ~/Ref's README.md. Ref, the reader, opens ~/Ref and shows the user a page, and keeps their place in reading.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "ref/max", p: 0 },
    { id: "view", name: "Ref", sees: true, size: SIZE.big, part: "ref/view", p: 1 },
    { id: "reading", name: "reading", mono: true, size: SIZE.small, part: "ref/reading", p: 1 },
    { id: "files", name: "~/Ref", sub: ["reading/ software/ hardware/"], mono: true, size: SIZE.big, part: "ref/files", p: 2 },
    { id: "readme", name: "README.md", view: true, mono: true, size: SIZE.small, part: "ref/readme", p: 2 },
    { id: "catalog", name: "ref-catalog", mono: true, size: SIZE.small, part: "ref/catalog", p: 3 },
    { id: "scan", name: "Scan.app", part: "ref/scan", p: 4 },
    { id: "log", name: "log · workers", part: "ref/log", p: 4 },
  ],
  edges: [
    // ev: ~/Code/scan/scan.swift:annotated (writes annotated*.pdf beside the scanned paper)
    { from: "scan", to: "files", label: "scans", part: "ref/scans", trip: 1 },
    // ev: log.ts:preamble (fetch a source when the work needs it, into ~/Ref)
    { from: "log", to: "files", label: "sources", part: "ref/log", trip: 2 },
    // ev: scripts/ref-catalog.ts:records (set and rm change one ref-catalog record)
    { from: "log", to: "catalog", label: "sets", part: "ref/sets", trip: 3 },
    // ev: scripts/ref-catalog.ts:render
    { from: "catalog", to: "readme", label: "renders", dotted: true, part: "ref/renders", trip: 4 },
    // ev: ref/files.ts:handleFiles serves GET /api/dir; web/src/components/Library.tsx:fromReadme reads ~/Ref
    { from: "files", to: "view", label: "opens", part: "ref/files", trip: 5 },
    // ev: web/src/components/Library.tsx:SECTIONS; use taps: open library 41
    { from: "view", to: "max", label: "a page", part: "ref/view", trip: 6 },
    // ev: ref/reading.ts:handleReading
    { from: "view", to: "reading", label: "keeps", both: true, part: "ref/place", trip: 7 },
  ],
}

// ---- Memory ----

const memory: Graph = {
  id: "memory",
  label:
    "Left to right: the user opens the Memory window, which edits and pins topics, rows of log.sqlite. Each turn a thread has in mind, in order, after the prompt: pinned topics, from the memory and pins tables; standing asks, from standing; keys, as they are; the compaction and the recent entries, from entries; with each message of the user's, recall: the topic paragraphs and their past messages nearest in meaning. A thread writes back into entries.",
  dir: "RIGHT",
  // Where a table and what's in mind share a name (keys), it is one name; a line only where the names differ.
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "memory/max", p: 0 },

    { id: "view", name: "Memory", sees: true, part: "memory/view", p: 1 },
    { id: "thread", name: "a thread", part: "memory/thread", p: 1 },
    { id: "t-head", name: "log.sqlite", view: true, mono: true, size: SIZE.small, part: "log/sqlite", p: 2 },
    { id: "memory", name: "memory", mono: true, size: SIZE.small, part: "memory/table", p: 2 },
    { id: "pins", name: "pins", mono: true, size: SIZE.small, part: "memory/pinned", p: 2 },
    { id: "standing", name: "standing", mono: true, size: SIZE.small, part: "memory/standing", p: 2 },
    { id: "entries", name: "entries", mono: true, size: SIZE.small, part: "memory/entries", p: 2 },
    { id: "m-head", name: "in mind", view: true, part: "memory/prompt", p: 3 },
    { id: "m-topics", name: "pinned topics", part: "memory/facts", p: 3 },
    { id: "m-asks", name: "standing asks", part: "memory/thread", p: 3 },
    { id: "keys", name: "keys", mono: true, part: "memory/keys", p: 3 },
    { id: "m-compaction", name: "the compaction", part: "memory/summary", p: 3 },
    { id: "m-entries", name: "recent entries", part: "memory/compaction", p: 3 },
    { id: "m-recall", name: "recall", part: "memory/recall", p: 3 },
  ],
  edges: [
    // ev: memory/memory.ts:pinnedSection (log.ts section "pinned")
    { from: "memory", to: "m-topics", trip: 1 },
    // ev: memory/memory.ts:pinnedSection reads pins (memory/pins.ts:pinRows)
    { from: "pins", to: "m-topics", part: "memory/pins-arrow", trip: 1 },
    // ev: memory/standing.ts:standingSection (log.ts section "standing")
    { from: "standing", to: "m-asks", trip: 2 },
    // ev: harness/compaction.ts:compactionText (the compaction, an entry in entries)
    { from: "entries", to: "m-compaction", trip: 3 },
    // ev: log.ts:compactionText (pi's context: the entries after the last compaction)
    { from: "entries", to: "m-entries", trip: 4 },
    // ev: every thread's turn writes its entries to log.sqlite: log.ts:commit
    { from: "thread", to: "entries", part: "memory/facts", trip: 5 },
    // ev: memory/recall.ts:openRecall indexes unpinned topics by paragraph; log.ts:recalled adds them to the user's message
    { from: "memory", to: "m-recall", part: "memory/recall", trip: 4 },
    // ev: memory/recall.ts:openRecall indexes the user's own log.user entries from before the thread's last compaction
    { from: "entries", to: "m-recall", part: "memory/recall", trip: 4 },
    // ev: use taps: open memory 18
    { from: "max", to: "view", part: "memory/max", trip: 6 },
    // ev: memory/memory.ts:handleMemory
    { from: "view", to: "memory", part: "memory/edits", trip: 7 },
    // ev: memory/pins.ts:addPin, memory/memory.ts:handleMemory
    { from: "view", to: "pins", part: "memory/pins-arrow", trip: 7 },
  ],
}

// ---- Todos ----

const todos: Graph = {
  id: "todos",
  label:
    "The main chat adds a todo to log.todos, the one list. A gate goes up through Todos, the window, to the user; their tap goes to the Todos thread, which closes it on the list. Workers' commits carry Todo: <id>, so the todo lists its work.",
  // The fewest true lines: two writers, the gate up, the tap down, the work in. Read top to bottom by the dot.
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "todos/max", p: 0 },
    { id: "view", name: "Todos", sees: true, size: SIZE.big, part: "todos/list", p: 1 },
    { id: "thread", name: "Todos thread", part: "todos/threads", p: 1 },
    { id: "main", name: "the main chat", part: "todos/threads", p: 2 },
    { id: "doc", name: "log.todos", mono: true, part: "todos/doc", p: 3 },
    { id: "workers", name: "workers", part: "todos/workers", p: 4 },
  ],
  edges: [
    // ev: todos/todos.ts:todoTool; todo tool calls: main chat 107
    { from: "main", to: "doc", label: "adds", part: "todos/tool", trip: 1 },
    // ev: todos/todos.ts:GATES
    { from: "doc", to: "view", label: "a gate", part: "todos/gate", trip: 2 },
    // ev: server/push.ts:gatePushes; use taps: open todos 253, "Todos: n waiting on you" 165
    { from: "view", to: "max", label: "pushed", part: "todos/gate", trip: 3 },
    // ev: log.ts:todoWord sends a tap to the Todos thread (TODOS_THREAD); use taps: (todo row) 358, Approve 161
    { from: "max", to: "thread", label: "taps", part: "todos/tap", trip: 4 },
    // ev: todos/todos.ts:todoTool; todo tool calls: Todos thread 345
    { from: "thread", to: "doc", label: "closes", part: "todos/tool", trip: 6 },
    // ev: todos/todos.ts:declared (Todo: trailers; 843 in ~/Code/log's history)
    { from: "workers", to: "doc", label: "Todo: <id>", mono: true, part: "todos/commits", trip: 5 },
  ],
}

// specs/tla/TodoLifecycle.tla: a todo's status (none, pending, active, done) moved by todoTool. What else happens to an
// open one (Tap, Expire, Park, Fail, Recover, CostGate, Star) and the invariants are in its parts (todos/while-open,
// todos/holds), linked from todos/lifecycle.
const todoLife: Graph = {
  id: "todo-life",
  label:
    "From TodoLifecycle.tla. Add puts a todo on the list, pending or active; Drop takes it off from any state. Write moves it down the one line, pending, active, done, back from active to pending, and reopens a done one. While it is open: Tap, Expire, Park, Fail, Recover, CostGate and Star. It always holds DoneIsQuiet, ParkedIsGate and CostGateOnce.",
  // The main path on one straight line (pending, active, done); every way back on one side.
  elk: { "elk.layered.feedbackEdges": "true" },
  groups: [{ id: "list", name: "on the list", style: "divider", p: 1 }],
  nodes: [
    { id: "none", name: "not on the list", view: true, part: "todos/lifecycle", p: 0 },
    { id: "pending", name: "pending", mono: true, in: "list" },
    { id: "active", name: "active", mono: true, in: "list" },
    { id: "done", name: "done", mono: true, in: "list" },
  ],
  edges: [
    // Add puts it on the list (pending, or straight to active); Drop takes it off from any state: one line, both ways.
    // ev: specs/tla/TodoLifecycle.tla:Add, specs/tla/TodoLifecycle.tla:Drop
    { from: "none", to: "list", label: `${act("Add", "todo")} · ${act("Drop", "todo")}`, mono: true, both: true, straight: true, part: "todos/add", trip: 1 },
    // ev: specs/tla/TodoLifecycle.tla:Write
    { from: "pending", to: "active", label: act("Write", "todo"), mono: true, both: true, straight: true, part: "todos/write", trip: 2 },
    // ev: specs/tla/TodoLifecycle.tla:Write
    { from: "active", to: "done", label: act("Write", "todo"), mono: true, straight: true, part: "todos/write", trip: 3 },
    // ev: specs/tla/TodoLifecycle.tla:Write (reopens a done one)
    { from: "done", to: "pending", label: act("Write", "todo"), mono: true, loop: true, part: "todos/write", trip: 4 },
  ],
}

// ---- Artifacts ----

const artifacts: Graph = {
  id: "artifacts",
  label:
    "The user talks to an artifact's thread, which writes a version into the artifact; every version is kept, v1, v2, v3, and a file in ~/Artifacts can back them. The artifact's home is a room, whose home is the main chat; a flag climbs that tree, up one room at a time.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "artifacts/max", p: 0 },
    { id: "main", name: "the main chat", part: "log/main", p: 1 },
    { id: "room", name: "a room", part: "artifacts/room", p: 2 },
    { id: "room2", name: "another room", part: "artifacts/room", p: 2 },
    { id: "artifact", name: "an artifact", sees: true, part: "artifacts/artifact", p: 3 },
    { id: "thread", name: "its thread", part: "artifacts/thread", p: 3 },
    { id: "versions", name: "v1 · v2 · v3", mono: true, size: SIZE.small, part: "artifacts/doc", p: 4 },
    { id: "file", name: "~/Artifacts", mono: true, size: SIZE.small, part: "artifacts/files", p: 4 },
  ],
  edges: [
    // ev: the user's log.user messages in artifact threads
    { from: "max", to: "thread", label: "talks", part: "artifacts/max", trip: 1 },
    // ev: artifacts/rooms.ts:version
    { from: "thread", to: "artifact", label: "a version", part: "artifacts/versions", trip: 2 },
    // ev: artifacts/docs.ts:ArtifactIndex
    { from: "artifact", to: "versions", label: "keeps", part: "artifacts/doc", trip: 3 },
    // ev: artifacts/filebacked.ts:writeThrough, artifacts/filebacked.ts:fileInfo
    { from: "versions", to: "file", label: "a file", dotted: true, both: true, part: "artifacts/file-backed", trip: 4 },
    // ev: artifacts/rooms.ts:flagUp
    { from: "artifact", to: "room", label: "flags", part: "artifacts/tell", trip: 5 },
    // ev: artifacts/rooms.ts:roomOf (every room's home climbs to the main chat)
    { from: "room", to: "main", label: "home", part: "artifacts/view", trip: 6 },
    // ev: artifacts/rooms.ts:roomOf
    { from: "room2", to: "main", part: "artifacts/view" },
  ],
}

// ---- Workers ----

const workers: Graph = {
  id: "workers",
  label:
    "A thread sets a job, a line in ~/.log/macros, which runs in a cel, contained by default; the cel commits to its branch job/<id>, which the thread lands on main. Beside it, log follows the cel, writes jobs/<id>.json and sends the thread a job note.",
  // The fewest true lines, none round the outside: down the middle the ask becomes a commit on main; log beside the
  // cel it follows, its record under it.
  // The user isn't here: the job comes from a thread, and its results reach them through that thread. The Workers thread,
  // which only tidies the sheet now that threads set their own jobs, is one tap away (workers/notes), not drawn.
  nodes: [
    { id: "asker", name: "a thread", part: "workers/asker", p: 0 },
    { id: "macros", name: "~/.log/macros", mono: true, size: SIZE.small, part: "workers/macros", p: 2 },
    { id: "cel", name: "a cel", part: "workers/agent", p: 3 },
    { id: "log", name: "log", part: "workers/log", p: 1 },
    { id: "jobs", name: "jobs/<id>.json", mono: true, size: SIZE.small, part: "workers/jobs", p: 3 },
    { id: "branch", name: "job/<id>", mono: true, size: SIZE.small, part: "workers/branch", p: 4 },
    { id: "main", name: "main", mono: true, size: SIZE.small, part: "workers/land", p: 5 },
  ],
  edges: [
    // ev: rexcel:set_formula; log.ts#rexcel (the thread holding the context sets its own job)
    { from: "asker", to: "macros", label: "sets", straight: true, part: "workers/set", trip: 2 },
    // ev: workers/engine.lua:settled
    { from: "macros", to: "cel", label: "runs", straight: true, part: "workers/runs", trip: 3 },
    // ev: workers/events.ts:startEvents
    { from: "log", to: "cel", label: "follows", part: "workers/log", trip: 4 },
    // ev: workers/jobs-store.ts:openStore
    { from: "log", to: "jobs", label: "writes", part: "workers/jobs", trip: 5 },
    // ev: log.ts:deliver (a note goes to the thread that set the job)
    { from: "log", to: "asker", label: "a job note", part: "workers/notes", trip: 5 },
    // ev: rexcel:set_formula (the job works on its branch job/<id>)
    { from: "cel", to: "branch", label: "commits", straight: true, part: "workers/agent", trip: 6 },
    // ev: workers/jobs-worktree.ts:landJob; log.ts#rexcel (the thread that set the job lands it)
    { from: "branch", to: "main", label: "lands", straight: true, part: "workers/land", trip: 7 },
  ],
}

// specs/tla/JobConform.tla: an open record moves between queued, running, waiting and a result; Close closes it;
// Clean or CleanSkipped clean it; Land lands a builder's worktree.
const jobLife: Graph = {
  id: "job-life",
  label:
    "From JobConform.tla. Down the one line: Start takes it from queued to running, RunEnd ends the run in a result (DONE, VERIFIED, FAILED or stopped), Land lands a builder's worktree. To one side: Wait sets a running job waiting, and WaitOver takes it back to queued or to a result; Close closes it from any open state, and Clean or CleanSkipped clean a closed one. It always holds CheckerCleaned and NoZombieContainer.",
  // The main path on one straight line (queued, running, a result, landed); the side paths and the way back on the left.
  elk: { "elk.layered.feedbackEdges": "true" },
  groups: [{ id: "open", name: "open", style: "divider", part: "workers/lifecycle", p: 0 }],
  nodes: [
    { id: "queued", name: "queued", mono: true, in: "open" },
    { id: "running", name: "running", mono: true, in: "open" },
    { id: "result", name: "a result", sub: ["DONE · VERIFIED", "FAILED · stopped"], mono: true, in: "open" },
    { id: "waiting", name: "waiting", mono: true, in: "open" },
    { id: "landed", name: "landed", mono: true, p: 1 },
    { id: "closed", name: "closed", mono: true, p: 1 },
    { id: "cleaned", name: "cleaned", mono: true, p: 2 },
  ],
  edges: [
    // ev: specs/tla/JobConform.tla:Start
    { from: "queued", to: "running", label: act("Start"), mono: true, straight: true, part: "workers/start", trip: 1 },
    // ev: specs/tla/JobConform.tla:RunEnd
    { from: "running", to: "result", label: act("RunEnd"), mono: true, straight: true, part: "workers/run-end", trip: 2 },
    // ev: specs/tla/JobConform.tla:Land
    { from: "result", to: "landed", label: act("Land"), mono: true, straight: true, part: "workers/land", trip: 3 },
    // ev: specs/tla/JobConform.tla:Wait
    { from: "running", to: "waiting", label: act("Wait"), mono: true, aside: true, part: "workers/wait" },
    // ev: specs/tla/JobConform.tla:WaitOver
    { from: "waiting", to: "result", label: act("WaitOver"), mono: true, aside: true, part: "workers/wait-over" },
    // ev: specs/tla/JobConform.tla:WaitOver
    { from: "waiting", to: "queued", label: act("WaitOver"), mono: true, loop: true, part: "workers/wait-over" },
    // ev: specs/tla/JobConform.tla:Close
    { from: "open", to: "closed", label: act("Close"), mono: true, part: "workers/close", trip: 4 },
    // ev: specs/tla/JobConform.tla:Clean, specs/tla/JobConform.tla:CleanSkipped
    { from: "closed", to: "cleaned", label: `${act("Clean")} ·\n${act("CleanSkipped")}`, mono: true, part: "workers/clean", trip: 5 },
  ],
}

// ---- Usage ----

const usage: Graph = {
  id: "usage",
  label:
    "Every thread's call writes an entry and a span in telemetry.sqlite; Claude Code's calls are indexed into cc-call; the user's taps go to use. Usage reads entries, telemetry.sqlite and cc-call, and shows the user.",
  // Four stores in one row: a little less room between names, so the row and its labels fit the frame.
  elk: { "elk.spacing.nodeNode": "18" },
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "usage/max", p: 0 },
    { id: "view", name: "Usage", sees: true, part: "usage/view", p: 1 },
    { id: "use", name: "use", mono: true, size: SIZE.small, part: "usage/use", p: 2 },
    { id: "entries", name: "entries", mono: true, size: SIZE.small, part: "usage/entries", p: 2 },
    { id: "telemetry", name: "telemetry.sqlite", mono: true, size: SIZE.small, part: "usage/telemetry", p: 2 },
    { id: "cc", name: "cc-call", mono: true, size: SIZE.small, part: "usage/cc-call", p: 2 },
    { id: "thread", name: "every thread", part: "usage/calls", p: 3 },
    { id: "claude", name: "Claude Code", part: "usage/claude-code", p: 3 },
  ],
  edges: [
    // ev: usage/costhistory.ts:readAll (each pi.assistant entry carries its call's usage)
    { from: "thread", to: "entries", label: "an entry", part: "usage/each-call", trip: 1 },
    // ev: usage/telemetry.ts:openTelemetry (pi.ai.request spans in telemetry.sqlite)
    { from: "thread", to: "telemetry", label: "a span", part: "usage/each-call", trip: 1 },
    // ev: usage/claudecode.ts:claudeCodeCalls (log_state cc-call)
    { from: "claude", to: "cc", label: "indexed", part: "usage/claude-code", trip: 2 },
    // ev: usage/use-api.ts:handleUse; web/src/lib/use.ts:sendBeacon
    { from: "max", to: "use", label: "taps", part: "usage/use", trip: 3 },
    // ev: usage/costhistory.ts:dailyCost reads entries (usage/costhistory.ts:readAll)
    { from: "entries", to: "view", part: "usage/thread-reads", trip: 4 },
    // ev: usage/costhistory.ts:dailyCost reads telemetry.sqlite (telemetryPath)
    { from: "telemetry", to: "view", part: "usage/thread-reads", trip: 4 },
    // ev: usage/costhistory.ts:dailyCost reads Claude Code's calls (claudeCodeCalls)
    { from: "cc", to: "view", part: "usage/thread-reads", trip: 4 },
    // ev: web/src/components/CostExplorer.tsx:CostModal; use taps: open cost 19
    { from: "view", to: "max", label: "shows", part: "usage/view", trip: 5 },
  ],
}

// ---- UI ----

const ui: Graph = {
  id: "ui",
  label:
    "The user says yes on a gate to the UI thread, which asked. It commits to web/ itself, which builds the one window: a Dialog on the Mac, a Drawer on the phone.",
  // One line down the middle, from the user's yes to their two screens. The user's yes is a tap
  // on the UI thread's gate (it reaches the thread through the Todos thread), never a word to workers or the UI thread.
  groups: [
    { id: "mac", name: "Mac", part: "ui/bar", style: "outline", round: 6, p: 4 },
    { id: "phone", name: "phone", style: "outline", round: 12, p: 4 },
  ],
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "ui/max", p: 0 },
    { id: "thread", name: "UI thread", part: "ui/thread", p: 1 },
    { id: "web", name: "web/", mono: true, size: SIZE.small, part: "ui/web", p: 3 },
    { id: "dialog", name: "Dialog", sees: true, size: SIZE.small, part: "ui/modal", in: "mac" },
    { id: "drawer", name: "Drawer", sees: true, size: SIZE.small, part: "ui/modal", in: "phone" },
  ],
  edges: [
    // ev: log.ts:todoWord (the tap reaches the asking thread through the Todos thread); the user writes to the UI thread directly rarely, if ever
    { from: "max", to: "thread", label: "yes, on a gate", straight: true, part: "todos/gate", trip: 1 },
    // ev: log.ts#rexcel (threads edit, test and commit their own work); the UI thread's own commits
    { from: "thread", to: "web", label: "commits", straight: true, part: "ui/web", trip: 2 },
    // ev: web/src/components/Modal.tsx:Dialog
    { from: "web", to: "mac", part: "ui/web", trip: 4 },
    // ev: web/src/components/Modal.tsx:Drawer; web/src/lib/mobile.ts:useMobile
    { from: "web", to: "phone", label: "builds", tail: true, part: "ui/web", trip: 4 },
  ],
}

// ---- Journeys: how a message, a job and a fact move through Log (the Log tab, under the whole) ----
// Each is one path from top to bottom in the order things happen, the user (or the thread that starts it) on top.

const message: Graph = {
  id: "message",
  label:
    "A message: the user sends it from any view; the server takes it, recall adds the memory nearest to it, and the thread it went to (or a todo's owner) takes a turn: its tools act, it mails other threads, and its answer streams into the view they sent from.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "log/max", p: 0 },
    { id: "send", name: "/api/send", mono: true, part: "log/talks", p: 1 },
    { id: "recall", name: "recall", mono: true, part: "memory/recall", p: 2 },
    { id: "turn", name: "a thread's turn", sub: ["harness/view.ts"], size: SIZE.big, part: "log/durable", p: 3 },
    { id: "tools", name: "tools", mono: true, size: SIZE.small, part: "log/tools", p: 4 },
    { id: "mail", name: "other threads", size: SIZE.small, part: "artifacts/tell", p: 4 },
    { id: "view", name: "his view", sees: true, part: "ui/thread", p: 5 },
    { id: "version", name: "a new version", sub: ["~/Artifacts"], size: SIZE.small, part: "artifacts/versions", p: 5 },
  ],
  edges: [
    // ev: server/inputs.ts:userInput (every view posts the user's words to /api/send; a nonce drops a repeat: log.ts:repeated)
    { from: "max", to: "send", label: "sends", straight: true, part: "log/talks", trip: 1 },
    // ev: log.ts:recalled wraps the message with memory/recall.ts:openRecall's nearest topics and past messages
    { from: "send", to: "recall", label: "adds what was said before", straight: true, part: "memory/recall", trip: 2 },
    // ev: todos/todos.ts:ownerOf ([todo id] goes to the todo's owner thread); log.ts:recalled feeds the turn
    { from: "recall", to: "turn", label: "to its thread or todo owner", straight: true, part: "todos/tap", trip: 3 },
    // ev: log.ts:todoWord marks a [todo id] pending and sends it to the owner (todos/todos.ts:ownerId), the Todos thread only for main's
    // ev: harness/codemode.ts:codemodeNames
    { from: "turn", to: "tools", part: "log/tools", trip: 4 },
    // ev: harness/mail.ts:post (a tell waits in the mailbox until the receiver wakes, or wakes it when marked now)
    { from: "turn", to: "mail", label: "mail", part: "artifacts/tell", trip: 4 },
    // ev: log.ts:onAnswer
    { from: "turn", to: "view", straight: true, part: "ui/thread", trip: 5 },
    // ev: artifacts/tool.ts:artifactTool (update makes a version, written through to its file: artifacts/filebacked.ts:writeThrough)
    { from: "tools", to: "version", part: "artifacts/versions", trip: 5 },
  ],
}

const job: Graph = {
  id: "job",
  label:
    "A job: a thread writes a formula, rexcel set; the engine starts an agent in a cel, contained in a worktree; the job's record keeps its time, cost and result; its report comes back to the thread as a note, and the thread lands it.",
  nodes: [
    { id: "thread", name: "a thread", size: SIZE.big, part: "workers/thread", p: 0 },
    { id: "set", name: "rexcel set", mono: true, part: "workers/set", p: 1 },
    { id: "engine", name: "engine.lua", mono: true, part: "workers/start", p: 2 },
    { id: "cel", name: "a cel", sub: ["container · worktree"], part: "workers/agent", p: 3 },
    { id: "record", name: "runs", sub: ["its record, kept"], mono: true, size: SIZE.small, part: "workers/jobs", p: 4 },
    { id: "note", name: "DONE: note", mono: true, size: SIZE.small, part: "workers/notes", p: 4 },
    { id: "land", name: "rexcel land", mono: true, part: "workers/land", p: 5 },
  ],
  edges: [
    // ev: rexcel:set_
    { from: "thread", to: "set", label: "writes a formula", straight: true, part: "workers/set", trip: 1 },
    // ev: workers/engine.lua:run
    { from: "set", to: "engine", label: "starts", straight: true, part: "workers/start", trip: 2 },
    // ev: workers/engine.lua:mac_agent
    { from: "engine", to: "cel", label: "an agent", straight: true, part: "workers/agent", trip: 3 },
    // ev: workers/events.ts:startEvents keeps one record per job
    { from: "cel", to: "record", label: "records", dotted: true, part: "workers/jobs", trip: 4 },
    // ev: workers/events.ts:flush sends the report to the thread that set the job
    { from: "cel", to: "note", label: "reports", part: "workers/notes", trip: 4 },
    // ev: workers/jobs.ts:land
    { from: "note", to: "land", label: "the thread lands it", part: "workers/land", trip: 5 },
  ],
}

const fact: Graph = {
  id: "fact",
  label:
    "A fact: the user says something that lasts; the thread records their exact words as a standing ask, or writes a memory topic citing the entries it rests on; pins and standing asks go into every turn's prompt, recall brings the rest back when a message touches it, and compaction never drops them.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "memory/max", p: 0 },
    { id: "thread", name: "a thread", size: SIZE.big, part: "memory/thread", p: 1 },
    { id: "standing", name: "standing", mono: true, part: "memory/standing", p: 2 },
    { id: "memory", name: "memory", mono: true, part: "memory/table", p: 2 },
    { id: "prompt", name: "every turn", view: true, part: "memory/prompt", p: 3 },
    { id: "recall", name: "his next message", view: true, part: "memory/recall", p: 3 },
  ],
  edges: [
    // ev: memory/standing.ts:verbatim (a standing ask must quote the user's message word for word)
    { from: "max", to: "thread", label: "says", straight: true, part: "memory/max", trip: 1 },
    // ev: memory/standing.ts:standingTool
    { from: "thread", to: "standing", label: "his words", part: "memory/standing", trip: 2 },
    // ev: memory/memtable.ts:openMemory (every version kept, each citing its entries)
    { from: "thread", to: "memory", label: "writes, citing him", part: "memory/table", trip: 2 },
    // ev: memory/standing.ts:standingSection
    { from: "standing", to: "prompt", part: "memory/standing", trip: 3 },
    // ev: memory/memory.ts:pinnedSection
    { from: "memory", to: "prompt", label: "core, pinned", part: "memory/pinned", trip: 3 },
    // ev: memory/recall.ts:openRecall
    { from: "memory", to: "recall", label: "rides along", part: "memory/recall", trip: 3 },
    // ev: memory/memtable.ts:writeTopic (his save in the Memory window is a by: max version)
    { from: "max", to: "memory", label: "edits", dotted: true, part: "memory/max", trip: 4 },
  ],
}

const change: Graph = {
  id: "change",
  label:
    "A change to Log: the thread that made it commits it, the hook refuses what breaks the rules, deploy.ts puts the commit live or rolls back, and a watchdog keeps it up.",
  nodes: [
    { id: "thread", name: "a thread", size: SIZE.big, part: "log/durable", p: 0 },
    { id: "commit", name: "git commit", sub: ["precommit.ts"], mono: true, part: "log/commit", p: 1 },
    { id: "deploy", name: "deploy.ts", mono: true, part: "log/deploy", p: 2 },
    { id: "live", name: "~/.log/live", mono: true, part: "log/process", p: 3 },
    { id: "watch", name: "watchdog", sub: ["2 misses: push"], mono: true, size: SIZE.small, part: "log/watchdog", p: 4 },
    { id: "deadman", name: "dead-man", sub: ["Cloudflare"], size: SIZE.small, part: "log/watchdog", p: 5 },
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "log/max", p: 6 },
  ],
  edges: [
    // ev: scripts/precommit.ts:BACKSTORY (the hook checks at the commit: types, size, loose files, backstory)
    { from: "thread", to: "commit", label: "edits", straight: true, part: "log/commit", trip: 1 },
    // ev: scripts/deploy.ts:check
    { from: "commit", to: "deploy", straight: true, part: "log/deploy", trip: 2 },
    // ev: scripts/deploy.ts:finish (health within 45 s, or back to live-good)
    { from: "deploy", to: "live", label: "healthy in 45 s, else rolls back", straight: true, part: "log/deploy", trip: 3 },
    // ev: server/watchdog.ts:push
    { from: "live", to: "watch", label: "every minute", straight: true, part: "log/watchdog", trip: 4 },
    // ev: server/watchdog.ts:push (after two misses)
    // ev: server/watchdog.ts:push (the beat to deadman/, each minute)
    { from: "watch", to: "deadman", label: "beats", straight: true, part: "log/watchdog", trip: 5 },
    // ev: deadman/worker.ts:LATE
    { from: "deadman", to: "max", label: "15 min silent", dotted: true, part: "log/watchdog", trip: 6 },
  ],
}

const note: Graph = {
  id: "note",
  label:
    "A reader's note: the user shares an artifact, Sync publishes the version they pick, a reader notes a block; the note is kept on Cloudflare, a copy is mailed to the artifact's thread, and Log's view shows it under its block, to resolve.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "artifacts/max", p: 0 },
    { id: "share", name: "a share", part: "artifacts/share", p: 1 },
    { id: "reader", name: "a reader", sees: true, part: "artifacts/reader-note", p: 2 },
    { id: "kv", name: "kept on Cloudflare", part: "artifacts/reader-note", p: 3 },
    { id: "thread", name: "its thread", size: SIZE.big, part: "artifacts/thread", p: 4 },
    { id: "block", name: "under its block", view: true, part: "artifacts/resolve", p: 4 },
  ],
  edges: [
    // ev: server/sharing.ts:sharing
    { from: "max", to: "share", label: "shares, syncs", straight: true, part: "artifacts/share", trip: 1 },
    // ev: server/sharing.ts:newKey (a key link for each reader)
    { from: "share", to: "reader", label: "reads", straight: true, part: "artifacts/share", trip: 2 },
    // ev: share/functions/api/feedback.ts:onRequestPost (KV note: queue + shown: copy)
    { from: "reader", to: "kv", label: "a note", straight: true, part: "artifacts/reader-note", trip: 3 },
    // ev: usage/feedback.ts:startFeedback (polls the queue, mails a copy)
    { from: "kv", to: "thread", label: "a copy", part: "artifacts/reader-note", trip: 4 },
    // ev: web/src/components/DocNotes.tsx:DocNotes (GET /api/share/<id>/notes)
    { from: "kv", to: "block", label: "to resolve", part: "artifacts/resolve", trip: 4 },
  ],
}


// The background services, in two pictures (one would be too wide for a phone): how the user reaches them over the tailnet
// and who passes their reads on, then what keeps them up and copies them off the mini. Each is a launchd agent
// (KeepAlive; the watchdog every 60 s); live state is in services.tsx, from /api/services.
const servicesIn: Graph = {
  id: "services-in",
  elk: { "elk.layered.crossingMinimization.forceNodeModelOrder": "true", "elk.spacing.nodeNode": "18", "elk.layered.spacing.edgeEdgeBetweenLayers": "4" },
  label: "Reaching the services: the user opens the mini over tailscale serve, which passes / to log.server, :8445 to rune-www and :8444 to comma-marimo; rune-www passes the Rune panels' reads to log.server and the λ desk, and serves the events rune-motion-export writes.",
  nodes: [
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "log/max", p: 0 },
    { id: "rune-motion-export", name: "rune-motion-export", mono: true, size: SIZE.small, part: "services/rune-motion-export", p: 1 },
    { id: "tailnet", name: "tailscale serve", mono: true, part: "services/tailnet", p: 1 },
    { id: "rune-www", name: "rune-www", sub: [":2720"], mono: true, part: "services/rune-www", p: 2 },
    { id: "comma-marimo", name: "comma-marimo", sub: [":2718"], mono: true, part: "services/comma-marimo", p: 2 },
    { id: "lambda-desk-api", name: "lambda-desk-api", sub: [":2721"], mono: true, part: "services/lambda-desk-api", p: 3 },
    { id: "log.server", name: "log.server", sub: [":4747"], mono: true, part: "log/process", p: 3 },
  ],
  edges: [
    // ev: tailscale serve status (the user's phone and Macs reach the mini only over the tailnet)
    { from: "max", to: "tailnet", label: "opens", straight: true, part: "services/tailnet", trip: 1 },
    // ev: tailscale serve status: :8445 → 127.0.0.1:2720
    { from: "tailnet", to: "rune-www", label: ":8445", mono: true, part: "services/tailnet", trip: 2 },
    // ev: tailscale serve status: :8444 → 127.0.0.1:2718
    { from: "tailnet", to: "comma-marimo", part: "services/tailnet", trip: 2 },
    // ev: tailscale serve status: / → 127.0.0.1:4747, :8443 → :4748
    { from: "tailnet", to: "log.server", label: "/", mono: true, straight: true, part: "services/tailnet", trip: 2 },
    // ev: ~/Workers/rune/serve.ts#fetch (/context/api → :4747, GET only)
    { from: "rune-www", to: "log.server", label: "/context/api", mono: true, part: "services/rune-www", trip: 3 },
    // ev: ~/Workers/rune/serve.ts#fetch (/lambda/api → :2721)
    { from: "rune-www", to: "lambda-desk-api", label: "/lambda/api", mono: true, part: "services/rune-www", trip: 3 },
    // ev: ~/Workers/rune/motion/export.ts (writes www/motion's events file, which serve.ts serves)
    { from: "rune-motion-export", to: "rune-www", label: "events", part: "services/rune-motion-export", trip: 1 },
  ],
}

const servicesUp: Graph = {
  id: "services-up",
  elk: { "elk.layered.crossingMinimization.forceNodeModelOrder": "true", "elk.layered.spacing.edgeEdgeBetweenLayers": "4" },
  label: "Keeping the services up: launchd restarts each one when it exits; the watchdog asks log.server's health each minute and beats to a dead-man on Cloudflare, which tells the user after 15 silent minutes; the engine writes the job records log.server hears; log.server copies its state to R2 daily.",
  nodes: [
    { id: "log.engine", name: "log.engine", mono: true, size: SIZE.small, part: "services/engine", p: 0 },
    { id: "log.watchdog", name: "log.watchdog", mono: true, size: SIZE.small, part: "log/watchdog", p: 0 },
    { id: "log.server", name: "log.server", mono: true, size: SIZE.big, part: "log/process", p: 1 },
    { id: "deadman", name: "dead-man", sub: ["Cloudflare"], size: SIZE.small, part: "log/watchdog", p: 1 },
    { id: "r2", name: "R2", sub: ["Cloudflare"], size: SIZE.small, part: "services/r2", p: 2 },
    { id: "max", name: "User", sees: true, size: SIZE.max, part: "log/max", p: 2 },
  ],
  edges: [
    // ev: workers/engine.lua writes the job records the rexcel daemon hears
    { from: "log.engine", to: "log.server", part: "services/engine", trip: 1 },
    // ev: server/watchdog.ts (GET /api/health each minute)
    { from: "log.watchdog", to: "log.server", label: "health", part: "log/watchdog", trip: 1 },
    // ev: server/watchdog.ts (POST beat to deadman/ each minute)
    { from: "log.watchdog", to: "deadman", label: "beats", part: "log/watchdog", trip: 1 },
    // ev: server/backup.ts#resticDaily (log.ts runBackup)
    { from: "log.server", to: "r2", label: "daily", part: "services/r2", trip: 2 },
    // ev: deadman/worker.ts:LATE
    { from: "deadman", to: "max", label: "15 min silent", dotted: true, part: "log/watchdog", trip: 2 },
  ],
}

export const GRAPHS: Graph[] = [log, message, job, fact, change, note, ref, memory, todos, todoLife, artifacts, workers, jobLife, usage, ui, servicesIn, servicesUp]
export const GRAPH = new Map(GRAPHS.map((g) => [g.id, g]))