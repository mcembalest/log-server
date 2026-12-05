#!/bin/bash
# The live web build (it ships committed code only): a worktree of SHA (optional, a full commit sha; HEAD by default),
# build, check the asset count, rsync into web/dist and web/dist-runtime, remove the worktree.
set -eu
export PATH="$HOME/.bun/bin:$PATH" # bun isn't on launchd's PATH
R=$(cd "$(dirname "$0")/.." && pwd -P)
# Every git here hardened (BRIEF-safegit-3, workers/safegit.mjs HARD_FLAGS): no fsmonitor, hook, external diff, pager,
# attributes file (or system one), system config or submodule recursion.
sgit() { GIT_ATTR_NOSYSTEM=1 GIT_CONFIG_NOSYSTEM=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= -c core.pager=cat -c submodule.recurse=false -c core.attributesFile=/dev/null -c diff.ignoreSubmodules=all -c protocol.file.allow=never -c core.sshCommand=false -c log.showSignature=false "$@"; }
SHA=${1:-HEAD}
[[ $SHA == HEAD || $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "web-build: $SHA is not a commit sha" >&2; exit 2; }
W=$(mktemp -d /private/tmp/logweb.XXXXXX)
trap 'sgit -C "$R" worktree remove --force "$W" > /dev/null 2>&1 || rm -rf "$W"' EXIT
sgit -C "$R" worktree add --detach "$W/t" "$SHA" > /dev/null
cd "$W/t/web"
ln -s "$R/web/node_modules" node_modules
bun run build
n=$(ls dist/assets 2> /dev/null | wc -l | tr -d ' ')
[ "$n" -ge 5 ] || { echo "web-build: only $n assets in dist/assets; not shipping" >&2; exit 1; }
[ -d dist-runtime ] || { echo "web-build: no dist-runtime; not shipping" >&2; exit 1; }
rsync -a --delete dist/ "$R/web/dist/"
rsync -a --delete dist-runtime/ "$R/web/dist-runtime/"
echo "web-build: $n assets shipped from $(sgit -C "$R" rev-parse --short "$SHA")"
