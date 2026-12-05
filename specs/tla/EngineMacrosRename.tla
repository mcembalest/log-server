---- MODULE EngineMacrosRename ----
\* Models two state-machine races in ~/Code/log/workers/engine.lua + rexcel:
\*   (A) relabel() (engine.lua:407-423) vs rexcel set (rexcel:610-626) vs rex.every(1) (engine.lua:1613-1644):
\*       relabel checks `synced = (read_file() == text)` (409), calls `rewrite(renames)` (410),
\*       calls `rename_files(renames)` (411), then `if synced then text = read_file(); load(text)` (412).
\*       Meanwhile `rexcel set` writes dirs.json (613), models.json (624), and macros (626) without a lock.
\*   (B) rex.on("terminal.program_status_changed") (engine.lua:1597-1599) vs
\*       rex.on("terminal.process_changed") (engine.lua:1605-1607):
\*       Both call `soon(ctx.block_id, 1, ...)` sharing the SAME timer key `ctx.block_id`!
EXTENDS Naturals

CONSTANTS Mode  \* "current" or "fixed"

VARIABLES
  \* On-disk files (two addresses: "a" is an existing cel being renamed to "b" when a sibling splits/closes;
  \* "c" is another cel receiving a new `rexcel set` formula "fNew")
  macrosDisk,      \* {"init", "init+c", "renamed", "renamed+c"}
  modelsHasC,      \* {"none", "at_c", "at_c2"} — models.json entry for the newly set formula
  \* Engine in-memory state
  engineText,      \* last loaded macros snapshot (`text` in engine.lua:157)
  engineRanC,      \* BOOLEAN: did rex.every(1) ever detect and run formula on cel c?
  engineFailedC,   \* BOOLEAN: did agent_start fail closed due to models.json/macros mismatch?
  \* Relabel process (engine.lua:407-423)
  relabelPc,       \* "idle", "checked_synced", "rewrote", "renamed_files", "done"
  relabelSynced,   \* BOOLEAN: value of `synced` at line 409
  \* rexcel set process (rexcel:610-626) setting formula fNew on cel c (which moves c->c2 if renamed!)
  setPc,           \* "idle", "wrote_models", "wrote_macros", "done"
  setAddrRenamed,  \* BOOLEAN: did rename move cel c -> c2?
  \* Timer collision model (engine.lua:1597-1608)
  bgBusy,          \* BOOLEAN: agent idle with background shells running
  pendingTimer,    \* {"none", "settle_or_hold", "settled"}
  settledWhileBg   \* BOOLEAN: settled() ran directly while bgBusy = TRUE!

vars == <<macrosDisk, modelsHasC, engineText, engineRanC, engineFailedC,
          relabelPc, relabelSynced, setPc, setAddrRenamed,
          bgBusy, pendingTimer, settledWhileBg>>

TypeOK ==
  /\ macrosDisk \in {"init", "init+c", "renamed", "renamed+c", "renamed+c_old"}
  /\ modelsHasC \in {"none", "at_c", "at_c2"}
  /\ engineText \in {"init", "init+c", "renamed", "renamed+c", "renamed+c_old"}
  /\ engineRanC \in BOOLEAN
  /\ engineFailedC \in BOOLEAN
  /\ relabelPc \in {"idle", "checked_synced", "rewrote", "renamed_files", "done"}
  /\ relabelSynced \in BOOLEAN
  /\ setPc \in {"idle", "wrote_models", "wrote_macros", "done"}
  /\ setAddrRenamed \in BOOLEAN
  /\ bgBusy \in BOOLEAN
  /\ pendingTimer \in {"none", "settle_or_hold", "settled"}
  /\ settledWhileBg \in BOOLEAN

Init ==
  /\ macrosDisk = "init"
  /\ modelsHasC = "none"
  /\ engineText = "init"
  /\ engineRanC = FALSE
  /\ engineFailedC = FALSE
  /\ relabelPc = "idle"
  /\ relabelSynced = FALSE
  /\ setPc = "idle"
  /\ setAddrRenamed = FALSE
  /\ bgBusy = TRUE
  /\ pendingTimer = "none"
  /\ settledWhileBg = FALSE

\* ---- rexcel set (rexcel:618-626) ----
\* Step 1 (rexcel:624): writes models.json[c] = { formula: fNew, contained: ... }
SetWriteModels ==
  /\ setPc = "idle"
  /\ modelsHasC' = "at_c"
  /\ setPc' = "wrote_models"
  /\ UNCHANGED <<macrosDisk, engineText, engineRanC, engineFailedC,
                 relabelPc, relabelSynced, setAddrRenamed, bgBusy, pendingTimer, settledWhileBg>>

\* Step 2 (rexcel:626 -> set_formula): writes c = fNew into macros (without --block, no cmp/lock)
SetWriteMacros ==
  /\ setPc = "wrote_models"
  /\ macrosDisk' = IF macrosDisk = "init" THEN "init+c"
                   ELSE IF macrosDisk = "renamed" THEN "renamed+c_old"  \* wrote at OLD addr c after rewrite renamed c->c2!
                   ELSE macrosDisk
  /\ setPc' = "done"
  /\ UNCHANGED <<modelsHasC, engineText, engineRanC, engineFailedC,
                 relabelPc, relabelSynced, setAddrRenamed, bgBusy, pendingTimer, settledWhileBg>>

\* ---- engine.lua relabel() (lines 407-423) ----
\* Line 409: local synced = text ~= nil and read_file() == text
RelabelCheckSynced ==
  /\ relabelPc = "idle"
  /\ relabelSynced' = (macrosDisk = engineText)
  /\ relabelPc' = "checked_synced"
  /\ UNCHANGED <<macrosDisk, modelsHasC, engineText, engineRanC, engineFailedC,
                 setPc, setAddrRenamed, bgBusy, pendingTimer, settledWhileBg>>

\* Line 410: rewrite(renames) reads current macros file and renames all addresses (c -> c2)
RelabelRewrite ==
  /\ relabelPc = "checked_synced"
  /\ macrosDisk' = IF macrosDisk = "init" THEN "renamed"
                   ELSE IF macrosDisk = "init+c" THEN "renamed+c"
                   ELSE macrosDisk
  /\ setAddrRenamed' = TRUE
  /\ relabelPc' = "rewrote"
  /\ UNCHANGED <<modelsHasC, engineText, engineRanC, engineFailedC,
                 relabelSynced, setPc, bgBusy, pendingTimer, settledWhileBg>>

\* Line 411: rename_files(renames) renames models.json entries (c -> c2)
RelabelRenameFiles ==
  /\ relabelPc = "rewrote"
  /\ modelsHasC' = IF modelsHasC = "at_c" THEN "at_c2" ELSE modelsHasC
  /\ relabelPc' = "renamed_files"
  /\ UNCHANGED <<macrosDisk, engineText, engineRanC, engineFailedC,
                 relabelSynced, setPc, setAddrRenamed, bgBusy, pendingTimer, settledWhileBg>>

\* Line 412: if synced then text = read_file(); load(text) end
\* BUG in current mode: if rexcel set wrote macros BETWEEN line 409 (synced=TRUE) and line 410/412,
\* relabel overwrites `text` with `renamed+c` without running the newly added formula!
RelabelFinish ==
  /\ relabelPc = "renamed_files"
  /\ IF relabelSynced /\ Mode = "current"
     THEN engineText' = macrosDisk
     ELSE IF relabelSynced /\ Mode = "fixed"
          \* Fixed: only advance engineText if rewrite's input equaled engineText (pass snapshot to rewrite!)
          THEN engineText' = IF macrosDisk = "renamed" THEN "renamed" ELSE engineText
          ELSE UNCHANGED engineText
  /\ relabelPc' = "done"
  /\ UNCHANGED <<macrosDisk, modelsHasC, engineRanC, engineFailedC,
                 relabelSynced, setPc, setAddrRenamed, bgBusy, pendingTimer, settledWhileBg>>

\* ---- engine.lua rex.every(1) (lines 1613-1635) ----
\* Detects `now ~= text`, loads macros, runs changed formula on c / c2 via agent_start (line 967)
EngineTick ==
  /\ macrosDisk # engineText
  /\ engineText' = macrosDisk
  /\ IF macrosDisk \in {"init+c", "renamed+c", "renamed+c_old"} /\ ~engineRanC
     THEN /\ engineRanC' = TRUE
          \* agent_start(t, cmd) checks models.json[t].formula == cmd:
          \* if macros has c (at old addr: "renamed+c_old") while models.json moved to c2 ("at_c2"), FAILS CLOSED!
          /\ engineFailedC' = (macrosDisk = "renamed+c_old" /\ modelsHasC = "at_c2")
     ELSE UNCHANGED <<engineRanC, engineFailedC>>
  /\ UNCHANGED <<macrosDisk, modelsHasC, relabelPc, relabelSynced, setPc, setAddrRenamed,
                 bgBusy, pendingTimer, settledWhileBg>>

\* ---- Timer collision: engine.lua:1597-1608 ----
\* program_status_changed (working -> done) schedules soon(id, 1, settle_or_hold)
StatusDoneSchedule ==
  /\ pendingTimer = "none"
  /\ pendingTimer' = "settle_or_hold"
  /\ UNCHANGED <<macrosDisk, modelsHasC, engineText, engineRanC, engineFailedC,
                 relabelPc, relabelSynced, setPc, setAddrRenamed, bgBusy, settledWhileBg>>

\* process_changed (non-shell -> shell) schedules soon(id, 1, settled) — SAME timer key `ctx.block_id`!
ProcessShellSchedule ==
  /\ pendingTimer = "settle_or_hold"
  /\ pendingTimer' = IF Mode = "current" THEN "settled" ELSE "settle_or_hold"
  /\ UNCHANGED <<macrosDisk, modelsHasC, engineText, engineRanC, engineFailedC,
                 relabelPc, relabelSynced, setPc, setAddrRenamed, bgBusy, settledWhileBg>>

TimerFire ==
  /\ pendingTimer # "none"
  /\ IF pendingTimer = "settled" /\ bgBusy
     THEN settledWhileBg' = TRUE
     ELSE UNCHANGED settledWhileBg
  /\ pendingTimer' = "none"
  /\ UNCHANGED <<macrosDisk, modelsHasC, engineText, engineRanC, engineFailedC,
                 relabelPc, relabelSynced, setPc, setAddrRenamed, bgBusy>>

Next ==
  \/ SetWriteModels
  \/ SetWriteMacros
  \/ RelabelCheckSynced
  \/ RelabelRewrite
  \/ RelabelRenameFiles
  \/ RelabelFinish
  \/ EngineTick
  \/ StatusDoneSchedule
  \/ ProcessShellSchedule
  \/ TimerFire

Spec == Init /\ [][Next]_vars

\* PROMISE 1: If rexcel set wrote macros AND engineText already equals macrosDisk (engine thinks it is synced),
\* the newly set formula MUST have been detected and run (never swallowed silently!).
NoSwallowedFormula ==
  (setPc = "done" /\ relabelPc = "done" /\ engineText = macrosDisk) => engineRanC

\* PROMISE 2: A newly set formula never fails closed in agent_start due to rename splitting models.json and macros.
NoModelsMacrosSplit == ~engineFailedC

\* PROMISE 3: process_changed never clobbers a pending settle_or_hold timer to bypass bg_busy.
NoBgBypass == ~settledWhileBg

====
