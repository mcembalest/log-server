#!/bin/bash
# Run from a clean copy. Keep test state separate from any installed Log.
set -eu
cd "$(dirname "$0")/.."
state=$(mktemp -d)
trap 'rm -rf "$state"' EXIT
export LOG_HOME="$state"
bun run docs:check
bun install --frozen-lockfile --ignore-scripts
(cd web && bun install --frozen-lockfile --ignore-scripts)
bun run check
node --test --test-concurrency=2 artifacts/*.test.ts harness/*.test.ts memory/*.test.ts server/*.test.ts ref/*.test.ts usage/*.test.ts todos/*.test.ts explorer/*.test.ts
bun test workers/runner.test.ts workers/capacity.test.ts scripts/deploy.test.ts
(cd web && bun test src/lib/js-dataflow.test.ts src/components/explorer/sheaf-layout.test.ts)
(cd web && bun run build)
python3 scripts/check-startup.py
