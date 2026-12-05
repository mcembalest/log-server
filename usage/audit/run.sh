#!/bin/sh
# Rerun the cost audit (analysis/cost-audit.md): every check, then the PASS/FAIL lines. Read-only.
cd "$(dirname "$0")/../.." || exit 1
out=$(mktemp)
for f in usage/audit/[1-6]-*.mjs; do
	echo "== $f"; node "$f"; echo
done | tee "$out"
echo "== summary"; grep -E '^(PASS|FAIL|SKIP)' "$out"; rm -f "$out"
