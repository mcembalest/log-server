// Containers, a job's residue, browsers it started, job-end cleanup, tidy, the Job trailer and /api/why (see the head of jobs-store.mjs).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { sessionsSince } from "../claudecode.mjs";
import { homedir } from "node:os";
import { logHome, PLACES, placePath } from "../places.mjs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withJobTrailer } from "./container/trailer.mjs";
import { dataRootOf, drop, fetchShas, fresh, git as sgit, jobRef, mainBranch, refSha, rmJobDir, worktreeDirty } from "./safegit.mjs";
import { DAY, containerOf, ctr, dirtyWorktree, git, isRunning, listJson, listJsonOrNull, realOr, runningContainers, runningOf, scratchOf, short, tilde, untrustWorktree, withLock } from "./jobs-shared.mjs";
import { OK, TODO_SET_MS, isChecker, openStore } from "./jobs-store.mjs";
import { transcriptResult } from "./jobs-usage.mjs";

// Whether a record's container may be running: listed running, or the listing failed (unknown counts as running).
export const mayRun = (j, running) => !!j.contained && (!running || running.has(containerOf(j)) || running.has(j.id));

// ---- Residue: what a job leaves, and who holds it (BRIEF-cruft-jobend) ----
// A job's residue: its container and network (containerOf), its scratch folder (scratchOf: <home>/contained/<id>, which
// holds a contained job's own git dir), its worktree, its branch, and the browsers it started. A record that continues
// another (continues: <old id>, written when the engine's rename made a new record for the same agent; events.mjs)
// carries the old one's container, scratch and worktree, so its residue is the old one's too.
// Nothing removes a residue that an open record holds (heldBy): one whose lineage (it, what it continues, and so on)
// is the residue's job, or that names the same scratch, worktree, git dir or container. A closed record's residue is
// free only when no open record holds it; "no record" or "a record closed removed" alone never frees anything.
const lineage = (store, j) => {
	const ids = [j.id];
	for (let k = j, i = 0; k?.continues && i < 50; i++) {
		ids.push(k.continues);
		k = store.read(k.continues);
	}
	return ids;
};
export const residueOf = (job, home = logHome()) => ({
	id: job.id,
	scratch: scratchOf(job, home),
	worktree: job.worktree,
	gitDir: job.gitDir,
	container: job.contained ? containerOf(job) : undefined, // an uncontained job has none (and ids 1.0 and 1.0+ share a name)
});
export const heldBy = (store, res, home = logHome()) => {
	const same = (a, b) => !!a && !!b && realOr(a) === realOr(b);
	return store
		.open()
		.find((j) => (res.id && lineage(store, j).includes(res.id)) || same(res.scratch, scratchOf(j, home)) || same(res.worktree, j.worktree) || (!!res.worktree && !!j.cwd && (same(res.worktree, j.cwd) || realOr(j.cwd).startsWith(`${realOr(res.worktree)}/`))) || same(res.gitDir, j.gitDir) || (!!res.container && !!j.contained && containerOf(j) === res.container));
};

// ---- Browsers a job started ----
// A browser process is the job's when its profile folder (--user-data-dir) is under the job's worktree or scratch, or
// when it descends from the job's agent (agentPid, when the record has one); a browser's helpers (its descendants) go
// with it. A contained job's browsers run in its container and die with it: nothing is looked for on the Mac.
// start: when the process started (ms; lstart, read in the C locale), so a recorded pid can be told from a reused one.
const psList = () => {
	const r = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,lstart=,command="], { encoding: "utf8", timeout: 10_000, env: { ...process.env, LC_ALL: "C", LANG: "C" } });
	if (r.status !== 0) return [];
	return (r.stdout ?? "")
		.split("\n")
		.map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/))
		.filter(Boolean)
		.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: Date.parse(m[3].replace(/\s+/g, " ")) || undefined, cmd: m[4] }));
};
// Whether pid (in procs) is still the job's agent and not a process that got its pid after it ended: it started no
// later than the record's last run (lstart has 1 s steps, hence the second's grace), or its command is Claude Code.
const CLAUDE = /(?:^|\/)claude(?:\s|$)|@anthropic-ai\/claude-code|\/claude-code\//;
export const stillAgent = (job, procs) => {
	const p = procs.find((q) => q.pid === job.agentPid);
	if (!p) return false;
	if (CLAUDE.test(p.cmd)) return true;
	const runStart = job.runs?.at(-1)?.start ?? job.start;
	return Number.isFinite(p.start) && Number.isFinite(runStart) && p.start <= runStart + 1000;
};
const PROFILE = /--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/;
// A browser's process: one given a profile folder or a debugging port, or a Chrome/Chromium/Firefox/WebKit binary. Only
// these are taken among the agent's descendants (never its shells, MCP servers or anything else it runs).
const BROWSER = /--user-data-dir|--remote-debugging-(?:port|pipe)|(?:^|\/)(?:Google Chrome(?: for Testing)?|Chromium|chrome|chromium(?:-browser)?|chrome-headless-shell|headless_shell|firefox|Firefox|MiniBrowser|pw_run\.sh)(?:\s|$)|\.app\/Contents\/MacOS\/(?:Google Chrome|Chromium|Firefox|Microsoft Edge)/;
export const jobBrowsers = (job, home = logHome(), procs = psList()) => {
	const roots = [job.worktree, scratchOf(job, home)].filter(Boolean).map((p) => realOr(resolve(p)));
	const under = (p) => roots.some((r) => p === r || p.startsWith(`${r}/`));
	const kids = new Map();
	for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
	const hit = new Set();
	for (const p of procs) {
		const m = p.cmd.match(PROFILE);
		if (m && under(realOr(resolve(m[1] ?? m[2] ?? m[3])))) hit.add(p.pid);
	}
	// Browsers among the agent's descendants (agentPid: events.mjs records the cel's foreground agent's pid), only while
	// that pid is still the agent (cleanupJob also runs at a land, maybe days on, when the pid may be another's).
	if (Number.isInteger(job.agentPid) && job.agentPid > 1 && stillAgent(job, procs)) {
		const seen = new Set();
		const down = (pid) => {
			for (const k of kids.get(pid) ?? [])
				if (!seen.has(k.pid)) {
					seen.add(k.pid);
					if (BROWSER.test(k.cmd)) hit.add(k.pid);
					else down(k.pid);
				}
		};
		down(job.agentPid);
	}
	// A browser's helpers (renderers, GPU) go with it.
	const out = new Set(hit);
	const walk = (pid) => {
		for (const k of kids.get(pid) ?? []) if (!out.has(k.pid) && k.pid !== process.pid) out.add(k.pid), walk(k.pid);
	};
	for (const s of hit) walk(s);
	out.delete(process.pid);
	return [...out];
};
const killAll = (pids) => {
	const killed = [];
	for (const pid of pids)
		try {
			process.kill(pid, "SIGTERM");
			killed.push(pid);
		} catch {}
	return killed;
};

// ---- Job-end cleanup (BRIEF-cruft-jobend) ----
// "When a job lands or fails, Workers removes that job's own residue (worktree, container, network, scratch, browsers
// it started); never another job's." (decisions.md, 25 Nov). cleanupJob runs when a record closes (events.mjs finish,
// after its grace; `rexcel stop`, after the keys) and after a land:
//   landed: everything (landJob removes the worktree, git dir and branch; this the container, network, scratch);
//   a checker's verdict (VERIFIED or FAILED): everything; it never lands (its branch holds only its brief commit);
//   DONE, not landed yet: the container, network and scratch but its git dir; the worktree and git dir wait for the land;
//   any other close (FAILED, stopped, removed, ended, lease expired, ...): the container, network and scratch at once,
//   then the worktree and git dir, its branch first kept in the repo as tidyOwn keeps it (refs/heads/job/<id>, fetched
//   by sha through a clean repo, when not merged), so `rexcel land <id>` still lands a FAILED job's good commits
//   (cleaned.branchInRepo: landJob lands from the repo's branch, no worktree). A worktree with uncommitted changes stays.
// Nothing is touched while an open record holds the residue (heldBy), nor while the record is open, nor for a record
// closed "removed", "replaced" or "lease expired" while its agent may live (agentMayLive). A record continuing another that kept
// residue of its own takes the other's after its own. Every removal goes
// through rmJobDir, ctr rm and network rm; no git runs over a tree a container writes. One "cleaned" event says what
// went, what stayed and why; the record keeps cleaned { at, gone, stayed, branchInRepo }.
export const cleanupJob = (store, job, { at = Date.now(), home = logHome(), procs } = {}) => {
	const rec = store.read(job.id) ?? job;
	if (!rec.closed) return { skipped: `job ${rec.id} is open` };
	const gone = [];
	const stayed = [];
	const note = () => {
		const fresh = store.read(rec.id) ?? rec;
		const text = [gone.length && `gone: ${gone.join(", ")}`, stayed.length && `stayed: ${stayed.join("; ")}`].filter(Boolean).join(" · ") || "nothing left";
		fresh.cleaned = { ...(fresh.cleaned ?? {}), at, gone: [...(fresh.cleaned?.gone ?? []), ...gone], stayed, ...(rec.cleaned?.branchInRepo && { branchInRepo: true }), ...(rec.gitDirWas && { gitDirWas: rec.gitDirWas }) };
		if (rec.cleaned?.worktreeGone) fresh.cleaned.worktreeGone = true;
		if (rec.gitDirWas) {
			fresh.gitDirWas = rec.gitDirWas;
			delete fresh.gitDir;
		}
		fresh.events = [...(fresh.events ?? []), { at, kind: "cleaned", text }];
		store.write(fresh);
		return { gone, stayed, text };
	};
	const held = heldBy(store, residueOf(rec, home), home);
	if (held) {
		stayed.push(`everything: open job ${held.id} in cel(${held.addr}) holds it${held.continues ? ` (it continues ${held.continues})` : ""}`);
		return note();
	}
	// Closed "removed" (its formula left the macros file), "replaced" (rexcel set --replace; the same formula's new record
	// may run on in the same agent) or "lease expired" (the agent stuck, maybe still alive in its cel): the watcher closed
	// it without its agent ending. While that agent may live, nothing goes (class 1: never "not running" read from an
	// absence); the record continuing it holds it, or rexcel tidy takes it TIDY_AFTER after the close, and then only once
	// its container has stopped or, uncontained, its agent's pid has gone (agentPidLives).
	// 25 Nov 08:04: a renamed cel's new record hadn't claimed it yet, its agent still working in there.
	// BRIEF-workers-tla-locks-cleanup 3b: but not a checker closed "removed" after its verdict settled (VERIFIED or FAILED,
	// its run ended): its formula was taken away on purpose, and its idle container would otherwise stay for good.
	const checker = isCheckerRecord(rec);
	if (["removed", "replaced", "lease expired"].includes(rec.closedBy) && !settledCheckerRemoved(rec, checker)) {
		const why = agentMayLive(rec);
		if (why) {
			stayed.push(`everything: closed ${rec.closedBy} but ${why}`);
			return note();
		}
	}
	const ok = OK.has(rec.outcome) || OK.has(rec.closedBy);
	const all = !!rec.landed || checker;
	const keepGit = !all && ok && !!rec.gitDir; // DONE, unlanded: its git dir holds the branch to land
	// Browsers first (they write the profile folder in its worktree or scratch).
	if (rec.contained) stayed.push("browsers: none looked for (they ran in its container and went with it)");
	else {
		// Its agent's descendants only while no open record has its cel (a replacing job's agent may be the same process).
		const shared = !!rec.block && store.open().some((j) => j.block === rec.block);
		const pids = jobBrowsers(shared ? { ...rec, agentPid: undefined } : rec, home, procs);
		const k = killAll(pids);
		if (k.length) gone.push(`browser process${k.length === 1 ? "" : "es"} ${k.join(" ")}`);
	}
	// Its container and network: only its own name, and only if they are there.
	if (rec.contained) {
		const name = containerOf(rec);
		const c = ctr(["rm", "-f", name]);
		const n = ctr(["network", "rm", name]);
		if (c.ok) gone.push(`container ${name}`);
		if (n.ok) gone.push(`network ${name}`);
	}
	// Its worktree and git dir (FAILED and the like, a checker; a landed job's went with the land).
	const wtGoes = !rec.landed && !!rec.worktree && !ok && !rec.data;
	const ckGoes = !rec.landed && !!rec.worktree && checker && ok;
	// BRIEF-workers-tla-locks-cleanup 2b: under the repo's landing lock (withLock), so a `rexcel land` of this job never
	// has its worktree or git dir taken mid-rebase; landed while this waited, they are the land's (gone with it).
	const underLock = (fn) => {
		if (!rec.repo || !existsSync(rec.repo)) return fn(); // no repo, no land of it
		const r = withLock(rec.repo, () => fn() ?? { ok: true });
		if (r?.busy) stayed.push(`worktree${rec.gitDir ? " and git dir" : ""}: ${r.reason}`);
		else if (r?.ok === false) fn(); // the lock can't be made there (no .git to hold it): no land can run there either
	};
	if (wtGoes || ckGoes)
		underLock(() => {
			const latest = store.read(rec.id);
			if (latest?.landed) {
				stayed.push(`worktree${rec.gitDir ? " and git dir" : ""}: landed meanwhile (the land removes them)`);
				return;
			}
			if (rec.gitDir) {
				const t = tidyOwn(rec, { keepDirty: !checker, keepBranch: !checker }); // a checker's: all of it, at its verdict
				gone.push(...[t.worktree === "removed" && `worktree ${tilde(rec.worktree)}`, t.gitDir === "removed" && `git dir ${tilde(rec.gitDir)}`].filter(Boolean));
				if (t.worktree !== "removed") stayed.push(`worktree: ${t.worktree}`);
				if (t.gitDir !== "removed") stayed.push(`git dir: ${t.gitDir}`);
				stayed.push(`branch ${rec.branch}: ${t.branch}`);
				if (t.gitDir === "removed") {
					rec.gitDirWas = rec.gitDir;
					if (/^kept \(not merged\)/.test(t.branch)) rec.cleaned = { ...(rec.cleaned ?? {}), branchInRepo: true };
				}
				if (t.worktree === "removed") rec.cleaned = { ...(rec.cleaned ?? {}), worktreeGone: true };
			} else if (existsSync(rec.worktree) || rec.repo) {
				const dirty = existsSync(rec.worktree) && !checker ? dirtyWorktree(rec) : [];
				if (dirty.length) stayed.push(`worktree ${tilde(rec.worktree)}: uncommitted changes (${dirty.slice(0, 3).join(", ")})`);
				else {
					const rm = rmJobDir(rec.worktree);
					git(rec.repo, ["worktree", "prune"]);
					untrustWorktree(rec.worktree);
					if (rm.ok) {
						gone.push(`worktree ${tilde(rec.worktree)}`);
						rec.cleaned = { ...(rec.cleaned ?? {}), worktreeGone: true };
					} else stayed.push(`worktree: ${rm.err.split("\n")[0]}`);
					const has = !!refSha(rec.repo, `refs/heads/${rec.branch}`);
					if (checker && has) {
						const d = git(rec.repo, ["branch", "-q", "-D", rec.branch]);
						if (d.ok) gone.push(`branch ${rec.branch}`);
						else stayed.push(`branch ${rec.branch}: ${d.err.split("\n")[0]}`);
					} else if (has) {
						stayed.push(`branch ${rec.branch}: kept in ${tilde(rec.repo)} (land it with rexcel land ${rec.id})`);
						if (rm.ok) rec.cleaned = { ...(rec.cleaned ?? {}), branchInRepo: true };
					}
				}
			}
		});
	else if (rec.worktree && !rec.landed && existsSync(rec.worktree)) stayed.push(`worktree${rec.gitDir ? " and git dir" : ""}: until it lands (rexcel land ${rec.id})`);
	// Its scratch folder: whole, or all but its git dir (DONE, unlanded; or a git dir kept with a dirty worktree).
	const sc = scratchOf(rec, home);
	if (existsSync(sc)) {
		const gitHere = rec.gitDir && realOr(dirname(rec.gitDir)) === realOr(sc) && existsSync(rec.gitDir);
		if (gitHere && (keepGit || !rec.gitDirWas)) {
			let left = [];
			try {
				left = readdirSync(sc).filter((f) => f !== basename(rec.gitDir));
			} catch {}
			const bad = left.map((f) => rmJobDir(join(sc, f))).filter((r) => !r.ok);
			if (left.length) gone.push(`scratch ${tilde(sc)} (but its git dir)`);
			if (bad.length) stayed.push(`scratch: ${bad[0].err.split("\n")[0]}`);
		} else {
			const r = rmJobDir(sc);
			if (r.ok) gone.push(`scratch ${tilde(sc)}`);
			else stayed.push(`scratch: ${r.err.split("\n")[0]}`);
		}
	}
	const done = note();
	// A record that continues another with residue of its own (a replacing record set with its own worktree or
	// container): the one it continues held its residue back at its close (heldBy, through the lineage), so it goes now.
	const prev = rec.continues && store.read(rec.continues);
	if (prev?.closed && !sameResidue(residueOf(prev, home), residueOf(rec, home))) {
		const r = cleanupJob(store, prev, { at, home, procs });
		done.text += ` · job ${prev.id} it continued: ${r.text ?? r.skipped}`;
	}
	return done;
};
// A checker's record (its worktree and git dir go at its verdict; it never lands): set with -b (checks), a checker's
// formula, closed VERIFIED by its own mark (a builder upgraded by its checker's verdict closed DONE and carries that
// verdict), or a CHECK-*.md brief (BRIEF-workers-tla-locks-cleanup 3a: an mbox checker set without -b, 20261128-161745-.01).
export const isCheckerRecord = (rec) => !!rec.checks || isChecker(rec.formula ?? "") || (rec.closedBy === "VERIFIED" && !rec.verdict) || /^CHECK-/i.test(basename(rec.brief ?? ""));
// A checker closed "removed" whose verdict settled (VERIFIED or FAILED) and whose last run ended: its agent's container
// sits idle, so its removal is not held for it (3b). Every other "removed" close keeps agentMayLive's hold.
export const settledCheckerRemoved = (rec, checker = isCheckerRecord(rec)) => rec.closedBy === "removed" && checker && ["VERIFIED", "FAILED"].includes(rec.outcome) && (!rec.runs?.at(-1) || !!rec.runs.at(-1).end);
const sameResidue = (a, b) => a.scratch === b.scratch && a.worktree === b.worktree && a.container === b.container;
// Why a record's agent may still be alive (undefined: it isn't): a run not ended, its container running (or unknown,
// when container ls fails), or, uncontained, its agent's process still there, or no process recorded to tell by.
export const agentMayLive = (j, running = runningContainers()) => {
	const r = j.runs?.at(-1);
	if (r?.start && !r.end) return "its run hasn't ended";
	if (j.contained) return mayRun(j, running) ? `its container ${containerOf(j)} is running (or unknown)` : undefined;
	if (Number.isInteger(j.agentPid) && j.agentPid > 1) return agentPidLives(j) ? `its agent (pid ${j.agentPid}) is still running` : undefined;
	return j.worktree || j.block ? "no agent process was recorded to tell whether it lives (rexcel tidy takes it 7 days after its close)" : undefined;
};
// An uncontained record's agent pid is there (EPERM: there, another user's). tidyWorktrees and tidyContainers skip such
// a record whatever its age.
export const agentPidLives = (j) => {
	if (j.contained || !Number.isInteger(j.agentPid) || j.agentPid <= 1) return false;
	try {
		process.kill(j.agentPid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
};

// rexcel tidy: the log.job containers and networks of closed jobs (BRIEF-cruft-jobend class 1: never one that is running,
// never one whose record is open, missing, or held by an open record), and closed jobs' scratch folders on the same
// terms, and uncontained cels' hook files ($home/hooks/<block>.jsonl, workers/hooks.mjs) once every record on that cel
// closed that long ago (one no record names, TIDY_AFTER after it was last written). Their age limit is TIDY_CONTAINER_AFTER from the close: job-end cleanup takes them CONTAIN_GRACE_MS after it
// (events.mjs), and a renamed cel's new record may still be claiming them; tidy sweeps what predates that.
// When `container ls` fails, whether a container runs is unknown: then no contained job's container, network or scratch
// is touched (class 1 never reads "not running" from a listing that isn't there). Returns what went, as lines.
export const TIDY_CONTAINER_AFTER = TODO_SET_MS;
export const tidyContainers = (store, home = logHome(), now = Date.now()) => {
	const out = [];
	// Only this home's (log.home; one without the label is the live home's): a scratch workbook's jobs aren't in store.
	const mine = (labels) => realOr(labels?.["log.home"] ?? logHome({ HOME: homedir() })) === realOr(home);
	const listed = listJsonOrNull(["ls", "-a", "--format", "json"]);
	const containers = listed ?? [];
	const running = runningOf(listed);
	if (!running) out.push("nothing contained: container ls failed, so no container is known to be stopped");
	// Free: a record closed at least TIDY_CONTAINER_AFTER ago, whose container isn't (or mayn't be) running and which no
	// open record holds.
	const free = (id, name) => {
		const j = id && store.read(id);
		if (!j || !j.closed || now - j.closed < TIDY_CONTAINER_AFTER) return false;
		if (!running || running.has(id) || running.has(containerOf(j)) || (name && running.has(name))) return false;
		if (agentPidLives(j)) return false; // uncontained, its agent still there: its scratch stays
		return !heldBy(store, residueOf(j, home), home);
	};
	for (const c of containers) {
		const id = c?.configuration?.labels?.["log.job"];
		const name = c?.configuration?.id ?? c?.id;
		if (id && name && !isRunning(c) && mine(c.configuration.labels) && free(id, name) && ctr(["rm", "-f", name]).ok) out.push(`container ${name} (job ${id})`);
	}
	for (const n of listJson(["network", "ls", "--format", "json"])) {
		const id = n?.configuration?.labels?.["log.job"];
		const name = n?.id ?? n?.configuration?.name;
		if (id && name && mine(n.configuration.labels) && free(id, name) && ctr(["network", "rm", name]).ok) out.push(`network ${name} (job ${id})`);
	}
	const dir = join(home, "contained");
	let ids = [];
	try {
		ids = readdirSync(dir);
	} catch {}
	for (const id of ids)
		if (free(id)) {
			// A closed job's own git dir stays until it lands or is tidied (tidyWorktrees): it holds the branch to land.
			const j = store.read(id);
			const keepGit = j?.gitDir && !j.landed && !j.tidied && existsSync(join(dir, id, "git"));
			if (keepGit) {
				let left = [];
				try {
					left = readdirSync(join(dir, id)).filter((f) => f !== "git");
				} catch {}
				for (const f of left) rmJobDir(join(dir, id, f));
				if (left.length) out.push(`scratch ${tilde(join(dir, id))} (its git dir kept until it lands or is tidied)`);
			} else {
				rmJobDir(join(dir, id));
				out.push(`scratch ${tilde(join(dir, id))}`);
			}
		}
	const hooks = join(home, "hooks");
	let files = [];
	try {
		files = readdirSync(hooks).filter((f) => /^block:[0-9a-f-]{36}\.jsonl$/.test(f));
	} catch {}
	const all = files.length ? store.all() : [];
	for (const f of files) {
		const on = all.filter((j) => `${j.block}.jsonl` === f);
		try {
			if (on.length ? on.every((j) => j.closed && now - j.closed >= TIDY_CONTAINER_AFTER) : now - statSync(join(hooks, f)).mtimeMs >= TIDY_AFTER)
				rmSync(join(hooks, f), { force: true }), out.push(`hook file ${tilde(join(hooks, f))}`);
		} catch {}
	}
	return out;
};
// When a job ended, for tidy: its close, else (a record nothing closed, its formula gone) its set time.
export const TIDY_AFTER = 7 * DAY;
export const tidyWorktrees = (store, macrosText, now = Date.now()) => {
	const out = [];
	let running = false; // listed once, when first needed (null: the listing failed, so any container may run)
	for (const j of store.all()) {
		// A data-repo job never committed (it failed, or its commit was refused) 7 days on: its set-time hashes go (its
		// files stay as written; nothing of the data repo is touched).
		if (j.data?.base && !j.landed && !j.tidied && j.closed && now - j.closed >= TIDY_AFTER && existsSync(j.data.base) && !heldBy(store, residueOf(j), logHome())) {
			const fresh = store.read(j.id) ?? j;
			rmSync(j.data.base, { force: true });
			fresh.tidied = { at: now, data: "set-time hashes removed; not committed" };
			fresh.events = [...(fresh.events ?? []), { at: now, kind: "tidied", text: `its set-time hashes went; its changes under ${tilde(j.data.cwd)} were never committed` }];
			store.write(fresh);
			continue;
		}
		if (!j.worktree || j.landed || j.tidied || j.cleaned?.worktreeGone) continue;
		// BRIEF-cruft-jobend class 1: only a closed record (never one inferred ended from a formula gone or a renamed cel),
		// past its age limit, whose container isn't running (contained) or whose agent's pid is gone (uncontained: whatever
		// its age, a live agentPid keeps it), and whose residue no open record holds.
		if (!j.closed || now - j.closed < TIDY_AFTER) continue;
		if (heldBy(store, residueOf(j), logHome()) || (j.contained && mayRun(j, running === false ? (running = runningContainers()) : running)) || agentPidLives(j)) continue;
		const fresh = store.read(j.id) ?? j;
		if (j.gitDir) {
			const t = tidyOwn(j);
			fresh.tidied = { at: now, ...t };
			fresh.events = [...(fresh.events ?? []), { at: now, kind: "tidied", text: `worktree ${t.worktree}; git dir ${t.gitDir}; branch ${j.branch} ${t.branch}` }];
			store.write(fresh);
			out.push(fresh);
			continue;
		}
		// rmSync, not `git worktree remove` (git status in the worktree, through a .git file an older contained job could write).
		const rm = existsSync(j.worktree) ? rmJobDir(j.worktree) : { ok: true };
		git(j.repo, ["worktree", "prune"]);
		untrustWorktree(j.worktree);
		const onto = git(j.repo, ["symbolic-ref", "--short", "HEAD"]).out || "HEAD";
		const exists = git(j.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${j.branch}`]).ok;
		const merged = exists && git(j.repo, ["merge-base", "--is-ancestor", j.branch, onto]).ok;
		const del = merged ? git(j.repo, ["branch", "-d", j.branch]) : { ok: false };
		const branch = !exists ? "gone" : del.ok ? "deleted (merged)" : "kept (not merged)";
		fresh.tidied = { at: now, worktree: rm.ok ? "removed" : `kept: ${rm.err.split("\n")[0]}`, branch };
		fresh.events = [...(fresh.events ?? []), { at: now, kind: "tidied", text: `worktree ${fresh.tidied.worktree}; branch ${j.branch} ${branch}` }];
		store.write(fresh);
		out.push(fresh);
	}
	return out;
};

// A contained job's leftovers, 7 days after it ended unlanded (its container went at close): a branch not merged into the
// repo's checked-out branch is kept in the repo (refs/heads/job/<id>, fetched by sha from its git dir through a clean
// repo, as it stayed there before BRIEF-safegit-2), then the worktree and the git dir go by rmSync.
// keepDirty (job-end cleanup): a worktree with uncommitted changes against its tip stays, and its git dir with it.
// keepBranch false (a checker's): the branch isn't kept in the repo; it goes with the git dir.
const tidyOwn = (j, { keepDirty = false, keepBranch = true } = {}) => {
	let branch = "gone";
	let dirty = [];
	const tip = existsSync(j.gitDir) ? jobRef(j.gitDir, `refs/heads/${j.branch}`) : null;
	const main = mainBranch(j.repo);
	const mainSha = main && refSha(j.repo, `refs/heads/${main}`);
	if (tip && mainSha) {
		const c = fresh(j.repo, [mainSha], { prefix: "rexcel-tidy-" });
		try {
			const f = c.ok ? fetchShas(c.dir, { gitDir: j.gitDir }, [tip]) : c;
			if (!f.ok) branch = `not kept (${f.err.split("\n")[0]})`;
			else {
				if (keepDirty && existsSync(j.worktree)) dirty = worktreeDirty(c.dir, j.worktree, tip) ?? ["(its files unreadable)"];
				if (sgit(c.dir, ["merge-base", "--is-ancestor", tip, mainSha]).ok) branch = "deleted (merged)";
				else if (!keepBranch) branch = "deleted (a checker's: never lands)";
				else {
					const fe = sgit(j.repo, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", c.dir, `${tip}:refs/heads/${j.branch}`]);
					branch = fe.ok ? `kept (not merged) in ${tilde(j.repo)} at ${short(tip)}` : `not kept (${fe.err.split("\n").slice(-1)[0]})`;
				}
			}
		} finally {
			drop(c.dir);
		}
	}
	if (dirty.length) return { worktree: `kept: uncommitted changes (${dirty.slice(0, 3).join(", ")})`, gitDir: "kept with its worktree", branch };
	const keep = branch.startsWith("not kept");
	const wt = rmJobDir(j.worktree);
	const gd = keep ? { ok: false, err: "kept: its branch couldn't be kept in the repo" } : rmJobDir(j.gitDir);
	untrustWorktree(j.worktree);
	return { worktree: wt.ok ? "removed" : `kept: ${wt.err}`, gitDir: gd.ok ? "removed" : gd.err, branch };
};

// ---- Job trailer: from a commit back to the job and the conversation behind it ----
// Every commit a job's agent makes ends "Job: <id>" just before its last line, "Todo: <id>", which stays last (or ends
// with it, when there is no Todo line), so `rexcel why <commit>` finds the job's record, and from it the brief, todo,
// thread and the Claude Code transcript. The mechanism is a prepare-commit-msg hook (installHook), not the formula's
// text: `rexcel set` installs it in the repos a job is likely to commit in (its folder's and its brief's: most jobs run
// in ~/Code and commit in ~/Code/log), in the common git dir, so the repo's worktrees have it too. The hook knows the job
// from the environment: the agent's Bash tool inherits the cel's REX_BLOCK, and the open agent job on that block is the
// one committing (else the open job whose worktree the commit is in). A commit made anywhere else (no REX_BLOCK, or a
// block with no open job) gets no trailer, a message that has one already keeps it (an amend, a rebase), and the hook
// never fails a commit. A repo with a prepare-commit-msg of its own is left as it is (`rexcel set` warns). The hook reads
// the records of logHome() and of every home a job was set from in that repo (git config rexcel.home, so a scratch
// workbook's jobs are found too).
// At its token join (events.mjs) a job's record gains transcript (the path of its Claude Code session's .jsonl, found
// as transcriptResult finds it: the cel's block and the job's message) and commits (the hashes carrying its trailer,
// oldest first, in any of its repos); `rexcel why` fills in a record that lacks them.
const HOOK_MARK = "rexcel job trailer";
export const JOB_ID = /^\d{8}-\d{6}-[01]*\.[01]*\+*$/;
// The hook (hookText) runs `jobs.mjs trailer`: the barrel is the CLI entry, not this file.
export const jobsFile = join(dirname(fileURLToPath(import.meta.url)), "jobs.mjs");
// A folder in a data repo is answered from the path (dataRootOf): no Mac git reads a data repo's .git (BRIEF-safegit-7).
export const toplevel = (dir) => (dir && existsSync(dir) ? (dataRootOf(dir) ? { out: dataRootOf(dir).root } : git(dir, ["rev-parse", "--show-toplevel"])) : { ok: false }).out || undefined;
// The repos a job may commit in: its worktree's (repo), its folder's, its brief's. Never git run in the job's worktree
// itself: its .git file (and a contained job's whole git dir) is the container's to write, so a Mac-side `git log` there
// would read the container's config (gpg.program with log.showSignature, an include.path...). A worktree job's repo is
// job.repo; a contained job's unlanded commits are in its own git dir only (they reach the repo when it lands).
const inWorktree = (job, p) => !!(job.worktree && p && (p === job.worktree || p.startsWith(`${job.worktree}/`)));
// BRIEF-safegit-9: never a data repo (its commits are stagedGit's, hooks off; and no Mac git reads its .git).
export const reposOf = (job) =>
	[...new Set([job.repo, !inWorktree(job, job.cwd) && toplevel(job.cwd), job.brief && !inWorktree(job, job.brief) && toplevel(dirname(job.brief))].filter(Boolean))].filter((r) => !dataRootOf(r));
const hookNode = () => {
	const current = join(homedir(), ".local/share/pi-node/current/bin/node");
	return existsSync(current) ? current : process.execPath;
};
export const hookText = (node = hookNode(), file = jobsFile) =>
	`#!/bin/sh\n# ${HOOK_MARK}: "Job: <id>" then "Todo: <id>" as a commit's last two lines, for a commit a rexcel job makes (workers/jobs.mjs installHook)\n` +
	`[ -n "$REX_BLOCK" ] || exit 0\n"${node}" "${file}" trailer "$@" 2>/dev/null\nexit 0\n`;
// Install (or refresh) the hook in repo; { hook } | { error }.
export const installHook = (repo, home = logHome()) => {
	const hooks = git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]).out;
	if (!hooks) return { error: `${repo}: no hooks folder` };
	const file = join(hooks, "prepare-commit-msg");
	let old;
	try {
		old = readFileSync(file, "utf8");
	} catch {}
	if (old !== undefined && !old.includes(HOOK_MARK)) return { error: `${tilde(file)} is another hook; its commits get no Job trailer` };
	const body = hookText();
	if (old !== body) {
		mkdirSync(hooks, { recursive: true });
		writeFileSync(file, body);
	}
	chmodSync(file, 0o755);
	// The live home needs no entry (the hook reads logHome()); a scratch one does, and is skipped once its folder is gone.
	const live = home === logHome({ HOME: homedir() });
	if (!live && !git(repo, ["config", "--get-all", "rexcel.home"]).out.split("\n").includes(home)) git(repo, ["config", "--add", "rexcel.home", home]);
	return { hook: file };
};
// The job committing: the newest open agent job on block, else on the worktree top.
export const committingJob = (homes, { block, top } = {}) => {
	const open = [...new Set(homes)].filter((h) => h && existsSync(join(h, "jobs"))).flatMap((h) => openStore(h).open());
	const newest = (js) => js.sort((a, b) => (a.set ?? 0) - (b.set ?? 0)).at(-1);
	const agent = (j) => (j?.kind === "agent" ? j : undefined);
	return (block && agent(newest(open.filter((j) => j.block === block)))) || (top && agent(newest(open.filter((j) => j.worktree === top)))) || undefined;
};
// The hook's work: node jobs.mjs trailer MSGFILE [SOURCE [SHA]], in the repo being committed to.
export const trailer = (msgFile, source) => {
	const block = process.env.REX_BLOCK;
	// unsealed: a hook runs only inside a git already running here, an uncontained job's commit on the Mac (a contained
	// job's git dir has no hook of the Mac's, and its git runs in its container), so this adds no git run in a folder
	// the Mac wouldn't otherwise run one in; an uncontained job's worktree is under worktreeRoot(), which safegit seals.
	const top = git(process.cwd(), ["rev-parse", "--show-toplevel"], { unsealed: true }).out;
	const homes = [logHome(), ...git(process.cwd(), ["config", "--get-all", "rexcel.home"], { unsealed: true }).out.split("\n")];
	const job = committingJob(homes, { block, top });
	if (!job) return;
	const text = readFileSync(msgFile, "utf8");
	const out = withJobTrailer(text, job.id, { comments: source !== "message" });
	if (out !== text) writeFileSync(msgFile, out);
};
// The hashes carrying "Job: <id>" in repo, oldest first (every ref: a job branch not landed yet too).
export const commitsOf = (repo, id) =>
	git(repo, ["log", "--all", "--reverse", "-F", `--grep=Job: ${id}`, "--format=%H%x09%(trailers:key=Job,valueonly,separator=%x2C)"])
		.out.split("\n")
		.map((l) => l.split("\t"))
		.filter(([h, v]) => h && String(v ?? "").split(",").map((s) => s.trim()).includes(id))
		.map(([h]) => h);
// What the record gains: { transcript?, commits? }.
export const traceJob = (job, { root, repos = [] } = {}) => {
	const out = {};
	if (job.kind === "agent") {
		let path = transcriptResult(job, root ? { root } : {})?.path;
		if (!path)
			for (const s of [...(job.usage?.sessions ?? [])].reverse()) {
				path = sessionsSince(root, job.start ? job.start - DAY : 0).find((f) => basename(f.path, ".jsonl") === s)?.path;
				if (path) break;
			}
		if (path) out.transcript = path;
	}
	const commits = [...new Set([...reposOf(job), ...repos])].flatMap((r) => commitsOf(r, job.id));
	if (commits.length || job.commits) out.commits = [...new Set(commits)];
	return out;
};
// rexcel why COMMIT: the job behind a commit. { commit, repo, subject, job?, todo?, ... } | { error }.
export const why = (repo, rev, homes = [logHome()]) => {
	const top = toplevel(repo);
	if (!top) return { error: `${repo} is not a git repo` };
	const c = git(top, ["log", "-1", "--format=%H%x00%s%x00%(trailers:key=Job,valueonly,separator=%x2C)%x00%(trailers:key=Todo,valueonly,separator=%x2C)", rev, "--"]);
	if (!c.ok) return { error: `no commit ${rev} in ${tilde(top)}` };
	const [commit, subject, jobIds, todo] = c.out.split("\0");
	const out = { commit, repo: top, subject, ...(todo && { todo }) };
	const id = jobIds?.split(",")[0]?.trim();
	if (id && !JOB_ID.test(id)) return { ...out, note: `Job trailer "${id}" is not a job id` };
	if (!id) return { ...out, note: "no Job trailer: not made by a rexcel job (or made before job trailers)" };
	const all = [...new Set([...homes, ...git(top, ["config", "--get-all", "rexcel.home"]).out.split("\n")])].filter((h) => h && existsSync(join(h, "jobs")));
	const home = all.find((h) => existsSync(join(h, "jobs", `${id}.json`)));
	if (!home) return { ...out, job: { id }, note: `no record of job ${id} in ${all.map(tilde).join(", ")}` };
	const store = openStore(home);
	let job = store.read(id);
	if (!job) return { ...out, job: { id }, note: `job ${id}'s record in ${tilde(home)} is unreadable` };
	if (!job.transcript || !job.commits?.includes(commit)) {
		const t = traceJob(job, { repos: [top] });
		const fresh = store.read(id) ?? job; // the watcher may have saved it meanwhile: add only these two fields
		const changed = (t.transcript && t.transcript !== fresh.transcript) || (t.commits && JSON.stringify(t.commits) !== JSON.stringify(fresh.commits));
		job = Object.assign(fresh, t);
		if (changed) store.write(job);
	}
	return {
		...out,
		job: { id, name: job.name, cel: job.addr, outcome: job.outcome, result: job.result, set: job.set, model: job.model },
		brief: job.brief,
		todo: job.todo ?? todo,
		thread: job.from,
		transcript: job.transcript,
		commits: job.commits,
	};
};
// GET /api/why/<repo>/<commit>: why() as JSON. <repo> is a place (places.mjs: log, memory, …) or a folder in ~/Code
// (aplang); <commit> a hash, 4-40 hex digits. 404 for an unknown repo or commit.
export const handleWhy = (home) => (req, res, url) => {
	const m = url.pathname.match(/^\/api\/why\/([A-Za-z0-9_.-]+)\/([0-9a-fA-F]{4,40})$/);
	if (!m || req.method !== "GET") return false;
	const [, name, rev] = m;
	let w;
	try {
		const dir = Object.hasOwn(PLACES, name) ? placePath(name) : !name.startsWith(".") ? join(placePath("work"), name) : undefined;
		w = dir && toplevel(dir) ? why(dir, rev, [home]) : { error: `no repo ${name}` };
	} catch (e) {
		w = { error: String(e?.message ?? e), status: 500 };
	}
	res.writeHead(w.status ?? (w.error ? 404 : 200), { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(w));
	return true;
};
