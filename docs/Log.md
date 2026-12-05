## Agent notes

**Principles**:
- **Orient** (mereotopology)
- **Select**
- **Coordinate** (TLA+)
- **Adapt** (liquid UI)
- **Record** (durability)

The sections below start that design. Each one describes an organ through the five principles, as the code stands at `20514bc` (the newest commit of 29 Nov; sections not touched that day were last checked at `7626d6f`), so that a coding agent could rebuild it. Where an answer is thin or missing, it says so; nothing here is a design the user hasn't stated.

[The Log explorer](/#teach/explorer) shows the whole system live: who reaches whom, replayed from `log.sqlite` with a time scrubber (`GET /api/explorer`, `explorer/api.mjs`; the view is `web/src/components/explorer/Explorer.tsx`). It replaced the static generator `explorer/gen.mjs` on 1 Dec.

## The whole
The user is at the top, and the main chat (log, the agent) is the outermost room. Four organs sit beneath it: Ref, Memory, Todos and Artifacts. Each has a window and an owner thread. A message bus joins them: `artifact tell`, flags that climb the room tree, go straight to the main chat when plainly the user's call, or go to a todo's owner, `[job · …]` notes from `workers/events.mjs`, and `[event · …]` notes from listeners. Workers sit below the bus. Usage and UI cut across everything. Log (17437) owns this design, and the Log room (16670) owns organization.

**Orient is the open question for every organ.** Its purpose is the reason the user gives above: steering every thread back to his goals, early and often, against the pull of engagement and clutter. Since 2 Dec (`d4e7717`), a daily round wakes every thread that has standing asks or owned todos, even on days when nothing has arrived. The round asks the thread to check where it stands against those asks, its todos and its memo, then act on the biggest gap (`listeners.mjs`, source `daily`; threads can add their own wakes). The round on 4 Dec left 13 of 31 threads doing nothing. Since then the round quotes that goal, lists each thread's three stalest open todos, and accepts `·` only after a real look (`947be8e`). That check is the thread's own judgement and isn't a measurement: still no code measures whether anything serves the user's goals. The goals are a Memory topic (`goals/index`), and no todo, artifact or job links to one (there is no goal field in `todos.mjs` or `artifacts.mjs`). Lando (2018, `~/Ref/reading/lando-2018-topology-and-measure-region-based-space`, §5.2) bears on this but doesn't settle it. In the Lebesgue measure contact algebra, two regions are in contact when both have positive measure in every neighbourhood of some point, so the choice of measure defines what touches. What Log's "measure" of a goal would be is undecided.

## Ref (16712)
**Orient.** Ref is what the work reads: papers, books and software docs. Nothing measures which readings serve which goals.

**Select.** Readings are files under `~/Ref`, chosen by the user or filed at his ask. The catalog is 172 records (`log_state` store `ref-catalog`, `scripts/ref-catalog.mjs`), and `~/Ref/README.md` is a view rendered from them. Software docs under `~/Ref/software/<tool>/` are refreshed by each folder's own `update.sh`. No rule drops a reading; the 29 Nov cuts (`research/` folders not scoped to a room) were made by hand.

**Coordinate.** Listeners (`listeners.mjs` `updateSoftware`) poll followed tools daily and post `[event · …]` notes to owner threads. Positions in the reader are shared between phone and Mac (`reading.mjs` `handleReading`). Ref has no TLA spec, and the parts that do act concurrently are small.

**Adapt.** Thin. Reading positions record where the user is, but nothing reorders or proposes from them.

**Record.** The `ref-catalog` and `reading` stores (newest 500) in `log_state`, plus `listeners` and `listener_runs`. The readings themselves are the user's files.

## Memory (29753)
**Orient.** Memory holds the durable facts that steer every thread: preferences, decisions, goals, people and projects. Nothing measures whether a fact steered a reply.

**Select.** Topics are rows in the `memory` table (`memtable.mjs` `writeTopic`), and each version cites the entries it rests on. A new version supersedes the old one, and every version stays. Pinned topics (the `pins` table, `pins.mjs`) enter every prompt in order until the pin budget (`memory.mjs` `PIN_CAP`). Standing asks keep only the user's exact words (`standing.mjs` `verbatim`). Keys are written as things happen and retired when done (`keys.mjs`).

**Coordinate.** Any thread writes Memory through `tools.memory` with cites, and the Memory thread owns the shape. Pins, the standing ledger and keys reach every request (`memory.mjs` `pinnedSection`, `standingSection`, `keysSection`) and survive compaction. There is no spec, and concurrent writes to the same topic aren't checked.

**Adapt.** Facts change when the user states or corrects one: a `[memory] correct the context:` message rewrites a topic and may pin it. Nothing retires a fact for disuse.

**Record.** The `memory`, `pins`, `standing` and `keys` tables, all append-only.

## Todos (16694)
**Orient.** One list of what's being done and what waits on the user. Todos don't name the goal they serve.

**Select.** The weekly review gate asks keep, someday or drop for each item (`todos.mjs`, the `review` field). Someday items fold under Quiet. A gate unanswered for 7 days is parked silently (`sweepGates`). Stale items are found by `staleIds`.

**Coordinate.** Each todo has one owner thread (`ownerOf`), and only that owner gates it or sets its jobs. `rexcel set --todo` refuses a second job within 10 minutes (`jobs-store.mjs` `todoGuard`). The user's tap is pending until the owner handles it (`withPending`, `expirePending`). A todo whose cost first reaches $100 or its cap gets one "Still worth it?" gate (`cost-items.mjs` `costGates`). `specs/tla/TodoLifecycle.tla` models add, write, drop, tap, expire, park, fail and recover, and it checks DoneIsQuiet, ParkedIsGate and CostGateOnce.

**Adapt.** A worker that fails 3 times in 24 hours marks the todo `#ERR` (`withError`). `closedPerDay` counts throughput. The weekly review is the only routine that reshapes the list.

**Record.** The Todos durable doc in `log.sqlite`. The server keeps each item's `created`, `done` and active `spans` itself, carried over by id.

## Artifacts (16703)
**Orient.** the user's documents, each with its own thread. Log.md is the top one. Nothing links an artifact to a goal.

**Select.** Every artifact has one home room (`artifacts.mjs` `Room`). The user's own notes stay on top, and agent writing goes under Agent notes. Shared material goes into the existing memo it bears on rather than a new note. Changes are full rewrites, because every version is kept.

**Coordinate.** Threads reach each other with `artifact tell` and climb with flags (`flagUp`, `guardFlag`). A flag that is plainly the user's call by kind (a package, spending, a deletion, anything public, a design change) skips the rooms with `main: true` (`1c97775`). From 29 Nov to 3 Dec, the Log room settled 3 of about 15 such flags and passed the other 12 up unchanged. Notes left on a shared page arrive as one third-person message (`feedback.mjs`) and show under their blocks in the artifact view, where the owner resolves or removes them (`b36095a`, `ced4b24`, `5f178db`) [unsure: whether the message to the thread still exists]. A file-backed artifact takes edits from outside as new versions (`outsideWriter`) and refuses a stale update (`base`). There is no spec.

**Adapt.** Each memo changes by version as the user reacts, and shared-page feedback reaches its thread. Nothing tracks which artifacts he opens or returns to; Usage's `use` events could.

**Record.** Each artifact is a durable document (`rexcel.artifact`) whose versions all stay readable, and its thread's entries are in `log.sqlite`. Files in `~/Artifacts` are written from those versions.

## Workers (16685)
So the thread that holds the context edits, tests, makes a revertible commit and restarts what the change needs. A worker is started for long or parallel work only, with that thread's own context rather than a written summary. Usage's baseline before the change (23–30 Nov, 202 brief-based changes): a change took a median of 5 minutes and cost $2.16 on average. Changes with a checker took a median of 21 minutes and cost $5.30, while those without one took 2 minutes and cost $0.74. Relay talk between threads added about $1.30 per change. Usage will compare against thread commits around 7 Dec. Workers is rewiring the system prompt and permissions to match; the paragraphs below describe the code as it stood before that rewiring.

**Orient.** A job's goal is the todo it names, and nothing measures it directly.

**Select.** Until the rewiring lands, a brief in `~/Workers/briefs/` says what to build and how to test it. Tests run inside the job and aren't committed. Finished worktrees, containers and residue are cleaned up (`jobs-lifecycle.mjs` `cleanupJob`, `tidyWorktrees`, `tidyContainers`).

**Coordinate.** The engine (`workers/engine.lua`) runs formulas in Rex cels. `workers/events.mjs` is the one watcher: it opens and closes job records and tells log only reports and decisions. Jobs hold a 10-minute lease on their todo, run contained in an Apple container on their own worktree, and are landed by whoever set them, with a revert on the morning list. Five specs cover this (one of them assumes checkers, which are now gone): `BuilderCheckerLease`, `EngineMacrosRename`, `JobResidue`, `LandLock` and `RecordRace`. `JobConform` checks recorded job histories against the intended lifecycle. Their bugs are fixed (`7bf2596..de0094e`).

**Adapt.** A failing todo goes `#ERR`. Usage's flow baseline puts 20% of jobs failed or stopped. Nothing feeds failures back into how the work is set.

**Record.** The gap: job records are JSON files in `~/.rexcel/jobs/` (1,048), not rows in `log.sqlite` [unsure: the count is from before 29 Nov, and Workers.md names `~/.log/jobs/` for the same records; `0b4a88c` and `a6808dc` moved other side files into `log_state`, so check this one]. Job notes are `log.event` entries, and Claude Code session usage is in the `cc-call` and `cc-file` stores.

## Usage (16103), across every organ
**Orient.** What Log costs and how it's used.

**Select.** The $100 per-todo cost gate (above), cost acks and alerts, and the daily flow reading (`usage/flow.mjs`, 06:00; the old usage-daily snapshot was cut in `dddabf6`). Usage keeps findings, not narratives (the user cut Usage.md's narratives, 29 Nov).

**Coordinate.** Read-only over every thread's entries (`costhistory.mjs`). Anthropic quota windows come from response headers (`quota.mjs` `unifiedWindows`, `/api/usage/quota`). Usage tells an owner when a cost bears on its work. There is no spec.

**Adapt.** This is Usage's main job.
- **View use:** `usage/use.mjs` counts what the user opened and tapped, which backs proposals like dropping a control he never taps.
- **Flow baseline:** 30% of spend goes to turns the user never sees, and 20% of jobs fail or stop.
- **Model costs (14–28 Nov):** Opus 5.5 cost $0.197 a turn, while Gemini 4 Neon on the paid key cost $0.388, with 3–4× the output and half the speed. AI Pro is a weekly cap that ran out in about 2 days.
- **Compaction:** priced Opus compactions cost about $18 a day before the lossless switch.

**Record.** Every number on Usage is a named view over `log.sqlite` with its rows one tap away (`usage/views.sql`, `GET /api/q/<name>`; `9487c43`, `b36a3a9`). Every `pi.assistant` entry carries its call's tokens and cost. `log_state` holds the `usage`, `quota`, `moments` and `use` stores (11,749 view events). The gap: spans live in a separate `telemetry.sqlite`.

## UI (25243), across every organ
**Orient.** the user's attention is what UI spends. His standing design rules (hidden by default, one-tap decision cards, Tufte diagrams laid out by software) are in Memory (`me/preferences`). Nothing measures attention.

**Select.** Latent notes fold out of view, and a quiet turn ends with `·`. Gates show as cards, and depth lives in modals.

**Coordinate.** One Vite + React app (`web/src`) reads each organ's API (`/api/todos`, `/api/gates`, `/api/trace`, `/api/usage/quota`). Every open view reloads after a rebuild, and the phone reaches it over the tailnet. There is no spec.

**Adapt.** View events (`web/src/lib/use.ts` → `use.mjs`) feed Usage's proposals. Design changes are gated with before-and-after pictures.

**Record.** View events only, in the `log_state` store `use`. The UI keeps no other state.

## Shared machinery
**Harness seam** (`harness.mjs`, `0923ef02`). Log is never wired to one harness. Durable history (pi-durable) is separate from the agent loop. Each harness declares its capabilities (`loop`, `ownsSession`, `caching`, `measuresModelCalls`, `nativeTools`, `billing`, `describe`), so core code has no provider checks. One ACP adapter (`acp.mjs`) serves `agy`, Claude Code or any ACP CLI, and `pi-ai` serves direct API. Log's tools reach every harness through one MCP bridge (`mcp-shim.mjs`).

**Two kinds of driver.** Today the choice is made in three separate places:
- A thread's model is a per-thread toggle between "Opus or Neon" (`log.mjs`, about line 199). It picks `pi-ai` or `agy`.
- Neon's plan (pro or key) and effort are the `neon` record that `agy.mjs` reads.
- A worker is Claude Code at the engine's default model, or at `rexcel set --model`, in the `models` record (`workers/engine.lua`).

No one place picks the model, harness and plan for both kinds, and nothing picks them by cost or fit. UI is redesigning the control (todo `model-plan-select`). Usage measured spend for each combination over 23–30 Nov:
- **Threads:** Opus with `pi` on the Claude plan cost $525 at list price, and Neon with `agy` on AI Pro cost about $0 (quota).
- **Workers:** all on Claude Code under the same Claude plan. Opus cost $383, Sonnet $80 and Haiku $0.60. Per successful builder job, Opus cost $3.84 (88% succeeded) and Sonnet $0.50 (77%). The comparison isn't matched, because Opus gets the harder briefs.

Threads and workers share one Claude quota. Its 7-day window is full until 5 Dec, and overage is on, so this week's Claude spend is billed in real dollars. Usage reads the data as favouring a default: Opus for threads, with Neon on AI Pro as overflow, and Sonnet for workers, with Opus for engine and seam work. Neon on the API key would be a bridge only, at twice Opus's cost per turn. That is Usage's reading; the user hasn't chosen.

**Lossless compaction** (`983fbb7`, 29 Nov).
- **No summary.** A compaction keeps the pinned topics, standing ledger, live keys and open todos, plus the user's own messages from the cut range verbatim, a recent raw tail, and a pointer to `tools.history`.
- **Prior art.** It follows LSM trees (`lsmtrees.fyi`) and Cloudflare's keyed memory, on pi-durable's immutable history. Only pi's summarizer is set aside.
- **If the hook throws,** pi-durable would fall back to its own summarizer, so the hook catches its own errors (`7b6db10`).
- **Judged by incidents.** Success is measured by incidents, each a `log.incident` entry (`incident.mjs`), not by scores. In the first four days (29 Nov to 3 Dec) there were 101 compactions and 0 incidents, and none of the user's messages complained of a repeated question or forgotten work. Threads report incidents themselves, so this count could be low.

![Before and after](/media/compaction-before-after.svg)

**Safety.** One process writes `log.sqlite` at a time (`heal.mjs`). A failed session exits so launchd restarts it fresh, and a poisoned document is set aside. Secrets live in the Keychain by name and are never printed.

## Sharing (`log-server`)
- **Core:** rooms, threads, durable history, the two seams (harness, and worker formulas in, job records out), todos and gates, and the UI.
- **Personal integrations:** Google, Scan, sharing, night, backups and voice sit behind `plugins.mjs` [unsure: voice is listed among the plugins by `0da6994`; whether it is off by default isn't in the digest]. Voice: a clip posted to `/api/voice` (the user's tailnet login or the local token), or pulled every minute from the `log-voice-drop` Worker's R2 box into the voice inbox, is transcribed (Hex/Parakeet when installed, else whisper.cpp) and lands as the user's message from `recorder` (`16dce7c`, `121047d`, `62c33d3`).
- **Export:** an allow-list, scanned for private names, paths, emails and secrets before any push (`share-setup`, `share-export`, `share-writeup`).

## Cleanup left
Core code hasn't shrunk; the earlier 30–40% cut came from deleting tests (`bench/`, `aa5eefb`). Left to do:
- the rest of the Claude hooks refactor of `engine.lua` and `events.mjs` (phases 1 and 2 landed on 29 Nov: `7101a79`, `afa29c9`, so background work and blocked come from the hooks, not the screen) [unsure what remains];
- `safegit.mjs` `stagedGit` [unsure: not touched by any 29 Nov commit];
- `briefs/` and the checker path, now that briefs and checkers are dropped (`rexcel set` still copies each brief into `~/Code/log/briefs/`);
- `restic` for backups [unsure: restic state is now in `log.sqlite` (`bc1e5cb`) and the teach diagrams already show restic backups, so this may be done].

The `teach/` anchors were re-anchored on 29 Nov (`ab89df6`, `5ef569f`).
