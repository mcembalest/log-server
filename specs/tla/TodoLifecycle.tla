---- MODULE TodoLifecycle ----
\* One todo on the user's one list (the log.todos doc in log.sqlite), as todos.mjs and its callers in log.mjs move it.
\* No line numbers: each action names the function that does it.
\*   Add, Write, Drop   todoTool (todos.mjs): a write from the main chat or the Todos thread, merged by merge
\*   Tap                withPending (todos.mjs), via todoWord (log.mjs): the user's tap on a gate's choice
\*   Expire             expirePending (todos.mjs): a tap the Todos thread left PENDING_MS becomes "not handled"
\*   Park               sweepGates (todos.mjs): an open gate older than GATES.parkDays is parked
\*   Fail, Recover      withError (todos.mjs), via setError (log.mjs): #ERR after repeated worker failures, cleared on success
\*   CostGate           costGates (todos.mjs): the "Still worth it?" gate, once at $100 (costAlertAt), again at a cap
\*   Star               withPriority (todos.mjs): the user's priority star
\* Fields kept abstract: status, gate (an open gate's text exists), parked, tap (pending / unhandled), err (#ERR),
\* star (priority), cap (a dollar cap is set), alerted (costAlertAt is set), alerts (first-$100 gates opened).
EXTENDS Naturals

VARIABLES status, gate, parked, tap, err, star, cap, alerted, alerts

vars == <<status, gate, parked, tap, err, star, cap, alerted, alerts>>

Open == status \in {"pending", "active"}

TypeOK ==
  /\ status \in {"none", "pending", "active", "done"}
  /\ gate \in BOOLEAN
  /\ parked \in BOOLEAN
  /\ tap \in {"none", "pending", "unhandled"}
  /\ err \in BOOLEAN
  /\ star \in BOOLEAN
  /\ cap \in BOOLEAN
  /\ alerted \in BOOLEAN
  /\ alerts \in 0..2

Init ==
  /\ status = "none"
  /\ gate = FALSE /\ parked = FALSE /\ tap = "none" /\ err = FALSE
  /\ star = FALSE /\ cap = FALSE /\ alerted = FALSE /\ alerts = 0

\* todoTool: an item new to the list (merge with no prev), a gate or not. It may arrive already done: a thread
\* recording work it just finished (seen 32 times in the record, 12-05 trace check); merge keeps no cap on a done item.
Add ==
  /\ status = "none"
  /\ status' \in {"pending", "active", "done"}
  /\ gate' \in BOOLEAN
  /\ cap' \in (IF status' = "done" THEN {FALSE} ELSE BOOLEAN)
  /\ UNCHANGED <<parked, tap, err, star, alerted, alerts>>

\* todoTool: a write of an item already on the list. merge carries parked only while the same gate stays open,
\* error and priority only while not done, cap only while not done; the user's tap (pending / unhandled) only while
\* gate and status are unchanged (unchanged). costAlertAt is always carried. A done item may be written open again.
Write ==
  /\ status # "none"
  /\ status' \in {"pending", "active", "done"}
  /\ gate' \in BOOLEAN
  /\ parked' = (parked /\ gate /\ gate' /\ status' # "done")
  /\ tap' \in (IF status' = status /\ gate' = gate THEN {tap, "none"} ELSE {"none"})
  /\ err' = (err /\ status' # "done")
  /\ star' \in (IF status' = "done" THEN {FALSE} ELSE {star, FALSE})
  /\ cap' \in (IF status' = "done" THEN {FALSE} ELSE {cap, TRUE, FALSE})
  /\ UNCHANGED <<alerted, alerts>>

\* todoTool drop: [ids]: the item leaves the list, and with it everything it carried.
Drop ==
  /\ status # "none"
  /\ status' = "none"
  /\ gate' = FALSE /\ parked' = FALSE /\ tap' = "none" /\ err' = FALSE
  /\ star' = FALSE /\ cap' = FALSE /\ alerted' = FALSE /\ alerts' = 0

\* withPending: the user's tap replaces the last one and clears "not handled".
Tap ==
  /\ status # "none"
  /\ tap' = "pending"
  /\ UNCHANGED <<status, gate, parked, err, star, cap, alerted, alerts>>

\* expirePending: a tap older than PENDING_MS becomes "not handled".
Expire ==
  /\ tap = "pending"
  /\ tap' = "unhandled"
  /\ UNCHANGED <<status, gate, parked, err, star, cap, alerted, alerts>>

\* sweepGates: an open gate past parkDays is parked, silently.
Park ==
  /\ gate /\ status # "done" /\ status # "none" /\ ~parked
  /\ parked' = TRUE
  /\ UNCHANGED <<status, gate, tap, err, star, cap, alerted, alerts>>

\* withError: the worker on an open todo failed again and again (#ERR).
Fail ==
  /\ Open /\ ~err
  /\ err' = TRUE
  /\ UNCHANGED <<status, gate, parked, tap, star, cap, alerted, alerts>>

\* withError(undefined): a later success clears it.
Recover ==
  /\ err
  /\ err' = FALSE
  /\ UNCHANGED <<status, gate, parked, tap, star, cap, alerted, alerts>>

\* costGates: an open todo with no gate, first past $100 (no costAlertAt yet) or past its cap, gets the cost gate;
\* the cap is spent, costAlertAt is stamped.
CostGate ==
  /\ Open /\ ~gate
  /\ (~alerted \/ cap)
  /\ gate' = TRUE
  /\ cap' = FALSE
  /\ alerted' = TRUE
  /\ alerts' = IF alerted THEN alerts ELSE alerts + 1
  /\ UNCHANGED <<status, parked, tap, err, star>>

\* withPriority: the user stars or unstars an open todo.
Star ==
  /\ Open
  /\ star' = ~star
  /\ UNCHANGED <<status, gate, parked, tap, err, cap, alerted, alerts>>

Next ==
  \/ Add
  \/ Write
  \/ Drop
  \/ Tap
  \/ Expire
  \/ Park
  \/ Fail
  \/ Recover
  \/ CostGate
  \/ Star

Spec == Init /\ [][Next]_vars

\* A done todo carries no #ERR, no star, no cap and no parked gate (merge, withError, withPriority).
DoneIsQuiet == status = "done" => (~err /\ ~star /\ ~cap /\ ~parked)

\* Only an open gate is ever parked (sweepGates, merge).
ParkedIsGate == parked => (gate /\ Open)

\* The $100 cost gate opens at most once for a todo while it is on the list (costAlertAt is never cleared).
CostGateOnce == alerts <= 1

====
