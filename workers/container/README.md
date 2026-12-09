# Contained workers (log-worker)

`rexcel set ADDR '> …'` runs the job's Claude Code inside an Apple `container` (1.7.1,
`~/.local/container/bin/container`), in its own worktree. The cel stays an ordinary Rex block. Built for
BRIEF-contain-workers (Todo: runtime-safety), 17 Nov 2026; the default for every message formula since
BRIEF-contained-default the same night (`--contained` is still accepted and changes nothing).

## Contained by default, and the way out
- **`--uncontained`** is the only way out, and it shows: the formula bar draws the cel's formula as
  `[uncontained] > …` (rexcel set writes `uncontained: true` in that formula's models record; bar.lua reads
  it), and the record has `uncontained: true` and an `uncontained` event (a contained one has `contained { name,
  image, allow }` and a `contained` event). The formula itself, the message its agent gets, is as given. Without `--worktree` such a job runs
  where `--cwd` says, as before; with it, in a worktree it lands itself. `--uncontained` with `--contained` or
  `--allow` is refused.
- **Who needs it:** jobs that use rex, rexcel, the log server, launchd, the Keychain, the user's Google, Scan or the live web
  build (none of them is in the container), or that edit outside one repo.
- **A `--cwd` outside a git repo** (`~/Workers`, say) is **refused**, naming `--uncontained`. Mounting the folder
  instead was the other choice, but a contained job's safety is a worktree its setter reads and lands: a mounted folder
  would take the agent's edits live, with nothing to review or undo, and `~/Workers` holds every job's briefs. A job
  that only writes there is set uncontained, by name, or given a repo.
- **A `--cwd` in ~/Artifacts** (BRIEF-safegit-9): a **data-repo job**, with no worktree and no git dir (see
  Data-repo jobs below). Its `--cwd` must be a subfolder (e.g. ~/Artifacts/Log): the repo's top, which holds its `.git`,
  is refused.
- **Prerequisites missing** (the container CLI, `container system start`, the image, the Keychain item): refused with
  the reason "or add --uncontained if the job needs the Mac". Never a silent fallback to the Mac.
- Shell formulas (`= command`) are unchanged.

## What the container sees
Each one is mounted at its Mac path, so the worktree's `.git` file and the brief's `~/…` path still resolve. HOME is the
Mac's home path, holding only these mounts:

| mount | mode |
|---|---|
| the job's worktree | rw |
| the job's own git dir, `<home>/contained/<id>/git` (the worktree is a checkout of it) | rw |
| the brief (a copy in a folder of its own: a single file can't be mounted); a brief from `~/Workers/briefs` is also in the worktree as `briefs/X`, committed on `job/<id>` by `rexcel set` (BRIEF-safegit-8) | ro |
| `~/.claude/projects/<worktree's folder>` (its transcript) | rw |
| `/scratch` = `<home>/contained/<id>/scratch` | rw |

`ls ~/.log ~/.rexcel ~/Library/Keychains ~/Code/log ~/.ssh ~/.config` all fail inside.

No Mac git that writes a work tree (a checkout, merge, reset, read-tree -u, checkout-index) reaches a tree any of these
rw mounts (or the log shell's) is in: the job's own worktree is checked out once, at set time, before its container
exists, and after that no Mac git uses it or its git dir (BRIEF-safegit-3). `workers/mountlint-check.mjs` runs this
script against a fake container CLI, takes every rw `-v` it passes, and checks each against every Mac git call site
that writes a work tree (BRIEF-safegit-8, -9).
Its network reaches only the Anthropic API (see Network).

## Data-repo jobs
A contained job whose `--cwd` is in ~/Artifacts. Those trees stay writable (log's threads write the user's notes
there), so no Mac git may ever check out, merge or reset into them (a folder swapped for a symlink mid-checkout sends the
files anywhere: the checker of job 20261124-140006-.0 on the old land, which fast-forwarded the real ~/Artifacts). So
these jobs don't land:

| mount | mode |
|---|---|
| its `--cwd` (e.g. ~/Artifacts/Log): the one rw folder of the repo | rw |
| each other top folder of that repo (a symlink or a file at its top: not mounted) | ro |
| the repo's `.git` (by any name the Mac's disk opens as `.git`) | **not mounted** |
| the brief, `~/.claude/projects/<the --cwd's folder>`, `/scratch` | as above |

- **Set:** `rexcel set` hashes every file under the `--cwd` in Node (workers/safegit.mjs `treeHashes`: no symlink
  followed) into `<home>/data-jobs/<id>.json`, a Mac-only file. Its formula tells the agent to edit in place, with no
  git, and end DONE. `workers/contained` asks `jobs.mjs data-mounts` for the mounts just before it starts the container:
  the `--cwd` must still be the folder the set hashed (each folder from the repo's top down the same dev/ino, none a
  symlink), else nothing starts.
- **Commit:** when the job ends DONE (or VERIFIED), events.mjs runs `rexcel land JOB` once its container is gone, which
  for a data-repo job (`landData`) only commits: it hashes the `--cwd` again (twice, the same both times), and makes one
  commit of every regular file added, changed or deleted, with `Job:` and `Todo:` trailers, through stagedGit (each file
  copied O_NOFOLLOW into the Mac-only staging tree, and only if its bytes are the ones hashed). A symlink, a `.git` name
  or a fifo it left is never committed and is named in the record (`landed.left`). Nothing is checked out; the Mac writes
  nothing in the data tree. A job that ended FAILED is not committed: its files stay as written for the user or log to read.
  `rexcel land JOB` redoes the commit if it failed (a folder changing under it refuses, naming it).
- **Revert:** `rexcel revert JOB` reads the commit's paths from the repo (all under the `--cwd`), refuses if any file
  changed since (`--force` puts the old bytes back anyway), writes the old bytes back from inside the job's own
  container (`workers/contained JOB.json --exec node -e …`: the same mounts, so the mount decides, here too), and
  commits that, with the trailers.
- **Artifact versions:** each write is still a new version of its artifact (artifacts.mjs watches the files: "edited
  outside", attributed to the job by its transcript). While the job is open, or done and not committed, artifacts.mjs
  leaves those files' git commits to the job's one commit (jobs.mjs `heldDataDirs`), so the job's edits revert as one.
- A worktree of ~/Artifacts set before -9 is never fast-forwarded: its land is refused (safegit.mjs
  `landTargetWhy`); set the job again.

**Why the job has a git dir of its own:** a container that can write any part of a repo's `.git`
can make the Mac's next git command there run its code or write where it chose (a config line, a hook, a symlinked
reflog or `objects/xx` folder: seven such holes in one night). So no part of any repo's `.git` is mounted, not even
read-only. At `rexcel set` the Mac makes a bare repo for the job by fetching the repo's HEAD sha into an empty one (no
hardlinks or alternates), with `job/<id>`, the repo's main branch and any `job/…` branch the brief names (to
cherry-pick), and checks the worktree out of it. The container writes that git dir freely; the Mac never runs git in
it, reads only its branch's ref file and (by the pack protocol, through a shim of its own) its objects, and lands from
a clean repo. The audit of every writable path is in `workers/safegit.mjs`. An unlanded job's branch moves into the repo
when `rexcel tidy` removes its worktree (7 days after it ended), as it stayed there before.

## Design points
- **Image:** `log-worker` (`Containerfile`, `build.sh`). It is node:22-trixie-slim (Node 22, as on the Mac) plus git,
  jq, ripgrep, python3, make and the like, and Claude Code from its native installer **pinned at 2.1.332** (the Mac's
  version), with `DISABLE_AUTOUPDATER`. It also holds Go 1.27.4 (linux/arm64, sha256-pinned, `GOTOOLCHAIN=local`, caches
  under /tmp); to bump it, change `GO_VERSION` and `GO_SHA256` together in the Containerfile. It also holds Debian trixie's `chromium-headless-shell` 156.0.8078.114 (+ emoji and DejaVu fonts, all pinned; `CHROME_BIN`, for a headless Chrome run with `--no-sandbox`); to bump it, change the three `=version` pins in the Containerfile's Chromium RUN (`apt-cache policy` in node:22-trixie-slim lists them). Repo images layer on it (`FROM log-worker`). `build.sh` then stops and deletes the
  builder VM (`builder delete` alone leaves it running, ~2 GB).
- **Entrypoint** (`entry.sh`, as root in the VM): it makes the HOME stub writable and writes Claude's settings and
  `~/.claude.json`: onboarding done, the worktree trusted, the auto-mode offers dismissed, Code Mode's two caveats
  (`codeModeCaveatsAcceptedV1`, `codeModeAutoModeCaveatAcceptedV1`) accepted, so the agent starts in Code Mode
  (`workers/contained` passes `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) with no consent dialog. It then drops to the Mac's
  uid/gid (`setpriv`), so files in the worktree stay the user's.
- **Permission mode: auto.** The container is the boundary. Egress is now limited to the Anthropic API (see Network),
  but that one host still carries the agent's own traffic, so auto mode's classifier stays as a second layer. Bypass
  mode would be the next step to consider; it isn't taken here.
- **Rex integration:** the wrapper `workers/contained` execs the container CLI under the name `claude-contained`.
  engine.lua counts that argv0 as the agent, and `ps` still shows `--model`. The container's TTY is the cel's, so Rex
  sees Claude's own status (`app claude-code`, idle/working/blocked) and bell, and the engine types into it as usual.
  This was checked in a scratch session: a contained formula was started, recognised and given its message. Rex's
  SessionStart hook can't run inside (no rex, no socket), so the image's own SessionStart hook prints `REX_BLOCK=…`.
  That puts the block in the transcript, where `transcriptResult` matches it, so DONE:/FAILED: settle the record as for
  any agent job.
- **Job trailer:** the repo's prepare-commit-msg hook runs the Mac's node, which isn't reachable from inside. The image
  sets `core.hooksPath` to its own hook, which runs `trailer.mjs` (the same file jobs.mjs imports, `withJobTrailer`)
  with `LOG_JOB`. `Job:` then `Todo:` end each commit.
- **Landing:** rexcel isn't in the container, so a builder ends with `DONE: <commit>` (a checker, one that reads a cel with `-b` or asks for VERIFIED:, ends with `VERIFIED: <tip>` or `FAILED: <why>`) and **whoever set it runs
  `rexcel land <id>`** (the formula says so). `rexcel land` itself is unchanged; it also removes the container first.
- **Credential:** `CLAUDE_CODE_OAUTH_TOKEN`. The wrapper reads it inline from the Keychain item **`log-worker-claude`**
  and passes it by name (`-e NAME`, inherited, so it never appears in an argv). It is never written to the Mac's disk or
  printed, and it is the only secret in the container's environment. entry.sh also writes it to the container's own
  `~/.claude/.credentials.json` (VM disk, mode 600, gone with the container) so a nested `claude -p` logs in: Claude
  Code drops the variable from its tools' environment, and the agent could already read it from its parent's. The token is a long-lived one that **The user** creates once:
  ```
  claude setup-token
  security add-generic-password -U -s log-worker-claude -a "$USER" -w     # paste the token at its prompt
  ```
  Why not the Mac's own Claude Code login: that one is the user's live session, and its access token expires in hours and
  is refreshed under it. It would also put the user's own session token in every container. A separate setup-token can be
  revoked on its own. `rexcel set` (a contained job) refuses without the item (it looks it up and never reads it) and prints
  these two lines.
- **Network** (BRIEF-contain-network, 17 Nov 2026): a contained job reaches **only `api.anthropic.com:443`**, plus any
  host its setter allowed (`rexcel set --allow HOST`). Nothing else, and nothing on the Mac.
  - **How:** an allow-list proxy and a firewall, both **inside the job's own container**. `entry.sh` (root, with
    `--cap-add CAP_NET_ADMIN`) loads an nftables output policy, then starts `egress.mjs` as the image's user `logproxy`
    (uid 990), then drops to the Mac's uid with **no capabilities** (inheritable, bounding) and `no_new_privs`. The
    rules: loopback is open; `logproxy` may reach TCP 443 of public addresses and port 53 of the resolver; everything
    else is rejected (TCP reset, ICMP admin-prohibited), so it fails at once instead of timing out. The proxy listens
    on 127.0.0.1:3128 and tunnels `CONNECT host:443` only for host names on `LOG_ALLOW` (exact, or `.domain` for
    subdomains). There's no TLS interception and no plain-HTTP forwarding. It refuses IP literals and names that
    resolve to private addresses. `HTTPS_PROXY`/`HTTP_PROXY` point Claude Code, git, curl and npm at it. If the firewall
    or the proxy fails, `entry.sh` exits and no agent runs (fail closed).
  - **Why this way:** it needs no sudo, no pf, nothing installed on the Mac (nftables and the proxy are in the image),
    and **no second container or network**. The proxy lives and dies with the job's container, so on close, on land
    and in `rexcel tidy` it goes with what already goes (`removeContainer`, `tidyContainers`, unchanged). The
    alternatives: Apple container 1.7.1's network options are `--internal` (host-only) and a subnet. `--internal`
    cuts the internet but **keeps the Mac**, so it would still need a proxy container on two networks, and the Mac
    reachable from the worker would still need blocking. pf needs sudo and is Mac-wide. The agent can't undo this
    firewall: it has no CAP_NET_ADMIN and can't gain it (no_new_privs, empty bounding set). It can't signal or ptrace
    the proxy either (another uid).
  - **What Claude Code needs, found out:** with the proxy logging every decision, a real contained haiku job
    made 9 tunnels, all to `api.anthropic.com`. That covered messages and auto mode's
    classifier, with the OAuth token from `setup-token`, which needs no refresh endpoint. It also tried
    `downloads.claude.ai` (update check), `github.com` and `raw.githubusercontent.com` (plugin marketplace), and
    `http-intake.logs.us5.datadoghq.com` (telemetry). All were refused, and the job still ran to DONE in auto mode. So
    the list is `api.anthropic.com` alone; telemetry stays refused (it's an outbound channel too).
  - **The Mac:** the gateway (192.168.64.1/192.168.65.1, the job network's) is a private address, so it's rejected
    for everyone, `logproxy` included. Mac services, as of 17 Nov: log (node, 4747) and the playground (4870) listen
    on **127.0.0.1** only, so they were never reachable from a container. On 0.0.0.0/`*`: `rapportd` (TCP 49152,
    macOS), `rex` (UDP 49544, 61660), `replicator` (UDP 54206) and mDNS. ssh (22) depends on Remote Login. All are
    unreachable now, whatever they bind. vsock (the VM's channel to the host, which netfilter doesn't see): every
    connect from the agent to CIDs 0–2 (ports 1–4199 and a few more) is reset. Nothing listens there for it.
  - **DNS:** the agent can't resolve anything. Its UDP/TCP 53 is rejected, `getent hosts example.com` fails, so DNS
    isn't a leak channel. Only `logproxy` resolves, and only names already on the allow-list (it checks before
    looking up).
  - **The log:** `/scratch/egress.log` (`<home>/contained/<id>/scratch/egress.log` on the Mac), one line per allow or
    deny, kept until `rexcel tidy` removes the closed job's scratch.
  - **--allow HOST** (repeatable; refused with `--uncontained`): kept in the record (`contained.allow`), named in the formula
    and the "contained" event, and passed as `LOG_ALLOW`. HTTPS on 443 only. A host that needs another port, plain
    HTTP or ssh (`git@github.com`) isn't served; use HTTPS remotes.
  - **What remains:** the allowed hosts themselves. The agent can still send what it sees to `api.anthropic.com`,
    e.g. under another account's key, since the proxy doesn't look inside TLS. Auto mode is the layer for that.
- **Lifecycle:** containers run `--rm` with the name `log-<id>` and labels `log.job=<id>` and `log.home=<home>`.
  - When the job's record closes (DONE:, FAILED:, removed by `rexcel rm`, replaced, closed), events.mjs (`unContain`)
    removes the container and network 10 s later. The cel keeps the screen it showed. `rexcel land` removes them too.
  - `rexcel tidy` (jobs.mjs `tidyContainers`) removes every container and network of its home whose job is closed or
    gone, and closed jobs' scratch folders. Containers of open jobs, and of other homes, stay.
  - Closing a cel's terminal kills the container CLI but **not the container** (seen with a stand-in). The record
    closes "closed", so the two steps above still remove it.
  - After a reboot: `workers/contained` (and `rexcel set`, for a contained job) run `container system start
    --disable-kernel-install` when `container system status` says it is down. That is on demand, at the moment a
    contained agent starts, so no periodic guard is needed.
- **What stays native:** jobs that need rex, rexcel, launchd, the Keychain, Scan or the user's Google can't see them in the
  container. They are set `--uncontained` (above). So is anything that edits outside one repo's worktree.

## Tests
The isolation and egress findings above came from the contained bench, removed with the rest of the benches
(BRIEF-bench-delete); a change to the mounts or the firewall is checked by hand in the job that makes it. The mount lint stays: `node workers/mountlint-check.mjs live` on the Mac (or
`fixture DIR` with `HOME=DIR/home`).

- **Land check:** `rexcel land` runs main's `package.json` `land-check` (`tsc -p .` here) inside the job's container
  before it lands. TypeScript 7 is a native binary, so the container needs `@typescript/typescript-linux-arm64` in
  ~/Code/log/node_modules (an optionalDependency pinned like typescript; bun skips it on the Mac, so after a fresh
  `bun install` run `bun install --os=linux --cpu=arm64` once and remove any other platforms' binaries it adds).
