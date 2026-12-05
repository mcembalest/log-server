# Rexcel design

Principles from the user.

- **Empathy for the overwhelmed human.** The person at the sheet is juggling many agents. Every
  choice should lower what they must hold in their head.
- **The human is a visual creature.** Show, don't make them read. Layout, position and borders
  carry meaning before any text does.
- **Clear borders.** Each cel is plainly its own place; it is always obvious where one piece of
  work ends and the next begins.
- **Progressive discovery.** Start simple; more appears only as it is needed.
- **Hidden by default.** Detail is available, not displayed. Nothing is on screen just because it
  exists.
- **One glance, then detail.** The formula bar status is the summary; cel screens are the detail.
  A glance at the bar should say what is going on; open a cel only to go deeper.
- **Workers don't linger.** A worker cel closes when its task is done. The sheet shows live work,
  not leftovers. (Tempered 10 Nov 16:52: an idle cel is capacity for work, not clutter to close.)
- **log is for talk, Rexcel for work.** Conversation with the human happens in log; the work
  itself happens in cels.
- **Decisions as one-click cards.** When the human must choose, offer the choice as a card they
  can answer with one click, not a question buried in prose.
- **Addresses are always written cel(x)**, e.g. cel(1.0), cel(00.10), everywhere: prompts, bar,
  log, notes.
- **Keep Rexcel thin.** Prefer Rex-native features (blocks, labels, splits, Lua) over building our
  own. Rex is the only store. (Loosened 12 Nov 07:52: "Rexcel is free to change in order to meet our goals";
  packages and spending still go to the user.)
- **UI basics are stock.** log's web view is shadcn/ui: use a stock component before hand-rolling one. See
  `~/Artifacts/Log/UI.md`.

## Rex limits

What Rex can't do today, and Rexcel works around: no per-pane colors, no shell titles (OSC titles
are ignored for shells, hence prompt.zsh), no hover, and panes are opaque (floating layers can
overlay, but nothing is transparent). No feedback notes are kept (2 Nov); log checks Rex updates daily instead
(the Rex thread's `software` listener, listeners.mjs).

## One worktree per job

`rexcel set ADDR '> …' --cwd REPO --worktree --uncontained` gives the job its own git worktree (a message formula
without `--uncontained` runs contained, which is always a worktree job: workers/container/README.md),
`~/.rexcel/worktrees/<repo>-<job>` on branch `job/<job>` from the repo's HEAD (places.mjs `worktreeRoot`). Its
agent starts there fresh (the formula gains `/clear |`), so two jobs in one repo never see each other's half-done
files, and the live checkout changes only when a job lands. The formula tells the agent to run `rexcel land JOB`
before DONE: it rebases the branch onto main and fast-forwards main, one landing per repo at a time, then removes the
worktree and branch. A conflict, or uncommitted changes in main to a file the job changed, stops it; nothing is forced,
the branch stays, and the agent reports FAILED with the reason. Each job cleans up after itself when it closes
(BRIEF-cruft-jobend, jobs.mjs `cleanupJob`), its own residue only: landed or a checker's verdict, everything; DONE and
not landed yet, its container, network and scratch (the worktree and git dir wait for the land); FAILED, stopped or
removed, all of it at once, its branch first kept in the repo so `rexcel land` still lands good commits. Nothing an
open record holds (a record continuing it after a rename, or after a replace by the same formula; a rename whose
label lags the macros file links too, marked unsure until the label is read, and undone if the new cel is another block)
and no running container is ever touched, by that or by `rexcel tidy` (a failed `container ls` counts as running; a
record closed "removed" or "lease expired" whose agent may live, its container running or its process there, keeps
everything; tidy takes containers and scratch only 10 minutes after the close), which sweeps what predates it on the
same rules and removes worktrees of jobs that closed
unlanded over 7 days ago, deleting their branches only if merged. Claude Code asks to trust each new worktree (a git
folder doesn't inherit its parent's trust), so rexcel marks exactly that path trusted in `~/.claude.json` when it makes
the worktree, checks the entry just before the agent starts, and removes it when the job lands or is tidied.
A job's writes stay in its worktree, so it can later be the only folder mounted into a per-job VM.

## From a commit back to its conversation

Every commit a job's agent makes ends `Job: <id>` just before its last line `Todo: <id>`. A `prepare-commit-msg` hook
does it, not the formula's wording: `rexcel set` installs it in the repos the job may commit in (its folder's and its
brief's), and it finds the job from the cel's `REX_BLOCK`, which the agent's shell inherits. Commits made outside a job
get nothing. `rexcel why <commit>` (and `GET /api/why/<repo>/<commit>`) goes from the trailer to the job record: its
brief, todo, log thread, and `transcript`, the Claude Code session it ran in; the record also lists its `commits`.

## A verdict settles

A run ends on its agent's last mark (DONE:, VERIFIED:, FAILED:). A mark printed while background shells still run is
interim: the run ends when they do (PLAN-check, 14 Nov, printed FAILED: while its bench still ran). A mark stands when
the agent sits idle on it, nothing printed after it, its screen unchanged for 5 minutes: the run closes on it with
"background shells left open (k)" and the engine settles the cel for its readers (events.mjs, a "settled" record in log.sqlite). Only a new
run of a cel is a settle: a turn the engine didn't type (the news of a shell ending or killed), a record corrected by
hand or by `rexcel fix`, never reruns a `-b` reader, and a checker's news turn is no new record. Checker formulas say
it: "Stop your own polling loops and background shells before you print the verdict." (briefs/README.md has the words.)
