import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { ROOT as CLAUDE_PROJECTS, readSession, sessionsSince } from "../usage/claudecode.mjs";
import { openStore } from "../workers/jobs.mjs";
import { dataRootOf, HARD_FLAGS, hardEnv, inWritable, repoGuard, sealed, stagedGit } from "../workers/safegit.mjs";

// ---- Who wrote a file from outside ----
// Only evidence counts, cheapest sound kind first; with none the writer is unknown. Two kinds:
//   - a rexcel job: an agent job open around the write whose Claude Code transcript (found by the job's cel block, as
//     jobs.mjs's joinUsage finds it) has a file-writing tool call (Write, Edit, MultiEdit, NotebookEdit) on exactly
//     this path in the JOB_WINDOW before the file's mtime.
//     Exactly one such job, or it stays unknown.
//   - a git commit: the newest commit touching the path, committed at or after the write (git's time is in seconds),
//     within COMMIT_WINDOW, whose copy of the file is exactly this version's source. A commit usually comes after the
//     write, so an unknown version in a repo is looked at again (RECHECK) and its writer filled in once one lands. In
//     memory only: a restart in between leaves it unknown.
// The job is the better answer (who typed it, not who committed it), so it is tried first.
const JOB_WINDOW = 5 * 60_000;
const COMMIT_WINDOW = 15 * 60_000;
export const RECHECK = [15_000, 60_000, 3 * 60_000, COMMIT_WINDOW];
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const TAIL = 8 << 20;
// The lines of a session file's last TAIL bytes that hold `needle` (a JSON-escaped file name).
const tailLines = (file, needle) => {
	let fd;
	try {
		const size = statSync(file).size;
		const from = Math.max(0, size - TAIL);
		const buf = Buffer.alloc(size - from);
		fd = openSync(file, "r");
		readSync(fd, buf, 0, buf.length, from);
		return buf.toString("utf8").split("\n").filter((l) => l.includes(needle) && l.includes('"tool_use"'));
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};
// Same file: the same path, or (a symlinked dir) the same real path.
const samePath = (p, path) => {
	if (p === path) return true;
	try {
		return realpathSync(p) === realpathSync(path);
	} catch {
		return false;
	}
};
const wroteIn = (file, path, from, to, cwd) =>
	tailLines(file, JSON.stringify(basename(path)).slice(1, -1)).some((line) => {
		let j;
		try {
			j = JSON.parse(line);
		} catch {
			return false;
		}
		const at = Date.parse(j.timestamp);
		if (j.type !== "assistant" || !(at >= from && at <= to)) return false;
		return (j.message?.content ?? []).some(
			(c) =>
				c.type === "tool_use" &&
				WRITE_TOOLS.has(c.name) && (c.input?.file_path ?? c.input?.notebook_path) === path,
		);
	});
export const jobWriter = (path, mtime, { home, projects = process.env.REXCEL_CLAUDE_PROJECTS || CLAUDE_PROJECTS }) => {
	const from = mtime - JOB_WINDOW;
	const to = mtime + 5_000;
	const jobs = openStore(home)
		.all()
		.filter((j) => j.kind === "agent" && j.block && j.start && j.start <= to && (j.end ?? j.closed ?? Infinity) >= from);
	if (!jobs.length) return undefined;
	const files = sessionsSince(projects, from);
	const hits = jobs.filter((j) =>
		files.some((f) => readSession(f.path)?.blocks.has(j.block) && [f.path, ...f.sub].some((p) => wroteIn(p, path, from, to, j.cwd))),
	);
	return hits.length === 1 ? { kind: "job", id: hits[0].id, cel: hits[0].addr } : undefined;
};
// Never in a folder a container writes (a contained job's worktree or git dir: safegit.mjs sealed), and hardened
// (HARD_FLAGS) elsewhere. A file in ~/Artifacts (a container may write
// it) is looked up through safegit.mjs stagedGit (the data repo's own .git over a Mac-only staging tree; nothing of
// the tree read, so a nested repo there is never found); a file in any other folder a container writes gets no git at
// all (a repo found there would be the container's); elsewhere git runs in the file's folder past repoGuard.
// mk(rel, lit): the args, given the file as a revision path (rel) and as a pathspec (lit).
const git = (path, mk) => {
	const cwd = dirname(path);
	if (sealed(cwd)) return undefined;
	const d = dataRootOf(path);
	if (d) {
		const r = stagedGit(d.root, mk(d.rel, `:(literal)${d.rel}`), { timeout: 5_000, maxBuffer: 4 << 20 });
		return r.status === 0 ? r.stdout : undefined;
	}
	if (inWritable(cwd) || repoGuard(cwd)) return undefined;
	try {
		return execFileSync("git", [...HARD_FLAGS, ...mk(`./${basename(path)}`, basename(path))], { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 4 << 20, stdio: ["ignore", "pipe", "ignore"], env: hardEnv() });
	} catch {
		return undefined;
	}
};
export const commitWriter = (path, mtime, source) => {
	const [hash, ct] = (git(path, (_rel, lit) => ["log", "-1", "--format=%H%x09%ct", "--", lit]) ?? "").trim().split("\t");
	const at = Number(ct) * 1000;
	if (!hash || !(at >= Math.floor(mtime / 1000) * 1000 && at <= mtime + COMMIT_WINDOW)) return undefined;
	return git(path, (rel) => ["show", `${hash}:${rel}`]) === source ? { kind: "commit", hash } : undefined;
};
export const inRepo = (path) => git(path, () => ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
export const outsideWriter = (path, mtime, source, opts) => jobWriter(path, mtime, opts) ?? commitWriter(path, mtime, source);
