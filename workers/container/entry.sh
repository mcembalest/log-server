#!/bin/bash
# log-worker's entrypoint (runs as root in the container's VM): makes the job's HOME, the Mac's home path holding only
# its mounts, writable for the job's user, writes Claude Code's settings and config there (onboarding done, the working
# folder trusted, Code Mode's two caveats accepted, Rex's block in its SessionStart context so log's watcher finds the
# transcript), then runs the command as LOG_UID:LOG_GID (the Mac user, so files in the mounted worktree and .git stay
# theirs). Code Mode (BRIEF-codemode-default): workers/contained passes CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1; with both
# codeMode*Accepted* keys true here, Claude Code starts in Code Mode with no consent dialog for a formula to answer.
#   entry.sh COMMAND [ARGS...]   with HOME, LOG_UID, LOG_GID (and REX_BLOCK, REX_SESSION, LOG_JOB) in the environment
set -eu
uid=${LOG_UID:-1000} gid=${LOG_GID:-1000}
: "${HOME:=/home/job}"
mkdir -p "$HOME/.claude"
# Only the folders this script made, never into a mount (the worktree, .git, the transcripts folder).
chown "$uid:$gid" "$HOME" "$HOME/.claude"
[ -d "$HOME/.claude/projects" ] && chown "$uid:$gid" "$HOME/.claude/projects"
cwd=$PWD
# REX_BLOCK in the session's context: the Mac's Rex hook can't run here (no rex, no socket).
hook='printf "You are running in a Rex terminal, contained (Apple container, log-worker). REX_SESSION=%s REX_BLOCK=%s LOG_JOB=%s\n" "$REX_SESSION" "$REX_BLOCK" "$LOG_JOB"'
jq -n --arg hook "$hook" '{
  permissions: { defaultMode: "auto" },
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: $hook, timeout: 5 }] }] }
}' > "$HOME/.claude/settings.json"
jq -n --arg d "$cwd" '{ hasCompletedOnboarding: true, autoUpdates: false,
  hasResetAutoModeOptInForDefaultOffer: true, hasSeenAutoDefaultNotice: true, hasSeenAutoModeOutsideReadPrompt: true,
  autoModeEnvSetup: { dismissed: true },
  codeModeCaveatsAcceptedV1: true, codeModeAutoModeCaveatAcceptedV1: true,
  projects: { ($d): { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }' > "$HOME/.claude.json"
chown "$uid:$gid" "$HOME/.claude/settings.json" "$HOME/.claude.json"
# A nested `claude -p` (an experiment calling a model) gets no CLAUDE_CODE_OAUTH_TOKEN: Claude Code drops it from its
# tools' environment. So the same token also goes in this container's own ~/.claude/.credentials.json, in the VM's disk
# (not a mount: gone with the container), readable by the job's user only. No new exposure: the agent could already read
# it from its parent's environment (/proc/PID/environ, checked 12-03).
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  (umask 077; jq -n '{ claudeAiOauth: { accessToken: env.CLAUDE_CODE_OAUTH_TOKEN, refreshToken: null, expiresAt: 4102444800000, scopes: ["user:inference"], subscriptionType: null } }' > "$HOME/.claude/.credentials.json")
  chown "$uid:$gid" "$HOME/.claude/.credentials.json"
fi
[ -d /scratch ] && export TMPDIR=/scratch

# The network (README §Network): only the egress proxy (egress.mjs, as user logproxy) goes out, to port 443 of public
# addresses and to the resolver's port 53; everyone else gets loopback only, so the agent's way out is the proxy, which
# tunnels to allow-listed host names (LOG_ALLOW). Anything else, the Mac at the gateway included, is rejected at once.
# Fail closed: no firewall or no proxy, no agent. The agent then runs with no capabilities and no_new_privs, so it can't
# change the rules or become logproxy.
puid=$(id -u logproxy)
[ "$uid" != "$puid" ] && [ "$uid" != 0 ] || { echo "entry: LOG_UID $uid is not allowed" >&2; exit 1; }
ns=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { print $2; exit }' /etc/resolv.conf)
[ -n "$ns" ] || { echo "entry: no IPv4 nameserver in /etc/resolv.conf" >&2; exit 1; }
nft -f - << RULES || { echo "entry: firewall failed: no network for this container" >&2; exit 1; }
flush ruleset
table inet contained {
  chain out {
    type filter hook output priority 0; policy drop;
    oif "lo" accept
    ct state established,related accept
    meta skuid $puid ip daddr $ns meta l4proto { tcp, udp } th dport 53 accept
    meta skuid $puid ip daddr != { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } tcp dport 443 accept
    meta l4proto tcp reject with tcp reset
    reject with icmpx admin-prohibited
  }
}
RULES
drop=(--clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs)
elog=/run/egress.log
[ -d /scratch ] && elog=/scratch/egress.log
: > "$elog" && chmod 666 "$elog"
env -u CLAUDE_CODE_OAUTH_TOKEN LOG_EGRESS_LOG=$elog setpriv --reuid="$puid" --regid="$puid" "${drop[@]}" -- node /opt/log-worker/egress.mjs < /dev/null > /dev/null 2>&1 &
for _ in $(seq 50); do (: < /dev/tcp/127.0.0.1/3128) 2> /dev/null && break; sleep 0.1; done
(: < /dev/tcp/127.0.0.1/3128) 2> /dev/null || { echo "entry: the egress proxy didn't start" >&2; exit 1; }
p=http://127.0.0.1:3128
export HTTPS_PROXY=$p HTTP_PROXY=$p https_proxy=$p http_proxy=$p NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
exec setpriv --reuid="$uid" --regid="$gid" "${drop[@]}" -- "$@"
