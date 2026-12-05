# log-server

A personal agent you talk to in one long chat that never resets. This repo is its server and its web view. The view is the interesting part: below, each idea with a picture and the file that does it. Every picture is the demo build (made-up content).

Try the view with no server: `cd web && bun install && bun run build:demo`, then serve `web/dist-demo/` (e.g. `python3 -m http.server -d web/dist-demo`).

## The UI ideas

**One chat, and everything else in modals.** The chat is the home screen. Every other view opens as a modal over it, and every modal is a URL hash, so Back closes it and a reload restores the stack. On a desktop a modal is a Dialog; on a phone, a Drawer from the bottom, with the same header.
[`web/src/App.tsx`](web/src/App.tsx) · [`components/Transcript.tsx`](web/src/components/Transcript.tsx) · [`components/Modal.tsx`](web/src/components/Modal.tsx) · [`lib/modals.ts`](web/src/lib/modals.ts)

![The chat](docs/shots/chat.png)

**A document beside its own thread.** An artifact (markdown, HTML, React, SVG, code) opens with its own chat on the left and the document on the right: read, edit, preview, code, and every version.
[`components/ArtifactView.tsx`](web/src/components/ArtifactView.tsx) · [`components/ArtifactCard.tsx`](web/src/components/ArtifactCard.tsx)

![An artifact and its thread](docs/shots/artifact.png)

**Todos grouped by whose move it is.** Your move on top, the agent's below. A decision is a card with its question; its reasons stay folded until you open them.
[`components/TodoModal.tsx`](web/src/components/TodoModal.tsx) · [`lib/tap.ts`](web/src/lib/tap.ts)

![Todos](docs/shots/todos.png)

**Workers as a sheet of terminals.** Each cell is a live terminal running one job; what needs you comes first, as buttons.
[`components/Sheet.tsx`](web/src/components/Sheet.tsx) · [`components/cel.tsx`](web/src/components/cel.tsx)

![Workers](docs/shots/sheet.png)

**Context, live.** Next to Raw on every thread: how full the model's context is, what fills it, and how it grew call by call. Raw shows the stored entries themselves.
[`components/ContextView.tsx`](web/src/components/ContextView.tsx) · [`context.mjs`](context.mjs) · [`components/RawView.tsx`](web/src/components/RawView.tsx)

![Context](docs/shots/context.png)

**Diagrams laid out by software.** How it works is a set of diagrams laid out by ELK, never by hand; tap any name to open more about it.
[`components/teach/`](web/src/components/teach/)

![How it works](docs/shots/teach.png)

**One UI from 390 to 1600 px.** Hover on a desktop is long-press on a phone.
[`lib/mobile.ts`](web/src/lib/mobile.ts)

<img src="docs/shots/phone.png" width="300" alt="On a phone">

Smaller ones:
- **Numbers open their records.** Tap a figure to see the rows and the SQL behind it. [`components/Num.tsx`](web/src/components/Num.tsx) · [`components/Records.tsx`](web/src/components/Records.tsx)
- **Cost pills, Google Maps style** (¢ to $$$$), only where you look for them. [`components/CostPill.tsx`](web/src/components/CostPill.tsx)
- **Threads choose their own look.** A thread can pin artifacts, terminals or HTML around its chat. [`components/Clothes.tsx`](web/src/components/Clothes.tsx)
- **Live blocks.** The agent can put small sandboxed HTML (buttons, a chart) in a reply. [`components/Prose.tsx`](web/src/components/Prose.tsx) · [`lib/liveSend.ts`](web/src/lib/liveSend.ts)

The components are stock [shadcn/ui](https://ui.shadcn.com) ([`web/src/components/ui/`](web/src/components/ui/)) on Tailwind v4, Vite and React.

## The server

Node, built on [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable): every conversation is entries in one SQLite file, so a restart resumes mid-turn. [`log.mjs`](log.mjs) is the server and the agent; [`artifacts.mjs`](artifacts.mjs) holds artifacts and threads. Workers run through [`workers/`](workers/) and `rexcel`, which need [Rex](https://www.superlogical.com/rex/docs/what-is-rex); that folder is the seam to replace if you'd rather run plain Claude Code. The design is [`docs/Log.md`](docs/Log.md).

Running the server on another Mac is not yet one command; a setup script is next.
