---- MODULE BuilderCheckerLease ----
\* Models two state-machine properties in ~/Code/log/workers/jobs-store.mjs + jobs.mjs + events.mjs:
\*   (A) Concurrent `rexcel set --todo T` (jobs.mjs:77-154):
\*       todoGuard() reads store.all() at line 77, then makeWorktree() runs (seconds!),
\*       then store.write(job) runs at line 154 — with NO lock!
\*   (B) Watchdog lease expiry for a job stuck in `queued` (events.mjs:1475-1486):
\*       if (!l.state && job.outcome === "queued") continue;  (line 1478!)
\*       If an agent job was set, never got an agent-start #AGENT error, and never reported
\*       program_status (e.g. engine crashed, or agent started without OSC 7501 status, or
\*       stale cwds.json miss), the watchdog skips it FOREVER — it NEVER expires its lease!
EXTENDS Naturals

CONSTANTS Setters, Mode  \* Setters = {s1, s2}; Mode \in {"current", "fixed"}

VARIABLES
  \* (A) Concurrent todoGuard
  openTodoJobs,   \* SUBSET Setters: jobs written to store for todo T
  setterPc,       \* [Setters -> {"idle", "checked", "making_wt", "done", "refused"}]
  todoLock,       \* BOOLEAN (used only in fixed mode)
  \* (B) Stuck queued job
  jobState,       \* "queued", "running", "expired", "done"
  ticksWaited,    \* 0..3 (models NO_STATUS_MS + leaseMin)
  engineDelivered \* BOOLEAN: whether engine ever delivered the message (or agent never emitted OSC 7501)

vars == <<openTodoJobs, setterPc, todoLock, jobState, ticksWaited, engineDelivered>>

TypeOK ==
  /\ openTodoJobs \subseteq Setters
  /\ setterPc \in [Setters -> {"idle", "checked", "making_wt", "done", "refused"}]
  /\ todoLock \in BOOLEAN
  /\ jobState \in {"queued", "running", "expired", "done"}
  /\ ticksWaited \in 0..3
  /\ engineDelivered \in BOOLEAN

Init ==
  /\ openTodoJobs = {}
  /\ setterPc = [s \in Setters |-> "idle"]
  /\ todoLock = FALSE
  /\ jobState = "queued"
  /\ ticksWaited = 0
  /\ engineDelivered = FALSE

\* ---- (A) jobs.mjs:77-154 ----
\* Line 77: todoGuard(store, job, at) checks store.all()
CheckTodoGuard(s) ==
  /\ setterPc[s] = "idle"
  /\ (Mode = "fixed" => ~todoLock)
  /\ IF openTodoJobs = {}
     THEN /\ setterPc' = [setterPc EXCEPT ![s] = "checked"]
          /\ todoLock' = IF Mode = "fixed" THEN TRUE ELSE todoLock
     ELSE /\ setterPc' = [setterPc EXCEPT ![s] = "refused"]
          /\ UNCHANGED todoLock
  /\ UNCHANGED <<openTodoJobs, jobState, ticksWaited, engineDelivered>>

\* Line 127: makeWorktree() (takes seconds)
MakeWorktree(s) ==
  /\ setterPc[s] = "checked"
  /\ setterPc' = [setterPc EXCEPT ![s] = "making_wt"]
  /\ UNCHANGED <<openTodoJobs, todoLock, jobState, ticksWaited, engineDelivered>>

\* Line 154: store.write(job)
WriteJobRecord(s) ==
  /\ setterPc[s] = "making_wt"
  /\ openTodoJobs' = openTodoJobs \cup {s}
  /\ setterPc' = [setterPc EXCEPT ![s] = "done"]
  /\ todoLock' = IF Mode = "fixed" THEN FALSE ELSE todoLock
  /\ UNCHANGED <<jobState, ticksWaited, engineDelivered>>

\* ---- (B) events.mjs:1475-1486 watchdog tick on a queued job with !l.state ----
WatchdogTick ==
  /\ jobState = "queued"
  /\ IF ticksWaited < 3
     THEN /\ ticksWaited' = ticksWaited + 1
          /\ UNCHANGED jobState
     ELSE \* After NO_STATUS_MS + STUCK_MS + leaseMin:
          \* Line 1478 (current): `if (!job.set || job.outcome === "queued") continue;` -> NEVER expires!
          \* Fixed: expires queued job whose engine never delivered / cel never reported status after leaseMin!
          /\ jobState' = IF Mode = "fixed" THEN "expired" ELSE "queued"
          /\ UNCHANGED ticksWaited
  /\ UNCHANGED <<openTodoJobs, setterPc, todoLock, engineDelivered>>

Next ==
  \/ \E s \in Setters :
       \/ CheckTodoGuard(s)
       \/ MakeWorktree(s)
       \/ WriteJobRecord(s)
  \/ WatchdogTick

Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(WatchdogTick)

\* PROMISE 1 (Safety): At most one non-replace builder job is ever created for todo T.
AtMostOneBuilderForTodo ==
  \A a, b \in openTodoJobs : a = b

\* PROMISE 2 (Liveness): A silently-stalled queued job with no program status eventually expires its lease.
StalledQueuedEventuallyExpires ==
  <>(jobState = "expired")

====
