---- MODULE JobResidue ----
\* Models job close -> unContain -> cleanupJob -> tidy lifecycle in:
\*   - events.mjs:693-741 (finish, unContain in-memory 10s setTimeout)
\*   - events.mjs:1028-1056 (runEndedNow: standing -b checker stays open; non-b checker closes)
\*   - jobs-lifecycle.mjs:135-257 (cleanupJob: heldBy, agentMayLive for removed/replaced/lease expired,
\*     checker = !!rec.checks || isChecker(formula), wtGoes / ckGoes)
\*   - jobs-store.mjs:525 (isChecker = refsOf(f) > 0 || /VERIFIED:/.test(f))
EXTENDS Naturals

CONSTANTS
  JobKind,      \* "builder", "standing_checker", "mbox_checker"
  Mode,         \* "current", "fixed"
  AllowRestart  \* BOOLEAN

VARIABLES
  jobOpen,        \* BOOLEAN
  outcome,        \* "running", "DONE", "VERIFIED", "FAILED", "removed"
  closedBy,       \* "none", "DONE", "VERIFIED", "FAILED", "removed", "replaced"
  containerState, \* "running", "stopped", "removed"
  wtExists,       \* BOOLEAN: worktree + gitDir on disk
  uncontainTimer, \* "none", "armed", "fired"
  cleanupDone,    \* BOOLEAN: did cleanupJob run and finish?
  liveClobbered,  \* BOOLEAN: did cleanup ever remove residue while job was open or container needed?
  serverRestarted \* BOOLEAN: did log server restart at most once?

vars == <<jobOpen, outcome, closedBy, containerState, wtExists, uncontainTimer,
          cleanupDone, liveClobbered, serverRestarted>>

TypeOK ==
  /\ jobOpen \in BOOLEAN
  /\ outcome \in {"running", "DONE", "VERIFIED", "FAILED", "removed"}
  /\ closedBy \in {"none", "DONE", "VERIFIED", "FAILED", "removed", "replaced"}
  /\ containerState \in {"running", "stopped", "removed"}
  /\ wtExists \in BOOLEAN
  /\ uncontainTimer \in {"none", "armed", "fired"}
  /\ cleanupDone \in BOOLEAN
  /\ liveClobbered \in BOOLEAN
  /\ serverRestarted \in BOOLEAN

Init ==
  /\ jobOpen = TRUE
  /\ outcome = "running"
  /\ closedBy = "none"
  /\ containerState = "running"
  /\ wtExists = TRUE
  /\ uncontainTimer = "none"
  /\ cleanupDone = FALSE
  /\ liveClobbered = FALSE
  /\ serverRestarted = FALSE

\* ---- events.mjs:1028-1056: agent finishes its run with VERIFIED: or DONE: ----
\* Standing checker (-b): records VERIFIED, does NOT call finish() (stays open; container stays idle/running!)
StandingCheckerVerdict ==
  /\ JobKind = "standing_checker"
  /\ jobOpen
  /\ outcome = "running"
  /\ outcome' = "VERIFIED"
  /\ UNCHANGED <<jobOpen, closedBy, containerState, wtExists, uncontainTimer,
                 cleanupDone, liveClobbered, serverRestarted>>

\* Mbox checker (no -b, formula = "> Read ~/Workers/briefs/CHECK-x.md and do it.", NO "VERIFIED:" in formula!):
\* events.mjs:1042-1049: calls finish(job, "VERIFIED") and arms unContain (10s timer)
MboxCheckerVerdict ==
  /\ JobKind = "mbox_checker"
  /\ jobOpen
  /\ outcome = "running"
  /\ jobOpen' = FALSE
  /\ outcome' = "VERIFIED"
  /\ closedBy' = "VERIFIED"
  /\ uncontainTimer' = "armed"
  /\ UNCHANGED <<containerState, wtExists, cleanupDone, liveClobbered, serverRestarted>>

\* Builder prints DONE: -> finish(job, "DONE"), arms unContain
BuilderDone ==
  /\ JobKind = "builder"
  /\ jobOpen
  /\ outcome = "running"
  /\ jobOpen' = FALSE
  /\ outcome' = "DONE"
  /\ closedBy' = "DONE"
  /\ uncontainTimer' = "armed"
  /\ UNCHANGED <<containerState, wtExists, cleanupDone, liveClobbered, serverRestarted>>

\* ---- rexcel rm ADDR -> events.mjs:412 finish(job, "removed") ----
\* Notice for standing_checker after VERIFIED:
\*   events.mjs:701 verdictKept = TRUE -> outcome STAYS "VERIFIED", closedBy = "removed"!
\*   Container is STILL RUNNING (Claude Code sits idle at prompt inside container!).
RmFormula ==
  /\ jobOpen
  /\ (JobKind = "standing_checker" => outcome = "VERIFIED")
  /\ (JobKind # "standing_checker" => outcome = "running")
  /\ jobOpen' = FALSE
  /\ outcome' = IF JobKind = "standing_checker" THEN "VERIFIED" ELSE "removed"
  /\ closedBy' = "removed"
  /\ uncontainTimer' = "armed"
  /\ UNCHANGED <<containerState, wtExists, cleanupDone, liveClobbered, serverRestarted>>

\* ---- Log server restarts while unContain's 10s setTimeout is armed (events.mjs:729) ----
\* In current mode: in-memory setTimeout is LOST! seed() does NOT sweep uncleaned closed jobs.
\* In fixed mode: seed() sweeps closed jobs with !cleaned and re-arms cleanup.
ServerRestart ==
  /\ AllowRestart
  /\ ~serverRestarted
  /\ uncontainTimer = "armed"
  /\ serverRestarted' = TRUE
  /\ uncontainTimer' = IF Mode = "current" THEN "none" ELSE "armed"
  /\ UNCHANGED <<jobOpen, outcome, closedBy, containerState, wtExists, cleanupDone, liveClobbered>>

\* ---- jobs-lifecycle.mjs:135-257: cleanupJob fires when unContain timer expires ----
RunCleanup ==
  /\ uncontainTimer = "armed"
  /\ ~jobOpen
  /\ uncontainTimer' = "fired"
  /\ cleanupDone' = TRUE
  /\ LET
       \* jobs-lifecycle.mjs:164-170:
       \* In current mode: if closedBy \in {"removed","replaced","lease expired"} and container still running,
       \* agentMayLive() returns truthy -> skips EVERYTHING (even when standing_checker ALREADY finished VERIFIED!).
       \* In fixed mode: if outcome \in {"VERIFIED","FAILED","DONE"} (its verdict already settled!), it's NOT a live unclosed run.
       skipByLive ==
         IF Mode = "current"
         THEN closedBy \in {"removed", "replaced", "lease expired"} /\ containerState = "running"
         ELSE closedBy \in {"removed", "replaced", "lease expired"} /\ outcome \notin {"VERIFIED", "FAILED", "DONE"} /\ containerState = "running"
       \* jobs-lifecycle.mjs:171 + jobs-store.mjs:525:
       \* In current mode: mbox_checker has no `-b` and no `VERIFIED:` in formula, so `isChecker` is FALSE!
       \* In fixed mode: `outcome = "VERIFIED"` (or `CHECK-` brief) marks it as a checker!
       isCheckerRec ==
         IF Mode = "current"
         THEN JobKind = "standing_checker"
         ELSE JobKind \in {"standing_checker", "mbox_checker"} \/ outcome = "VERIFIED"
       isOk == outcome \in {"DONE", "VERIFIED"} \/ closedBy \in {"DONE", "VERIFIED"}
       wtGoes == ~isOk
       ckGoes == isCheckerRec /\ isOk
     IN
       IF skipByLive
       THEN UNCHANGED <<containerState, wtExists, liveClobbered>>
       ELSE /\ containerState' = "removed"
            /\ wtExists' = IF (wtGoes \/ ckGoes) THEN FALSE ELSE wtExists
            /\ liveClobbered' = jobOpen
  /\ UNCHANGED <<jobOpen, outcome, closedBy, serverRestarted>>

\* Terminal stuttering so liveness / deadlock checks work cleanly
Terminal ==
  /\ ~jobOpen
  /\ uncontainTimer # "armed"
  /\ UNCHANGED vars

Next ==
  \/ StandingCheckerVerdict
  \/ MboxCheckerVerdict
  \/ BuilderDone
  \/ RmFormula
  \/ ServerRestart
  \/ RunCleanup
  \/ Terminal

Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(StandingCheckerVerdict)
  /\ WF_vars(MboxCheckerVerdict)
  /\ WF_vars(BuilderDone)
  /\ WF_vars(RmFormula)
  /\ WF_vars(RunCleanup)

\* PROMISE 1 (Safety): Cleanup never deletes residue of an open job.
NoLiveClobber == ~liveClobbered

\* PROMISE 2 (Liveness): Every checker (standing or mbox) eventually has its container AND worktree cleaned up!
CheckerFullyCleaned ==
  (JobKind \in {"standing_checker", "mbox_checker"}) => <>(containerState = "removed" /\ ~wtExists)

\* PROMISE 3 (Liveness): Every closed job eventually gets its container removed (even across a server restart).
ContainerEventuallyRemoved ==
  <>(containerState = "removed")

====
