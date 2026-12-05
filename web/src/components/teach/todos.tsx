// The Todos tab: the user's one list, and a todo's life from its TLA+ spec. From the code at HEAD:
// - The list is one log.todos document in log.sqlite (todos.mjs Todos); the main chat and the Todos thread write it
//   with the todo tool (todos.mjs todoTool, sharedList).
// - A gate reaches the user through the Todos window (components/TodoModal.tsx), pushed to their phone once (push.mjs
//   gatePushes); their tap goes to the Todos thread as [todo <id>] (log.mjs todoWord, todos.mjs withPending).
// - A task's work is a worker job whose brief and commits carry Todo: <id>; the todo lists them (todos.mjs todoView).
// - log by rule parks old gates, opens the cost gate and marks #ERR (sweepGates, withError; costGates in cost-items.mjs).
// The life is drawn from specs/tla/TodoLifecycle.tla: each action only through act(…, "todo"), each invariant through
// inv(…, "todo"); check.mjs fails on a name the spec doesn't define or an action of Next left out.
//
// Drawn by ELK from ./graphs.ts (the "todos" and "todo-life" graphs); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function TodosPicture() {
  return <Diagram id="todos" />
}

function TodoLifecyclePicture() {
  return <Diagram id="todo-life" />
}

export default function TodosLesson() {
  return (
    <Surface tab="todos">
      <TodosPicture />
      <TodoLifecyclePicture />
    </Surface>
  )
}
