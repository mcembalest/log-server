---- MODULE LandLock ----
\* Models file-based lock acquisition in ~/Code/log/workers/jobs-worktree.mjs:
\*   - withDataLock (lines 467-484): mkdirSync(lock); on catch, if statSync < 600s return busy,
\*     else catch{} falls through to rmSync(lock) + mkdirSync(lock)!
\*   - withLock (lines 211-232): loop { mkdirSync(lock); on catch, if statSync > 600s rmSync(lock); sleep }
\* Modeled with 3 processes P = {p1, p2, p3} and an optional stale-timeout tick.
EXTENDS Naturals

CONSTANTS Procs, Mode, AllowStale  \* Mode \in {"withDataLock", "withLock", "fixed"}; AllowStale \in BOOLEAN

VARIABLES
  lockHeld,    \* BOOLEAN: does the lock directory exist on disk?
  lockGen,     \* Nat: monotonic generation of each mkdirSync(lock)
  lockStale,   \* BOOLEAN: is the current lock directory older than 600s?
  lockOwner,   \* Procs \cup {"none"}: who created the current lock directory
  pc,          \* [Procs -> {"idle", "try_stat", "rm_stale", "mk_after_rm", "cs", "done"}]
  seenGen      \* [Procs -> Nat]: generation observed (for fixed atomic rename/guard)

vars == <<lockHeld, lockGen, lockStale, lockOwner, pc, seenGen>>

MaxGen == 4

TypeOK ==
  /\ lockHeld \in BOOLEAN
  /\ lockGen \in 0..MaxGen
  /\ lockStale \in BOOLEAN
  /\ lockOwner \in Procs \cup {"none"}
  /\ pc \in [Procs -> {"idle", "try_stat", "rm_stale", "mk_after_rm", "cs", "done"}]
  /\ seenGen \in [Procs -> 0..MaxGen]

Init ==
  /\ lockHeld = FALSE
  /\ lockGen = 0
  /\ lockStale = FALSE
  /\ lockOwner = "none"
  /\ pc = [p \in Procs |-> "idle"]
  /\ seenGen = [p \in Procs |-> 0]

\* jobs-worktree.mjs:217 / :471 — mkdirSync(lock) succeeds atomically if lock does not exist
TryAcquireOk(p) ==
  /\ pc[p] = "idle"
  /\ ~lockHeld
  /\ lockGen < MaxGen
  /\ lockHeld' = TRUE
  /\ lockGen' = lockGen + 1
  /\ lockStale' = FALSE
  /\ lockOwner' = p
  /\ pc' = [pc EXCEPT ![p] = "cs"]
  /\ UNCHANGED seenGen

\* jobs-worktree.mjs:217 / :471 — mkdirSync(lock) throws EEXIST because lock exists
TryAcquireFail(p) ==
  /\ pc[p] = "idle"
  /\ lockHeld
  /\ pc' = [pc EXCEPT ![p] = "try_stat"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* jobs-worktree.mjs:474 — withDataLock: statSync(lock) sees fresh lock (< 600s), returns busy
StatFreshReturn(p) ==
  /\ Mode = "withDataLock"
  /\ pc[p] = "try_stat"
  /\ lockHeld
  /\ ~lockStale
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* jobs-worktree.mjs:221 — withLock: statSync(lock) sees fresh lock (< 600s), loops back after sleep
StatFreshLoop(p) ==
  /\ Mode = "withLock"
  /\ pc[p] = "try_stat"
  /\ lockHeld
  /\ ~lockStale
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* jobs-worktree.mjs:473-475 — withDataLock: statSync(lock) throws ENOENT (holder just released!),
\* catch {} swallows it and falls straight through to rmSync(lock) at line 476!
StatEnoentFallthrough(p) ==
  /\ Mode = "withDataLock"
  /\ pc[p] = "try_stat"
  /\ ~lockHeld
  /\ pc' = [pc EXCEPT ![p] = "rm_stale"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* jobs-worktree.mjs:221 / :474 — statSync(lock) sees stale lock (> 600s), decides to rmSync(lock)
StatStale(p) ==
  /\ Mode \in {"withDataLock", "withLock"}
  /\ pc[p] = "try_stat"
  /\ lockHeld
  /\ lockStale
  /\ pc' = [pc EXCEPT ![p] = "rm_stale"]
  /\ seenGen' = [seenGen EXCEPT ![p] = lockGen]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner>>

\* jobs-worktree.mjs:221 / :476 — rmSync(lock, { recursive: true, force: true }) unconditionally deletes whatever lock is there!
RmLock(p) ==
  /\ pc[p] = "rm_stale"
  /\ lockHeld' = FALSE
  /\ lockStale' = FALSE
  /\ lockOwner' = "none"
  /\ pc' = [pc EXCEPT ![p] = IF Mode = "withDataLock" THEN "mk_after_rm" ELSE "idle"]
  /\ UNCHANGED <<lockGen, seenGen>>

\* jobs-worktree.mjs:477 — withDataLock: mkdirSync(lock) after rmSync(lock)
MkAfterRmOk(p) ==
  /\ Mode = "withDataLock"
  /\ pc[p] = "mk_after_rm"
  /\ ~lockHeld
  /\ lockGen < MaxGen
  /\ lockHeld' = TRUE
  /\ lockGen' = lockGen + 1
  /\ lockStale' = FALSE
  /\ lockOwner' = p
  /\ pc' = [pc EXCEPT ![p] = "cs"]
  /\ UNCHANGED seenGen

\* jobs-worktree.mjs:477 — if another proc grabbed it before line 477, mkdirSync throws (uncaught error -> done)
MkAfterRmFail(p) ==
  /\ Mode = "withDataLock"
  /\ pc[p] = "mk_after_rm"
  /\ lockHeld
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* Fixed mode: never deletes a lock on ENOENT, and only breaks stale lock atomically (e.g. rename + check, or never deletes another gen)
FixedRetryOnEnoent(p) ==
  /\ Mode = "fixed"
  /\ pc[p] = "try_stat"
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<lockHeld, lockGen, lockStale, lockOwner, seenGen>>

\* jobs-worktree.mjs:230 / :482 — finally { rmSync(lock) }
Release(p) ==
  /\ pc[p] = "cs"
  /\ lockHeld' = FALSE
  /\ lockStale' = FALSE
  /\ lockOwner' = "none"
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<lockGen, seenGen>>

\* Environment: time passes while a lock is held (> 600s stale threshold; note in withDataLock this can happen even WITHOUT staleness!)
AgeLock ==
  /\ AllowStale
  /\ lockHeld
  /\ ~lockStale
  /\ lockStale' = TRUE
  /\ UNCHANGED <<lockHeld, lockGen, lockOwner, pc, seenGen>>

Next ==
  \/ \E p \in Procs :
       \/ TryAcquireOk(p)
       \/ TryAcquireFail(p)
       \/ StatFreshReturn(p)
       \/ StatFreshLoop(p)
       \/ StatEnoentFallthrough(p)
       \/ StatStale(p)
       \/ RmLock(p)
       \/ MkAfterRmOk(p)
       \/ MkAfterRmFail(p)
       \/ FixedRetryOnEnoent(p)
       \/ Release(p)
  \/ AgeLock

Spec == Init /\ [][Next]_vars

\* PROMISE: At most one process is in the critical section at a time.
MutualExclusion ==
  \A p, q \in Procs : (pc[p] = "cs" /\ pc[q] = "cs") => p = q

====
