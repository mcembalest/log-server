// The Workers tab: formulas in, job records out, and a job record's life from its TLA+ spec. From the code at HEAD:
// - The Workers thread sets a job with rexcel set, a formula line in ~/.log/macros, and lands it with rexcel land
//   (log.mjs WORKERS_ROLE; rexcel).
// - engine.lua runs the line in a cel; the job's agent works the brief contained by default, in its own worktree,
//   committing on its branch job/<id> (rexcel: "runs contained by default").
// - log watches the cels by Rex events, writes the job record ~/.log/jobs/<id>.json (a file, workers/jobs-store.mjs
//   openStore), and sends the Workers thread a job note for a report or a decision only (workers/events.mjs startEvents).
// The life is drawn from specs/tla/JobConform.tla: each action only through act(), each invariant through inv();
// check.mjs fails on a name the spec doesn't define or an action of Next left out.
//
// Drawn by ELK from ./graphs.ts (the "workers" and "job-life" graphs); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function WorkersPicture() {
  return <Diagram id="workers" />
}

function JobLifecyclePicture() {
  return <Diagram id="job-life" />
}

export default function WorkersLesson() {
  return (
    <Surface tab="workers">
      <WorkersPicture />
      <JobLifecyclePicture />
    </Surface>
  )
}
