# Log

Log is a personal agent system for one person, the user. The user talks to one agent, the main chat. Behind it, long-lived threads each own one part of the work, talk to each other over a message bus, and hand long or parallel work to workers running in terminals. Everything that happens is kept as durable history in one SQLite file, and every view is drawn from that history.

This document is the design: the parts, how they talk, and the principles they answer to. It describes no particular instance. Which thread plays which part, where the files live and what the user is working on belong to each instance, in its own config and data.

## Principles

Every part justifies itself against five principles.

- **Orient.** Work is steered back to what the user wants, early and often, against the pull of busywork and clutter.
- **Select.** Each part keeps what serves that and lets the rest go: what to hold, what to show, what to drop.
- **Coordinate.** Parts that act at the same time do so by explicit protocols, small enough to model and check (TLA+ specs in `specs/tla/`).
- **Adapt.** Each part changes with use: the interface and the routines follow what the user actually does.
- **Record.** Nothing is lost. History is append-only, every version is kept, and every number can be traced to the records behind it.

## The whole

```
                 the user
                    │
               main chat (log)
                    │
     ┌──────────┬───┴──────┬───────────┐
    Ref      Memory      Todos     Artifacts      Usage and UI
     └──────────┴───┬──────┴───────────┘          cut across all
               message bus
                    │
                 Workers
```

The user is at the top, and the main chat is the outermost room. Four organs sit beneath it: **Ref** (what the work reads), **Memory** (durable facts that steer every thread), **Todos** (one list of what is being done and what waits on the user) and **Artifacts** (documents, each with its own thread). Each organ has a window in the view and an owner thread. **Usage** (cost and how the system is used) and **UI** (the view itself) cut across all of them. **Workers** sit below the bus and run jobs. A **Log** thread owns this design, and a **room** thread owns organization.

The roles are fixed by the design; the threads that play them are instance data. `organs.mjs` reads `<log home>/organs.json`, a map from role (`log`, `workers`, `todos`, `artifacts`, `ref`, `usage`, `ui`, `memory`, `room`) to thread id. A role with no thread falls back to the main chat, so a fresh install runs with the main chat alone and grows organs as threads are made.

## Rooms and threads

A thread is a durable conversation with an agent. A room is a thread that holds artifacts and other rooms. Every thing has one home room, and the main chat is the outermost. An artifact (a page, document, diagram or file) has its own thread for iterating on it, and a file-backed artifact takes edits made outside as new versions.

A thread does its own work. The thread that holds the context edits, tests and commits its change as a small revertible commit, then restarts what the change needs. There are no written briefs, separate checkers or relay chains between threads. A worker is started only for long or parallel work, given the asking thread's own context.

## How the parts talk

- **Tell.** `artifact tell` drops a message into another thread, marked as third person so the receiver knows it is not the user speaking.
- **Flag.** Something that needs the user's decision climbs the room tree: each room settles it or passes it up, and the main chat makes it a gated todo. A flag that is plainly the user's call by kind (a package, spending, a deletion, anything public) goes straight to the main chat. Design and UX changes are not flagged: they ship revertible. A flag about a todo goes to that todo's owner.
- **Job notes.** Workers report as `[job · …]` notes, heard only for a report (done, failed, verified) or a decision (blocked, stopped, exited, lease expired). They go to the Workers thread and to the thread that set the job.
- **Event notes.** Listeners (`listeners.mjs`) watch outside sources, such as the software the user follows, and post `[event · …]` notes to an owner thread. A daily round wakes every thread that has standing asks or owned todos, so each checks its work against them even when nothing has arrived.
- **The latent channel.** Job notes, event notes and third-person messages reach the model unchanged but fold out of the user's view. A turn that answers only latent messages and has nothing for the user ends with `·`, and the view folds it away.

## Who decides

The agents settle routine technical work, tool choices, read-only work and reversible cleanup on their own. The user decides design and interface changes, data deletions, packages, spending, anything public and anything that contradicts an earlier decision. Those reach the user as gates: a todo with a question, one button per choice, and a folded explanation of each option.

## The organs

**Ref.** Readings live as files under the Ref folder, and a catalog of them is a store in `log_state`. Software docs are refreshed by each folder's own `update.sh`, run by a listener. Reading positions are shared between devices (`reading.mjs`).

**Memory.** Durable facts are rows in the `memory` table (`memtable.mjs`), one row per version of a topic, each citing the history entries it rests on. Pinned topics enter every prompt. Each thread has a ledger of **standing asks**, holding only the user's exact words (`standing.mjs`), and **keys**, the rules, paths and promises a thread records for itself (`keys.mjs`). Pins, standing asks and keys reach every request and survive compaction.

**Todos.** One shared list (`todos.mjs`). Each todo has one owner thread, and only the owner gates it or sets its jobs. A user's tap stays pending until the owner handles it. A todo whose cost first reaches a threshold gets one "Still worth it?" gate (`cost-items.mjs`). A weekly review asks keep, someday or drop. `specs/tla/TodoLifecycle.tla` models the lifecycle.

**Artifacts.** Each artifact is a durable document whose every version stays readable (`artifacts.mjs`). In a markdown artifact, the user's own notes sit above `## Agent notes` and are guarded: a version that drops them is flagged. Changes are full rewrites, since history keeps every version. A stale update to a file-backed artifact is refused.

**Workers.** Work runs in a grid of terminals called cels (`workers/engine.lua`, on Rex). The seam is formulas in, job records out: `rexcel set ADDR '> what to do' --cwd DIR` gives a cel a job, and one watcher (`workers/events.mjs`) opens and closes a record per job, with timing, outcome, tokens and cost. Jobs run contained, in a container on their own git worktree, and are landed by whoever set them. The specs `JobResidue`, `LandLock` and `RecordRace` cover the concurrent parts. The seam is meant to be swappable: any engine that takes a formula and returns a job record will do.

**Usage.** Cost and use are views over `log.sqlite`, never separate tallies. Every number names a query (`usage/views.sql`, `GET /api/q/<name>`) whose rows are one tap away. Each model call's tokens and cost are on its history entry. `usage/flow.mjs` draws the daily flow of messages between organs and trips notes only when something is off. `use.mjs` counts what the user opens and taps, which backs proposals to change the view.

**UI.** One Vite + React app (`web/src`) reads each organ's API. Every open view reloads after a rebuild. Decisions show as one-tap cards and depth lives in modals. Each thread can dress its own view with panels of artifacts, cels or live views.

## History and context

All history is in one SQLite file, written through pi-durable: every message, tool call and event is an entry, and nothing is rewritten. One process writes it at a time (`heal.mjs`).

Compaction is lossless by design: no model-written summary. When a conversation is compacted, it keeps the pinned topics, the standing ledger, live keys, open todos, the user's own messages verbatim and a recent raw tail, plus a pointer to search the rest of the history (`compaction.mjs`, `history.mjs`). It is judged by real incidents (a question asked again, work redone, a standing ask broken), each recorded as an entry (`incident.mjs`), not by a score.

## Seams

- **Harness.** Log is not wired to one agent harness (`harness.mjs`). Durable history is separate from the agent loop, and each harness declares its capabilities, so core code has no provider checks. One ACP adapter (`acp.mjs`) serves any ACP command-line agent, `pi-ai` serves direct APIs, and Log's tools reach every harness through one MCP bridge (`mcp-shim.mjs`).
- **Workers.** Formulas in, job records out (above).
- **Plugins.** Integrations specific to a user (mail, scanning, publishing, backups, voice) sit behind `plugins.mjs` and are not part of the core.
- **Places.** Where things live on disk is one list (`places.mjs`): the state folder, Ref, Artifacts, Code and the workers' scratch folder, each relative to the home folder.

## Safety

Secrets live in the system keychain by name and are used only inline, never printed. Workers run contained by default. Every change an agent commits is small and revertible. A failed session exits so the service manager restarts it fresh, and a document that fails to load is set aside rather than taking the server down.

## Running your own

- **Instance config.** `LOG_HOME` (the state folder, holding `log.sqlite`), `organs.json` in it, and `LOG_TZ` for day boundaries (default: the machine's zone).
- **Server.** `node log.mjs` serves the API and the built view on port 4747. Build the view with `bun run build` in `web/`.
- **Workers.** Workers need Rex and the `rexcel` engine. Without them, threads still run and do their own work.

## Open questions

- **Orient has no measure.** Threads check their work against the user's goals and standing asks by judgement, but nothing measures whether a todo, artifact or job serves a goal, and none of them names one.
- **Specs cover the concurrent core only.** Todos and Workers have TLA+ specs; Memory, Artifacts and the message bus have none.
