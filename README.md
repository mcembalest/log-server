# log-server

A personal agent you talk to through many threads: a main chat, plus one thread for each document and room. The screenshots are from a demo with made-up content.

**Threads.** You talk to the agent here; replies can carry cards, buttons and small live views.

![A thread](docs/shots/chat.png)

**Artifacts.** A document with its own thread beside it, and every version kept.

![An artifact and its thread](docs/shots/artifact.png)

**Todos.** Grouped by whose move it is. A decision is a card with its choices.

![Todos](docs/shots/todos.png)

**Workers.** A sheet of live terminals, one job each.

![Workers](docs/shots/sheet.png)

**Context.** How full a thread's context is, and what fills it.

![Context](docs/shots/context.png)

**Phone.** The same UI at 390 px.

<img src="docs/shots/phone.png" width="300" alt="On a phone">

## Code

One folder per part of Log:

- `log.mjs`: the server and the main chat, built on [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable). Every thread is stored in one SQLite file, so a restart picks up mid-turn.
- `web/`: the UI (React, Vite, [shadcn/ui](https://ui.shadcn.com)).
- `server/`: what keeps it running: health, secrets, push, the nightly routine, listeners.
- `harness/`: what runs a thread's model turns, and how its context compacts.
- `memory/`, `todos/`, `artifacts/`, `ref/`: the four organs.
- `usage/`: cost and use.
- `workers/`: jobs, run in [Rex](https://www.superlogical.com/rex/docs/what-is-rex). Swap this folder out to use plain Claude Code instead.
- `docs/Log.md`: the design.
