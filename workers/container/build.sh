#!/bin/bash
# Build the log-worker image (Containerfile, this folder as context), then delete the builder VM `container build`
# leaves running (~1.4 GB). Repo-specific images: FROM log-worker in their own Containerfile.
#   workers/container/build.sh [--build-arg CLAUDE_VERSION=x.y.z ...]
set -eu
D=$(cd "$(dirname "$0")" && pwd)
C=${CONTAINER:-$HOME/.local/container/bin/container}
"$C" system status > /dev/null 2>&1 || "$C" system start --disable-kernel-install
tag=log-worker file=Containerfile
# BRIEF-safegit-10: the build context is a mount source too: from the fixed list (workers/mountlist.mjs, kind build:
# ~/Code/log/workers/container, read-only to every container), checked by realpath now. A build.sh run from a job's
# worktree (container-writable) is refused.
NODE=${NODE:-$(command -v node || echo "$HOME/.local/share/pi-node/current/bin/node")}
"$NODE" "$D/../mountlist.mjs" check build ro "$D" || { echo "build.sh: $D is not the fixed build context (~/Code/log/workers/container)" >&2; exit 1; }
s=0; "$C" build -t "$tag" -f "$D/$file" "$@" "$D" || s=$?
"$C" builder stop > /dev/null 2>&1; "$C" builder delete > /dev/null 2>&1 || true # delete alone leaves it running
exit $s
