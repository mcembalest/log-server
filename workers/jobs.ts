// Job records: the one thing Rexcel leaves behind for log. log writes formulas (`rexcel set` / `rexcel rm`); Rexcel
// runs them and keeps one record per job; log reads the records. Nothing else crosses.
//
// This file is the barrel and the command line (the rexcel script's `node jobs.mjs SUBCOMMAND`); the code is in
// sibling modules, each importing only those above it:
//   jobs-shared.mjs     paths, git, the container CLI, Claude Code's trust file, a data-repo job's changed files
//   jobs-store.mjs      the records (their fields are described at its head): macros, briefs, store, guards, /api/jobs
//   jobs-usage.mjs      tokens, cost and a job's result, from its Claude Code transcript
//   jobs-lifecycle.mjs  containers, residue, job-end cleanup, tidy, the Job trailer, /api/why
//   jobs-worktree.mjs   worktrees, landing, data-repo jobs
// Every import of jobs.mjs (log.mjs, events.mjs, sheet.mjs, the bench) keeps working: each symbol is re-exported here.
import { constants as fsc, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { logHome, worktreeRoot } from "../server/places.ts";
import { basename, dirname, join } from "node:path";
import { dataRootOf } from "./safegit.ts";
import { acquireDirLock, containerName, realOr, short, tilde, trustWorktree, untrustWorktree } from "./jobs-shared.ts";
import { ADDR, briefName, briefsDir, describe, guard, jobId, moveBriefs, openStore, readBrief, readRegular, readWaits, relTo, repoOf, resend, sameFormula, shownOutcome, stopJob, todoGuard, todoRefusal } from "./jobs-store.ts";
import { modelShown } from "./jobs-usage.ts";
import { showUsage } from "./jobs-usage-schema.ts";
import { dataFormula, dataMounts, landJob, makeDataJob, makeWorktree, revertData, unmakeWorktree, worktreeFormula } from "./jobs-worktree.ts";
import { JOB_ID, cleanupJob, installHook, jobsFile, reposOf, tidyContainers, tidyWorktrees, toplevel, trailer, why } from "./jobs-lifecycle.ts";
export { ADDR, BRIEF_MAX, FAIL, FINAL, OK, TODO_SET_MS, WORKING, briefCommit, briefIn, briefsDir, describe, failStreak, filesOf, guard, handleJobs, heartbeat, isMessage, jobId, liveAgent, moveBriefs, neverStarted, openStore, parseMacros, partlyRun, readBrief, readWaits, refsOf, resend, sameFormula, sharedFiles, shownOutcome, stopJob, todoGuard, todoOf, todoRefusal, uncommitted, withJobTrailer, workingJobs } from "./jobs-store.ts";
export { PRICES, SET_SLACK, joinUsage, markOf, modelOf, modelShown, price, resultFrom, transcriptResult } from "./jobs-usage.ts";
export { REVERT_WRITER, branchOf, dataCwd, dataFormula, dataJobFile, dataMounts, heldDataDirs, landData, landJob, makeDataJob, makeWorktree, revertData, unmakeWorktree, worktreeFormula } from "./jobs-worktree.ts";
export { TIDY_AFTER, TIDY_CONTAINER_AFTER, agentMayLive, agentPidLives, cleanupJob, commitsOf, committingJob, handleWhy, heldBy, hookText, installHook, isCheckerRecord, settledCheckerRemoved, jobBrowsers, mayRun, reposOf, residueOf, stillAgent, tidyContainers, tidyWorktrees, traceJob, why } from "./jobs-lifecycle.ts";
export { CONTAINER, acquireDirLock, claudeConfig, containerName, containerOf, dataChanged, isTrusted, removeContainer, repoLockPath, runningContainers, scratchOf, trustWorktree, untrustWorktree, withDirLock, withLock } from "./jobs-shared.ts";

// ---- The command line (the rexcel script) ----
// node jobs.mjs queue ADDR FORMULA [--cwd DIR] [--model M] [--name NAME] [--task FILE] [--todo ID]: `rexcel set` writes the job's
// record, queued, just before its formula (so the record holds who set it, where and when); prints the job's id.
// node jobs.mjs stop ADDR: closes ADDR's open records "stopped" (stopJob); prints each one's id and kind, tab-separated
// (exit 4 when there is none).
// node jobs.mjs ls [N]: the last N records (default 10), one line each: id, name, outcome, model, verdict, usage, result.
// node jobs.mjs fix ID... [--from THREAD]: marks records refix (and names the thread that set them, for one that has
// none); the watcher (events.mjs) re-reads each one's transcript, corrects its outcome with a "fixed" event and tells log
// (and that thread) what it found. Exit 4 if an id has no record.
// node jobs.mjs why COMMIT [--repo DIR] [--json]: the job behind a commit (see Job trailer); exit 1 if no such commit.
// node jobs.mjs trailer MSGFILE [SOURCE]: the prepare-commit-msg hook's work.
const TODO_LOCK_WAIT = 15_000;
const TODO_LOCK_STALE = 300_000;
export const todoLockPath = (home, todo) => join(home, "locks", `todo-${String(todo).replace(/[^A-Za-z0-9._-]+/g, "_")}.lock`);
const lockTodo = (home, todo) => {
	const path = todoLockPath(home, todo);
	try {
		mkdirSync(dirname(path), { recursive: true });
	} catch {}
	const l = acquireDirLock(path, { waitMs: TODO_LOCK_WAIT, staleMs: TODO_LOCK_STALE, sleepMs: 100 });
	if (!l.ok) {
		console.error(l.busy ? `refused: todo ${todo} is being set by another rexcel set (${tilde(path)} held for ${TODO_LOCK_WAIT / 1000} s); nothing set` : `? todo ${todo}: no lock (${l.reason}); nothing set`);
		process.exit(1);
	}
	process.on("exit", l.release);
	return l;
};
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
	const home = logHome();
	const [cmd, ...args] = process.argv.slice(2);
	const store = openStore(home);
	if (cmd === "queue") {
		const [addr, formula, ...rest] = args;
		const opt = {};
		for (let i = 0; i < rest.length; i++) {
			if (["--replace", "--worktree", "--contained", "--uncontained"].includes(rest[i])) opt[rest[i].slice(2)] = true;
			else opt[rest[i].replace(/^--/, "")] = rest[++i];
		}
		if (!ADDR.test(addr ?? "") || !formula) {
			console.error("usage: node jobs.mjs queue ADDR FORMULA [--cwd DIR] [--model M] [--name NAME] [--task FILE] [--todo ID] [--from THREAD] [--replace] [--worktree --rexcel CMD] [--contained [--allow HOSTS]] [--uncontained]");
			process.exit(2);
		}
		const at = Date.now();
		const job = { id: jobId(at, addr), ...describe(addr, formula, { cwd: opt.cwd, name: opt.name || undefined, brief: opt.task || undefined, todo: opt.todo || undefined }), set: at, outcome: "queued", runs: [], events: [] };
		if (!job.todo) delete job.todo;
		// --uncontained: an agent job on the Mac, by its setter's choice (rexcel set runs a message formula contained
		// unless told so by name). Its formula is as given; the record says it, and the formula bar shows it (its models record).
		if (opt.uncontained) {
			if (job.kind !== "agent" || opt.contained || opt.allow) {
				console.error(job.kind !== "agent" ? "? --uncontained is for a message formula (> …)" : "? --uncontained with --contained or --allow: pick one");
				process.exit(2);
			}
			job.uncontained = true;
		}
		if (opt.model) job.model = String(opt.model);
		if (opt.from) job.from = String(opt.from);
		// BuilderCheckerLease.tla, AtMostOneBuilderForTodo: todoGuard and the record's
		// write are one step for a todo. Two `rexcel set --todo T` at once both passed the guard and both queued; now each
		// holds <home>/locks/todo-<id>.lock (an owned dir lock, acquireDirLock) from before the guard (and the id's "+")
		// until its record is written, so the second sees the first's record and is refused. A busy lock is waited on
		// (TODO_LOCK_WAIT); still busy then, the set is refused, saying so. --replace skips the guard, so takes no lock.
		// Every exit before the write lets it go (process "exit"); a holder killed outright leaves one stale in 5 min.
		const todoLock = job.todo && !job.checks && !opt.replace ? lockTodo(home, job.todo) : undefined;
		while (store.read(job.id)) job.id += "+";
		// A cel with a working job is refused (exit 3, nothing written) unless --replace; then the old record names its
		// replacement (events.mjs closes it "replaced" once the formula lands). Files shared with a working job elsewhere:
		// one warning line each, and the set goes on.
		let macros = "";
		try {
			macros = readFileSync(join(home, "macros"), "utf8");
		} catch {}
		// A todo that already has a working or just-set job is refused (exit 1) unless --replace.
		const dup = opt.replace ? undefined : todoGuard(store, job, at);
		if (dup) {
			console.error(todoRefusal(dup));
			process.exit(1);
		}
		const { refuse, overlaps } = guard(store, macros, job);
		if (refuse.length && !opt.replace) {
			for (const j of refuse)
				console.error(`? cel(${addr}) is working on ${j.name} (${briefName(j)}, job ${j.id}, ${j.outcome}); nothing set. --replace to replace it`);
			process.exit(3);
		}
		for (const { job: j, shared } of overlaps) {
			const repo = repoOf(job.brief);
			console.error(`! ${briefName(job)} shares files with ${j.name} in cel(${j.addr}) (job ${j.id}): ${shared.map((p) => relTo(repo, p)).join(", ")}`);
		}
		// The very same line set again: the macros file doesn't change, so the
		// engine runs nothing new and the run going on is the new record's. It takes that run (and the old set time, where
		// its result in the transcript starts), and the old record closes "replaced" now, so the two never both stay open.
		// Only a run that started is taken, though: a job whose message was typed and never sent (no working event, no
		// run, where a set again would type nothing) gets the fresh set
		// instead: the old record closes "replaced", and the "resend" record (address -> { formula, job, at }) tells the engine
		// to deliver the formula again as for a new job (Ctrl-U, the text, Enter, the Enter checked). The engine skips it
		// if the agent did work on the message after all (its own record of the delivery). Message formulas only: a shell
		// formula set again takes the job as before (sameFormula), so its command is never typed a second time.
		const { fresh, same } = sameFormula(refuse, job);
		// A shell formula set again after its run ended: the engine never runs a command twice (resend is for messages), so
		// the record would sit queued for good (Math 12-05, cel .00). Refused, saying how to run it again.
		if (!same && !fresh && job.kind === "shell") {
			const last = store.all().filter((x) => x.addr === addr).at(-1);
			// Only while the cel's line still holds it: once rexcel rm cleared the line, the same command is a new formula to
			// the engine and runs (main 12-05 18:01: rm-then-set looped on this refusal).
			const line = macros.split("\n").find((l) => l.startsWith(`${addr} = `))?.slice(addr.length + 3);
			if (last?.closed && last.kind === "shell" && last.formula === formula && line === formula) {
				console.error(`? cel(${addr}) already ran this command (job ${last.id}, ${last.outcome}); a command isn't run twice. To run it again: rexcel rm ${addr}, then set it`);
				process.exit(1);
			}
		}
		if (fresh) job.events.push({ at, kind: "replaced", text: `set again with the same formula; job ${fresh.id} never started, so its message is typed again` });
		if (same) {
			for (const k of ["block", "agent", "start", "cwdAt", "warning", "cwdWanted", "model", "modelWanted", "modelWarning"]) if (same[k] !== undefined) job[k] = same[k];
			if (same.cwdAt) job.cwd = same.cwd;
			Object.assign(job, { set: Math.min(same.set ?? at, at), setFrom: same.id, runs: same.runs ?? [], outcome: same.outcome });
			job.events.push({ at, kind: "replaced", text: `set again with the same formula; takes the run of job ${same.id}` });
		}
		// A contained job whose --cwd is in ~/Artifacts is a data-repo job: no worktree, no git
		// dir; its container mounts its --cwd read-write (makeDataJob, dataMounts) and its commit is the Mac's (landData).
		const dataJob = opt.contained && job.kind === "agent" && !!dataRootOf(job.cwd ?? process.cwd());
		if (dataJob) {
			const d = makeDataJob(job, { home });
			if (d.error) {
				console.error(`? ${d.error}; nothing set`);
				process.exit(1);
			}
			const { files, ...data } = d.data;
			Object.assign(job, { data, cwd: data.cwd, contained: { name: containerName(job.id), image: "log-worker" } });
			const allow = String(opt.allow ?? "").split(/\s+/).filter(Boolean);
			if (allow.length) job.contained.allow = allow;
			job.formula = dataFormula(formula, job);
			job.events.push({ at, kind: "data", text: `data-repo job: ${tilde(data.cwd)} read-write in its container, ${files} file${files === 1 ? "" : "s"} hashed at set; no worktree, its commit made by the Mac when it ends DONE` });
			job.events.push({ at, kind: "contained", text: `agent in container ${job.contained.name} (image ${job.contained.image}; network: api.anthropic.com${allow.map((h) => ` ${h}`).join("")})` });
		} else if (opt.worktree) {
			// --worktree: the job gets its own worktree (makeWorktree), its agent starts there, and its formula says how to land.
			const w = makeWorktree(job, undefined, { contained: !!opt.contained, home, store });
			if (w.error) {
				console.error(`? ${w.error}; nothing set`);
				process.exit(1);
			}
			const { fetched, ...made } = w;
			Object.assign(job, made, { cwd: w.worktree });
			if (opt.contained) job.contained = { name: containerName(job.id), image: "log-worker" };
			// --allow: hosts beyond the Anthropic API its proxy tunnels to (workers/container/README.md §Network).
			const allow = String(opt.allow ?? "").split(/\s+/).filter(Boolean);
			if (job.contained && allow.length) job.contained.allow = allow;
			// rexcel trusts the worktrees it makes (see trustWorktree); rexcel set checks the entry before the agent starts.
			let t;
			try {
				t = trustWorktree(w.worktree);
			} catch (e) {
				t = { error: e.message };
			}
			if (t.error) console.error(`! ${w.worktree}: not marked trusted: ${t.error}`);
			job.formula = worktreeFormula(formula, job, opt.rexcel || "rexcel");
			job.events.push({ at, kind: "worktree", text: `${w.worktree} on ${w.branch} from ${short(w.base)}${w.briefCopy ? `; its brief committed there as ${w.briefCopy}` : ""}` });
			if (job.contained) {
				job.events.push({ at, kind: "contained", text: `agent in container ${job.contained.name} (image ${job.contained.image}; network: api.anthropic.com${allow.map((h) => ` ${h}`).join("")})` });
				job.events.push({ at, kind: "gitdir", text: `its own git dir ${tilde(w.gitDir)}${fetched ? `; ${fetched.join("; ")}` : ""}` });
			}
		}
		if (job.uncontained) job.events.push({ at, kind: "uncontained", text: "agent on the Mac, not in a container (rexcel set --uncontained)" });
		store.write(job);
		todoLock?.release();
		// The Job trailer's hook, in each repo the job may commit in (see Job trailer); a repo with its own hook warns.
		if (job.kind === "agent")
			for (const r of reposOf(job)) {
				let h;
				try {
					h = installHook(r, home);
				} catch (e) {
					h = { error: `${tilde(r)}: hook not installed: ${e.message}` };
				}
				if (h.error) console.error(`! ${h.error}`);
			}
		for (const j of refuse) {
			j.replacedBy = { job: job.id, name: job.name, at };
			j.events = [...(j.events ?? []), { at, kind: "replaced", text: `by ${job.name} (job ${job.id}), rexcel set --replace` }];
			if (j === same) {
				Object.assign(j, { runs: [], outcome: "replaced", closed: at, closedBy: "replaced" });
				j.end ??= at;
				j.events.push({ at, kind: "closed", text: `replaced by the same formula; job ${job.id} has its run` });
			}
			if (j === fresh) {
				Object.assign(j, { outcome: "replaced", closed: at, closedBy: "replaced" });
				j.end ??= at;
				j.events.push({ at, kind: "closed", text: `replaced by the same formula before it started; job ${job.id} types it again` });
			}
			store.write(j);
		}
		if (fresh) resend(home, addr, job);
		console.log(job.id);
		if (job.worktree || job.data) console.log(`${job.worktree ?? job.data.cwd}\n${job.formula}`);
	} else if (cmd === "land") {
		const id = (args[0] ?? "").replace(/^.*\//, "").replace(/\.json$/, "");
		const job = id && store.read(id);
		if (!job) {
			console.error(id ? `? no record ${id}` : "usage: rexcel land JOBID");
			process.exit(id ? 4 : 2);
		}
		const r = landJob(store, job);
		if (!r.ok) {
			console.error(`FAILED: not landed: ${r.reason}`);
			process.exit(1);
		}
		console.log(r.count ? `landed ${short(r.commit)} on ${r.onto} (${r.count} commit${r.count === 1 ? "" : "s"}${r.already ? ", earlier" : ""})` : `nothing to land; ${r.onto} at ${short(r.commit)}`);
	} else if (cmd === "revert") {
		// rexcel revert JOBID [--force]: a landed data-repo job's commit undone (revertData).
		const id = (args.find((a) => !a.startsWith("--")) ?? "").replace(/^.*\//, "").replace(/\.json$/, "");
		const job = id && store.read(id);
		if (!job) {
			console.error(id ? `? no record ${id}` : "usage: rexcel revert JOBID [--force]");
			process.exit(id ? 4 : 2);
		}
		const r = revertData(store, job, { force: args.includes("--force"), home });
		if (!r.ok) {
			console.error(`FAILED: not reverted: ${r.reason}`);
			process.exit(1);
		}
		console.log(r.already ? `reverted earlier${r.commit ? ` at ${short(r.commit)}` : ""}` : `reverted ${r.files.length} file${r.files.length === 1 ? "" : "s"}${r.commit ? ` at ${short(r.commit)}` : " (nothing to commit)"}`);
	} else if (cmd === "data-mounts") {
		// node jobs.mjs data-mounts JOB.json: workers/contained's mounts for a data-repo job, "MODE<TAB>SOURCE<TAB>TARGET"
		// lines (dataMounts), the log home the one whose jobs/ holds the record.
		let j;
		try {
			j = JSON.parse(readFileSync(args[0], "utf8"));
		} catch (e) {
			console.error(`? ${args[0]}: ${e.message}`);
			process.exit(2);
		}
		const m = dataMounts(j, homedir(), realOr(join(dirname(args[0]), "..")));
		if (m.why) {
			console.error(`? ${m.why}`);
			process.exit(1);
		}
		for (const x of m.mounts) console.log(x.join("\t"));
	} else if (cmd === "unmake") {
		// rexcel set's undo, before the agent ran: the worktree, and its branch or the job's own git dir (unmakeWorktree).
		const job = args[0] && store.read(args[0]);
		const u = job ? unmakeWorktree(job) : { ok: false, err: `no record ${args[0] ?? ""}` };
		if (!u.ok) {
			console.error(`? ${u.err}`);
			process.exit(1);
		}
	} else if (cmd === "tidy") {
		let macros = "";
		try {
			macros = readFileSync(join(home, "macros"), "utf8");
		} catch {}
		for (const j of tidyWorktrees(store, macros)) console.log(`${j.id}: worktree ${j.tidied.worktree}; branch ${j.branch} ${j.tidied.branch}`);
		for (const line of tidyContainers(store, home)) console.log(line.startsWith("nothing ") ? `? ${line}` : `removed ${line}`);
	} else if (cmd === "trust" || cmd === "untrust") {
		// rexcel set's check and retry (trust), and its undo (untrust): only for a worktree under worktreeRoot().
		const p = args[0] ?? "";
		if (!p || realOr(dirname(p)) !== realOr(worktreeRoot())) {
			console.error(`? ${cmd} is only for rexcel's own worktrees, in ${worktreeRoot()}`);
			process.exit(2);
		}
		const r = cmd === "trust" ? trustWorktree(p) : untrustWorktree(p);
		if (r.error) {
			console.error(`? ${r.error}`);
			process.exit(1);
		}
	} else if (cmd === "trailer") {
		// The prepare-commit-msg hook (hookText): never fails the commit.
		try {
			trailer(args[0], args[1]);
		} catch {}
	} else if (cmd === "why") {
		let repo = process.cwd();
		let json = false;
		const revs = [];
		for (let i = 0; i < args.length; i++)
			if (args[i] === "--repo") repo = args[++i];
			else if (args[i] === "--json") json = true;
			else revs.push(args[i]);
		if (revs.length !== 1) {
			console.error("usage: rexcel why COMMIT [--repo DIR] [--json]");
			process.exit(2);
		}
		if (!toplevel(repo)) repo = dirname(dirname(jobsFile)); // outside a repo: log's own
		const w = why(repo, revs[0]);
		if (json) console.log(JSON.stringify(w, null, 1));
		else if (w.error) console.error(`? ${w.error}`);
		else {
			const at = (t) => (t ? new Date(t).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }) : "");
			const rows = [
				["commit", `${short(w.commit)} ${w.subject}`],
				["repo", tilde(w.repo)],
				w.job && ["job", [w.job.id, w.job.name, w.job.cel && `cel(${w.job.cel})`, w.job.model, w.job.outcome, w.job.set && `set ${at(w.job.set)}`].filter(Boolean).join(" · ")],
				w.job?.result && ["result", w.job.result],
				w.brief && ["brief", tilde(w.brief)],
				w.todo && ["todo", w.todo],
				w.thread && ["thread", w.thread],
				w.job && ["transcript", w.transcript ? `${tilde(w.transcript)}${existsSync(w.transcript) ? "" : " (gone)"}` : "not found"],
				w.commits?.length > 1 && ["commits", w.commits.map(short).join(" ")],
				w.note && ["note", w.note],
			].filter(Boolean);
			for (const [k, v] of rows) console.log(`${k.padEnd(10)} ${v}`);
		}
		if (w.error) process.exit(1);
	} else if (cmd === "root") {
		console.log(worktreeRoot());
	} else if (cmd === "brief-copy") {
		// node jobs.mjs brief-copy BRIEF DIR: workers/contained's copy of a job's brief into the folder it mounts read-only:
		// a regular file of at most 1 MiB (readBrief for one in ~/Workers/briefs). Exit 1, saying why, when it can't.
		const [src, dir] = args;
		const r = !src ? { why: "no brief" } : dirname(src) === briefsDir() ? readBrief(src) : readRegular(src);
		if (r.why || !dir) {
			console.error(`brief not copied: ${r.why ?? "no folder"}`);
			process.exit(1);
		}
		const dst = join(dir, basename(src));
		rmSync(dst, { force: true });
		writeFileSync(dst, r.bytes, { flag: fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, mode: 0o644 });
	} else if (cmd === "move-briefs") {
		for (const l of moveBriefs(args[0] ?? join(homedir(), "Code", "log"))) console.log(l);
	} else if (cmd === "toplevel") {
		// rexcel set --contained's check that its folder is in a repo: safegit's git, which refuses a container's folder.
		const top = toplevel(args[0] || process.cwd());
		if (!top) process.exit(1);
		console.log(top);
	} else if (cmd === "cleanup") {
		// node jobs.mjs cleanup ID: a closed job's own residue (cleanupJob); prints its "cleaned" line. events.mjs runs it
		// when a record closes, rexcel stop after its keys. Exit 4 if no record, 1 if it is still open.
		const id = (args[0] ?? "").replace(/^.*\//, "").replace(/\.json$/, "");
		const job = id && store.read(id);
		if (!job) {
			console.error(id ? `? no record ${id}` : "usage: node jobs.mjs cleanup ID");
			process.exit(id ? 4 : 2);
		}
		const r = cleanupJob(store, job);
		if (r.skipped) {
			console.error(`? ${r.skipped}; nothing cleaned`);
			process.exit(1);
		}
		console.log(`${id}: ${r.text}`);
	} else if (cmd === "stop") {
		// stop ADDR|ID: every record of the cel (or that one record) that isn't closed, whatever its outcome.
		const [addr] = args;
		const byId = JOB_ID.test(addr ?? "") && store.read(addr);
		if (!ADDR.test(addr ?? "") && !byId) {
			console.error("usage: node jobs.mjs stop ADDR|ID");
			process.exit(2);
		}
		const at = Date.now();
		const open = byId ? (byId.closed ? [] : [byId]) : store.open().filter((j) => j.addr === addr);
		for (const j of open) {
			store.write(stopJob(j, at));
			console.log(`${j.id}\t${j.kind}`);
		}
		if (!open.length) process.exit(4);
	} else if (cmd === "fix") {
		const ids = [];
		let from;
		for (let i = 0; i < args.length; i++) if (args[i] === "--from") from = args[++i];
		else ids.push(args[i].replace(/^.*\//, "").replace(/\.json$/, ""));
		if (!ids.length) {
			console.error("usage: node jobs.mjs fix ID... [--from THREAD]");
			process.exit(2);
		}
		let missing = 0;
		for (const id of ids) {
			const j = store.read(id);
			if (!j) {
				console.error(`? no record ${id}`);
				missing++;
				continue;
			}
			j.refix = Date.now();
			if (from && !j.from) j.from = String(from);
			store.write(j);
			console.log(id);
		}
		if (missing) process.exit(4);
	} else if (cmd === "ls") {
		const waits = readWaits(home);
		for (const j of store.all().slice(-(Number(args[0]) || 10)))
			console.log([j.id, j.name, shownOutcome(j, waits), modelShown(j), j.verdict?.outcome ?? "", showUsage(j.usage), j.result ?? ""].join("\t"));
	} else {
		console.error("usage: node jobs.mjs queue ADDR FORMULA [...] | stop ADDR | fix ID... [--from THREAD] | ls [N] | land ID | tidy | root | why COMMIT [--repo DIR] [--json] | trailer MSGFILE [SOURCE]");
		process.exit(2);
	}
}
