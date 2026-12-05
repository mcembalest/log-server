---- MODULE RecordRace ----
\* Models concurrent read-modify-write on $HOME/jobs/<id>.json and worktree/gitDir across:
\*   - landJob (workers/jobs-worktree.mjs:245-378)
\*   - cleanupJob (workers/jobs-lifecycle.mjs:135-257), triggered by events.mjs:722-741 (unContain)
\*   - joinNow (workers/events.mjs:1316-1332), triggered at close and 60s later (events.mjs:1336)
\* Also tests a "fixed" mode where cleanupJob/landJob take a per-job lock and save() merges fields.
EXTENDS Naturals

CONSTANTS Mode, JobOutcome  \* Mode \in {"current", "fixed"}; JobOutcome \in {"DONE", "FAILED"}

VARIABLES
  \* On-disk job record fields
  diskClosed,
  diskLanded,
  diskCleaned,
  diskUsage,
  \* On-disk filesystem
  wtExists,
  gitDirExists,
  branchInRepo,
  \* Process program counters & local cached snapshots
  landPc,        \* "idle", "read", "in_rebase", "wrote_landed", "done"
  landSnapClean, \* cached diskCleaned when land read job (line 245 / 343)
  landSnapUsage, \* cached diskUsage when land read rec (line 343)
  cleanPc,       \* "idle", "read", "removed_wt", "done"
  joinPc,        \* "idle", "read", "done"
  joinSnapLand,  \* cached diskLanded when joinNow read job (line 1317)
  joinSnapClean, \* cached diskCleaned when joinNow read job (line 1317)
  \* Track whether land ever succeeded (for LandedNotLost)
  everLanded,
  \* Track whether worktree/gitDir vanished while land was mid-rebase
  pulledUnderLand

vars == <<diskClosed, diskLanded, diskCleaned, diskUsage, wtExists, gitDirExists, branchInRepo,
          landPc, landSnapClean, landSnapUsage, cleanPc, joinPc, joinSnapLand, joinSnapClean,
          everLanded, pulledUnderLand>>

TypeOK ==
  /\ diskClosed \in BOOLEAN
  /\ diskLanded \in BOOLEAN
  /\ diskCleaned \in BOOLEAN
  /\ diskUsage \in BOOLEAN
  /\ wtExists \in BOOLEAN
  /\ gitDirExists \in BOOLEAN
  /\ branchInRepo \in BOOLEAN
  /\ landPc \in {"idle", "read", "in_rebase", "wrote_landed", "done"}
  /\ landSnapClean \in BOOLEAN
  /\ landSnapUsage \in BOOLEAN
  /\ cleanPc \in {"idle", "read", "removed_wt", "done"}
  /\ joinPc \in {"idle", "read", "done"}
  /\ joinSnapLand \in BOOLEAN
  /\ joinSnapClean \in BOOLEAN
  /\ everLanded \in BOOLEAN
  /\ pulledUnderLand \in BOOLEAN

Init ==
  /\ diskClosed = TRUE     \* Job just closed (DONE or FAILED); unContain + joinNow + rexcel land may race
  /\ diskLanded = FALSE
  /\ diskCleaned = FALSE
  /\ diskUsage = FALSE
  /\ wtExists = TRUE
  /\ gitDirExists = TRUE
  /\ branchInRepo = FALSE
  /\ landPc = "idle"
  /\ landSnapClean = FALSE
  /\ landSnapUsage = FALSE
  /\ cleanPc = "idle"
  /\ joinPc = "idle"
  /\ joinSnapLand = FALSE
  /\ joinSnapClean = FALSE
  /\ everLanded = FALSE
  /\ pulledUnderLand = FALSE

\* ---- landJob (jobs-worktree.mjs:245-378) ----
\* Line 245-268: reads job record, checks existsSync(wt) & existsSync(gitDir), enters rebase
LandStart ==
  /\ landPc = "idle"
  /\ ~diskLanded
  /\ wtExists /\ gitDirExists
  /\ (Mode = "fixed" => cleanPc # "read" /\ cleanPc # "removed_wt")
  /\ landPc' = "in_rebase"
  /\ UNCHANGED <<diskClosed, diskLanded, diskCleaned, diskUsage, wtExists, gitDirExists, branchInRepo,
                 landSnapClean, landSnapUsage, cleanPc, joinPc, joinSnapLand, joinSnapClean,
                 everLanded, pulledUnderLand>>

\* Line 332-343: rebase finishes, removes wt & gitDir, reads rec from disk before writing landed
LandFinishRebase ==
  /\ landPc = "in_rebase"
  /\ IF ~(wtExists /\ gitDirExists)
     THEN /\ pulledUnderLand' = TRUE
          /\ landPc' = "done"
          /\ UNCHANGED <<diskLanded, wtExists, gitDirExists, landSnapClean, landSnapUsage, everLanded>>
     ELSE /\ wtExists' = FALSE
          /\ gitDirExists' = FALSE
          /\ landSnapClean' = diskCleaned
          /\ landSnapUsage' = diskUsage
          /\ landPc' = "wrote_landed"
          /\ UNCHANGED <<diskLanded, everLanded, pulledUnderLand>>
  /\ UNCHANGED <<diskClosed, diskCleaned, diskUsage, branchInRepo, cleanPc, joinPc, joinSnapLand, joinSnapClean>>

\* Line 367-374: writes rec.landed back to disk
LandWrite ==
  /\ landPc = "wrote_landed"
  /\ diskLanded' = TRUE
  /\ everLanded' = TRUE
  /\ IF Mode = "current"
     THEN /\ diskCleaned' = landSnapClean
          /\ diskUsage' = landSnapUsage
     ELSE UNCHANGED <<diskCleaned, diskUsage>>
  /\ landPc' = "done"
  /\ UNCHANGED <<diskClosed, wtExists, gitDirExists, branchInRepo,
                 landSnapClean, landSnapUsage, cleanPc, joinPc, joinSnapLand, joinSnapClean, pulledUnderLand>>

\* ---- cleanupJob (jobs-lifecycle.mjs:135-257) via events.mjs:722 unContain ----
\* Line 136: reads rec (no lock in current mode!)
CleanRead ==
  /\ cleanPc = "idle"
  /\ (Mode = "fixed" => landPc # "in_rebase")
  /\ cleanPc' = "read"
  /\ UNCHANGED <<diskClosed, diskLanded, diskCleaned, diskUsage, wtExists, gitDirExists, branchInRepo,
                 landPc, landSnapClean, landSnapUsage, joinPc, joinSnapLand, joinSnapClean,
                 everLanded, pulledUnderLand>>

\* Line 193-206: if JobOutcome = "FAILED" (not ok, not landed), cleanupJob removes worktree and gitDir!
\* Notice in current mode it has NO lock against landJob which may be inside in_rebase!
CleanRemove ==
  /\ cleanPc = "read"
  /\ IF JobOutcome = "FAILED" /\ ~diskLanded
     THEN /\ wtExists' = FALSE
          /\ gitDirExists' = FALSE
          /\ branchInRepo' = TRUE
     ELSE UNCHANGED <<wtExists, gitDirExists, branchInRepo>>
  /\ cleanPc' = "removed_wt"
  /\ UNCHANGED <<diskClosed, diskLanded, diskCleaned, diskUsage,
                 landPc, landSnapClean, landSnapUsage, joinPc, joinSnapLand, joinSnapClean,
                 everLanded, pulledUnderLand>>

\* Line 141-150: note() re-reads fresh = store.read(rec.id), sets fresh.cleaned, writes fresh
CleanWrite ==
  /\ cleanPc = "removed_wt"
  /\ diskCleaned' = TRUE
  /\ cleanPc' = "done"
  /\ UNCHANGED <<diskClosed, diskLanded, diskUsage, wtExists, gitDirExists, branchInRepo,
                 landPc, landSnapClean, landSnapUsage, joinPc, joinSnapLand, joinSnapClean,
                 everLanded, pulledUnderLand>>

\* ---- joinNow (events.mjs:1316-1332) ----
\* Line 1317: reads job, then computes joinUsage + traceJob (slow: scans ~/.claude/projects + git log)
JoinRead ==
  /\ joinPc = "idle"
  /\ joinSnapLand' = diskLanded
  /\ joinSnapClean' = diskCleaned
  /\ joinPc' = "read"
  /\ UNCHANGED <<diskClosed, diskLanded, diskCleaned, diskUsage, wtExists, gitDirExists, branchInRepo,
                 landPc, landSnapClean, landSnapUsage, cleanPc, everLanded, pulledUnderLand>>

\* Line 1328: calls save(job) -> events.mjs:266 checks ONLY `disk?.closed && disk.closed !== job.closed`!
\* Since both have the SAME `closed` timestamp, save() OVERWRITES the whole file with joinNow's stale snapshot!
JoinWrite ==
  /\ joinPc = "read"
  /\ diskUsage' = TRUE
  /\ IF Mode = "current"
     THEN /\ diskLanded' = joinSnapLand
          /\ diskCleaned' = joinSnapClean
     ELSE UNCHANGED <<diskLanded, diskCleaned>>
  /\ joinPc' = "done"
  /\ UNCHANGED <<diskClosed, wtExists, gitDirExists, branchInRepo,
                 landPc, landSnapClean, landSnapUsage, cleanPc, joinSnapLand, joinSnapClean,
                 everLanded, pulledUnderLand>>

Next ==
  \/ LandStart
  \/ LandFinishRebase
  \/ LandWrite
  \/ CleanRead
  \/ CleanRemove
  \/ CleanWrite
  \/ JoinRead
  \/ JoinWrite

Spec == Init /\ [][Next]_vars

\* PROMISE 1: Once a job's landing is recorded on disk, concurrent joinNow/cleanupJob never wipes diskLanded.
LandedNotLost == everLanded => diskLanded

\* PROMISE 2: cleanupJob never removes a job's worktree/gitDir out from under an in-progress landJob.
NoPullUnderLand == ~pulledUnderLand

====
