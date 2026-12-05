---- MODULE JobConform ----
\* Intended lifecycle spec of a job record in ~/.rexcel/jobs/<id>.json, for `everystate conform`
\* against real production event histories.
EXTENDS Naturals

CONSTANTS IsChecker, HasWorktree  \* BOOLEAN

VARIABLES
  open,         \* BOOLEAN
  outcome,      \* "queued", "waiting", "running", "stopped", "DONE", "VERIFIED", "FAILED", "removed", "replaced", "closed", "ended", "exited", "lease expired", "#CYCLE"
  landed,       \* BOOLEAN
  cleaned,      \* BOOLEAN
  wtAlive,      \* BOOLEAN: worktree + gitDir still present on disk
  containerUp   \* BOOLEAN: container still running

vars == <<open, outcome, landed, cleaned, wtAlive, containerUp>>

TypeOK ==
  /\ open \in BOOLEAN
  /\ outcome \in {"queued", "waiting", "running", "stopped", "DONE", "VERIFIED", "FAILED",
                  "removed", "replaced", "closed", "ended", "exited", "lease expired", "#CYCLE"}
  /\ landed \in BOOLEAN
  /\ cleaned \in BOOLEAN
  /\ wtAlive \in BOOLEAN
  /\ containerUp \in BOOLEAN

Init ==
  /\ open = TRUE
  /\ outcome = "queued"
  /\ landed = FALSE
  /\ cleaned = FALSE
  /\ wtAlive = HasWorktree
  /\ containerUp = TRUE

Start ==
  /\ open
  /\ outcome' = "running"
  /\ UNCHANGED <<open, landed, cleaned, wtAlive, containerUp>>

Wait ==
  /\ open
  /\ outcome' = "waiting"
  /\ UNCHANGED <<open, landed, cleaned, wtAlive, containerUp>>

WaitOver ==
  /\ open
  /\ outcome = "waiting"
  /\ outcome' \in {"queued", "VERIFIED", "FAILED"}
  /\ UNCHANGED <<open, landed, cleaned, wtAlive, containerUp>>

RunEnd ==
  /\ open
  /\ outcome' \in {"DONE", "VERIFIED", "FAILED", "stopped"}
  /\ UNCHANGED <<open, landed, cleaned, wtAlive, containerUp>>

Close ==
  /\ open
  /\ open' = FALSE
  /\ outcome' \in {"DONE", "VERIFIED", "FAILED", "removed", "replaced", "closed", "ended", "exited", "lease expired"}
  /\ UNCHANGED <<landed, cleaned, wtAlive, containerUp>>

Land ==
  /\ ~landed
  /\ ~IsChecker
  /\ HasWorktree
  /\ landed' = TRUE
  /\ wtAlive' = FALSE
  /\ containerUp' = FALSE
  /\ UNCHANGED <<open, outcome, cleaned>>

\* Intended cleanup behavior:
\*   - Never cleans an open job
\*   - Removes container
\*   - If checker (VERIFIED/FAILED) or landed or failed -> worktree MUST be gone (`wtAlive' = FALSE`)
\*   - Only unlanded DONE builder keeps worktree (`wtAlive' = TRUE`)
Clean ==
  /\ ~open
  /\ cleaned' = TRUE
  /\ containerUp' = FALSE
  /\ wtAlive' = IF (HasWorktree /\ ~landed /\ ~IsChecker /\ outcome = "DONE") THEN TRUE ELSE FALSE
  /\ UNCHANGED <<open, outcome, landed>>

\* What the real code actually logged when it skipped cleanup (closed removed/replaced while container still running)
CleanSkipped ==
  /\ ~open
  /\ cleaned' = TRUE
  /\ UNCHANGED <<open, outcome, landed, wtAlive, containerUp>>

Next ==
  \/ Start
  \/ Wait
  \/ WaitOver
  \/ RunEnd
  \/ Close
  \/ Land
  \/ Clean
  \/ CleanSkipped

Spec == Init /\ [][Next]_vars

\* INVARIANT: A checker whose cleanup has run MUST NOT still have its worktree or container alive!
CheckerCleaned == (IsChecker /\ cleaned) => (~wtAlive /\ ~containerUp)

\* INVARIANT: A closed replaced/removed job whose cleanup has run MUST NOT keep its container running!
NoZombieContainer == (cleaned /\ ~open) => ~containerUp

====
