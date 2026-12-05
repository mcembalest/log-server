// The fixed list of mount sources (BRIEF-safegit-10). Every mount source of every container kind comes from here:
//   job     a contained worktree job and a checker (workers/contained): its worktree under the worktree root and its own
//           git dir, built by the Mac; a data-repo job (the same script; its record has data): the data repo's root,
//           whole (~/Artifacts), with its .git covered by an empty folder; and each one's scratch, brief copy
//           and transcript folder; a worktree job's (and a checker's) node_modules: ~/Code/log/node_modules, read-only;
//           a night routine job's folder, <log home>/vetdb/<night>/<name>, read-only (vetdbOf)
//   build   the worker image's build (workers/container/build.sh): its context, ~/Code/log/workers/container
// The image's run is the job kind (workers/contained).
//
// The class it closes (BRIEF-safegit-10; checker job 20261124-150057-.0): a mount source whose parent a container can
// write. The Mac hands `container run` a path, and the runtime opens it later, following any symlink on the way. If a
// folder on that path is writable from some container, that container can swap it for a symlink in between, and the
// next container then mounts any Mac folder (the checker: ~/Artifacts/Log rw -> ~/Library/LaunchAgents, 20/20). So:
//   - every source is one of these entries, at a fixed place under a folder no container writes (the Mac's home, its
//     log home, the worktree root, <log home>/contained/<id>, ~/.claude/projects, ~/Code/log), and is checked before
//     `container run` (check below: realpath of the source equals the entry, refused otherwise);
//   - workers/mountlint-check.mjs walks every source's parents up to / and fails if any is inside or equal to an rw mount of
//     any container kind (read from the code that builds the mounts), or if a source isn't here.
// So the check is not what keeps a swap out: no container can write any folder on a source's way. The check refuses a
// record or table that names anything else (a worktree outside the root, a --cwd turned into a repo path, a new line
// in a kind's table).
// A data-repo job's --cwd is only its working folder (-w), never a mount: a symlink there resolves inside the container,
// where only its mounts exist.
// Node only; no secret read, no outbound call.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { logHome, worktreeRoot } from "../places.mjs";

// The physical path (every symlink resolved), or undefined when it doesn't exist.
export const realOf = (p) => {
	try {
		return realpathSync(p);
	} catch {
		return undefined;
	}
};
// Claude Code's name for a working folder (workers/contained: tr -c 'a-zA-Z0-9' -).
export const projectName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, "-");
const DATA = ["Artifacts"];
// log's node_modules: the only source of a worktree job's <worktree>/node_modules mount (workers/contained).
export const nodeModules = (home = homedir()) => join(home, "Code", "log", "node_modules");

// The entries of a kind: [{ path, rw, what }], each path as configured (its physical path is the entry).
//   ctx.home: the Mac's home (default homedir()); ctx.logHome: the log home (a job's, the one
//   whose jobs/ holds its record); ctx.job: the job's record (kind job).
export const entries = (kind, ctx = {}) => {
	const home = ctx.home ?? homedir();
	const lh = ctx.logHome ?? logHome();
	const e = (path, rw, what) => ({ path, rw, what });
	if (kind === "build") return [e(join(home, "Code", "log", "workers", "container"), false, "the image's build context")];
	if (kind !== "job") throw new Error(`mountlist: no kind ${kind}`);
	const j = ctx.job ?? {};
	const id = String(j.id ?? "");
	if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(id)) return [];
	const own = join(lh, "contained", id);
	const out = [e(join(own, "scratch"), true, "its /scratch"), e(join(own, "brief"), false, "its brief copy")];
	// A night routine job's folder (night.mjs fillNight; BRIEF-night-stack-2), read-only at /vetdb: <log home>/vetdb/
	// <night>/<its name>, made and filled by the Mac before the set. No container writes vetdb or any parent of it.
	const v = vetdbOf(j, lh);
	if (v) out.push(e(v, false, "its night folder (/vetdb)"));
	if (j.data) {
		// The data repo, whole: the record's repo must be ~/Artifacts (by physical path).
		const r = DATA.map((d) => join(home, d)).find((p) => realOf(p) !== undefined && realOf(p) === j.data.repo);
		if (r) out.push(e(r, true, `the data repo ${basename(r)}`));
		out.push(e(join(own, "empty"), false, "its empty folder (the repo's .git cover)"));
		if (j.data.cwd) out.push(e(join(home, ".claude", "projects", projectName(j.data.cwd)), true, "its transcript folder"));
	} else if (j.worktree) {
		// Its worktree: <worktree root>/<repo>-<id>, one name; and its own git dir.
		const name = basename(String(j.worktree));
		if (name.endsWith(`-${id}`) && realOf(dirname(String(j.worktree))) === realOf(worktreeRoot())) {
			const wt = join(worktreeRoot(), name);
			out.push(e(wt, true, "its worktree"), e(join(own, "git"), true, "its git dir"));
			const pwt = realOf(wt);
			if (pwt) out.push(e(join(home, ".claude", "projects", projectName(pwt)), true, "its transcript folder"));
		}
		// log's dependencies (BRIEF-bench-rot-12), read-only, mounted at <worktree>/node_modules: the one fixed folder
		// ~/Code/log/node_modules, derived from nothing in the worktree, its .git file or the record. Its parents (~/Code/log,
		// ~/Code, ~) no container writes. Data-repo jobs don't get it.
		out.push(e(nodeModules(home), false, "log's node_modules"));
	}
	return out;
};

// A job's night folder (night.mjs), or undefined: its record's brief is <…>/vetdb/<YYYY-MM-DD>/<name>/brief.md (rexcel set
// --task, as the night routine sets it), <name> is the record's own name, and the record has no
// origin (an old record set from log's former contained shell has one). The folder is <log home>/vetdb/<night>/<name>:
// one per job, never the night's or vetdb itself.
export const VETDB_BRIEF = /\/vetdb\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9][A-Za-z0-9._-]*)\/brief\.md$/;
export const vetdbOf = (j, lh = logHome()) => {
	const m = VETDB_BRIEF.exec(String(j?.brief ?? ""));
	if (!m || m[2] !== j.name || j.origin) return undefined;
	return join(lh, "vetdb", m[1], m[2]);
};

// Check mounts against a kind's list: [{ mode: "rw" | "ro", src }]. Each source's physical path must be an entry's
// (an rw mount only an rw entry's). [] when all pass, else one line per refusal.
export const check = (kind, ctx, mounts) => {
	const list = entries(kind, ctx).map((x) => ({ ...x, real: realOf(x.path) })).filter((x) => x.real);
	const bad = [];
	for (const m of mounts) {
		const r = realOf(m.src);
		if (!r) {
			bad.push(`${m.src}: no such folder`);
			continue;
		}
		const hit = list.filter((x) => x.real === r);
		if (!hit.length) bad.push(`${m.src}${r !== resolve(m.src) ? ` (-> ${r})` : ""}: not in the fixed list of ${kind} mount sources (workers/mountlist.mjs)`);
		else if (m.mode === "rw" && !hit.some((x) => x.rw)) bad.push(`${m.src}: in the list read-only (${hit[0].what}), mounted read-write`);
	}
	return bad;
};

// CLI: node mountlist.mjs check KIND [--job JOB.json] [--home LOGHOME] MODE SRC [MODE SRC]...
//   exit 0 when every source passes, else 1 naming each refusal. Run just before `container run` / `container build`.
//   node mountlist.mjs list KIND [--job JOB.json] [--home LOGHOME]   the entries, "rw|ro<TAB>PATH<TAB>REAL"
//   node mountlist.mjs node-modules   the fixed source of a worktree job's node_modules mount (~/Code/log/node_modules)
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
	const [cmd, kind, ...rest] = process.argv.slice(2);
	const ctx = {};
	const pairs = [];
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--job") {
			const f = rest[++i];
			const { readFileSync } = await import("node:fs");
			try {
				ctx.job = JSON.parse(readFileSync(f, "utf8"));
			} catch (err) {
				console.error(`mountlist: ${f}: ${err.message}`);
				process.exit(2);
			}
			ctx.logHome = realOf(join(dirname(f), ".."));
		} else if (rest[i] === "--home") ctx.logHome = rest[++i];
		else pairs.push(rest[i]);
	}
	if (cmd === "node-modules") {
		console.log(nodeModules());
		process.exit(0);
	}
	if (cmd === "list" && kind) {
		for (const x of entries(kind, ctx)) console.log(`${x.rw ? "rw" : "ro"}\t${x.path}\t${realOf(x.path) ?? "-"}`);
		process.exit(0);
	}
	if (cmd !== "check" || !kind || pairs.length % 2) {
		console.error("usage: node mountlist.mjs check KIND [--job JOB.json] [--home LOGHOME] MODE SRC [MODE SRC]... | list KIND [...]");
		process.exit(2);
	}
	const mounts = [];
	for (let i = 0; i < pairs.length; i += 2) mounts.push({ mode: pairs[i], src: pairs[i + 1] });
	const bad = check(kind, ctx, mounts);
	for (const b of bad) console.error(`mountlist: ${b}`);
	process.exit(bad.length ? 1 : 0);
}
