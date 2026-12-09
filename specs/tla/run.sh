#!/bin/bash
# The Workers TLA+ models: when everystate is installed (/opt/homebrew/bin/everystate on the Mac, or $EVERYSTATE),
# model-check every spec in specs/tla/: the fixed models must pass, the buggy ones must reproduce their counterexample.
# Elsewhere it says so and exits 0. (JobConform's two configs are checked by hand, not here.)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)

ES=${EVERYSTATE:-/opt/homebrew/bin/everystate}
if [ -x "$ES" ]; then
  echo "=== everystate TLA+ model checks ==="
  S=$HERE
  fails=0
  expect() { # expect NAME WANT_EXIT SPEC CFG
    local name=$1 want=$2 spec=$3 cfg=$4 rc=0
    "$ES" -json -config "$S/$cfg" "$S/$spec" >/dev/null 2>&1 || rc=$?
    if [ "$rc" = "$want" ]; then
      echo "ok   $name (exit=$rc)"
    else
      echo "FAIL $name (got exit=$rc, want $want)"
      fails=$((fails + 1))
    fi
  }
  # Fixed models must pass (exit 0)
  expect "LandLock fixed" 0 LandLock.tla LandLock_DataFixed.cfg
  expect "RecordRace fixed" 0 RecordRace.tla RecordRace_Fixed.cfg
  expect "EngineMacrosRename fixed" 0 EngineMacrosRename.tla EngineMacrosRename_Fixed.cfg
  expect "JobResidue fixed" 0 JobResidue.tla JobResidue_AllFixed.cfg
  expect "BuilderCheckerLease fixed" 0 BuilderCheckerLease.tla BuilderCheckerLease_Fixed.cfg
  expect "TodoLifecycle" 0 TodoLifecycle.tla TodoLifecycle.cfg
  # Buggy models must reproduce their counterexamples (12=invariant, 13=liveness)
  expect "LandLock bug (withDataLock ENOENT)" 12 LandLock.tla LandLock_DataNoStale.cfg
  expect "LandLock bug (withLock stale break)" 12 LandLock.tla LandLock_WorktreeStale.cfg
  expect "RecordRace bug (joinNow wipes landed)" 12 RecordRace.tla RecordRace_Done.cfg
  expect "RecordRace bug (cleanup pulls wt under land)" 12 RecordRace.tla RecordRace_Failed.cfg
  expect "EngineMacrosRename bug (relabel swallows formula)" 12 EngineMacrosRename.tla EngineMacrosRename_Swallow.cfg
  expect "EngineMacrosRename bug (models/macros split)" 12 EngineMacrosRename.tla EngineMacrosRename_Split.cfg
  expect "JobResidue bug (standing checker removed leak)" 13 JobResidue.tla JobResidue_StandingNoRestart.cfg
  expect "JobResidue bug (mbox checker leak)" 13 JobResidue.tla JobResidue_MboxNoRestart.cfg
  expect "JobResidue bug (unContain lost on restart)" 13 JobResidue.tla JobResidue_BuilderRestart.cfg
  expect "BuilderCheckerLease open bug (todoGuard TOCTOU)" 12 BuilderCheckerLease.tla BuilderCheckerLease_TodoGuard.cfg
  expect "BuilderCheckerLease open bug (queued never expires)" 13 BuilderCheckerLease.tla BuilderCheckerLease_Queued.cfg
  # Trace check: every todo's recorded history in log.sqlite is a behaviour of TodoLifecycle (todo-trace.ts).
  BUN=${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}
  if [ -f "${LOG_DB:-$HOME/.log/log.sqlite}" ] && [ -x "$BUN" ]; then
    if out=$("$BUN" "$S/todo-trace.ts" 2>&1); then echo "ok   TodoLifecycle trace: ${out#todo trace check: }" | head -1
    else echo "FAIL TodoLifecycle trace:"; echo "$out" | head -12; fails=$((fails + 1)); fi
  fi
  [ "$fails" -eq 0 ] || exit 1
  echo "PASS (everystate 17/17, todo trace)"
else
  echo "skip everystate (not installed at $ES)"
fi
