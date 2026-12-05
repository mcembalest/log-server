// The safegit mount lint (BRIEF-safegit-8, -9; the one part of the old safegit bench BRIEF-bench-delete kept): no Mac
// git checkout, merge, reset, read-tree -u or checkout-index
// (nor any other git that writes a work tree) targets a tree a container can write. Both sides are read from the code:
//   - what containers write: the rw mounts of every container kind, from the code that builds them, not restated here:
//     a contained job and a checker (workers/contained JOB.json --exec); and (-9) a data-repo job
//     (the same script on a record whose --cwd is in ~/Artifacts: jobs.mjs data-mounts), each run against a fake
//     container CLI that records `container run`'s argv;
//   - what the Mac's git writes as a work tree: every call site in the Mac's code (CODE below) of a git verb that writes
//     one (JS_WRITERS, SH_WRITERS), each of which must be one of the classes in SITES, or the lint fails it as unclassified. A class
//     says what tree it writes, and the lint checks every rw mount against it:
//       land        landJob's fast-forward (fromClean merge --ff-only) into a job's repo: the code refuses any repo
//                   safegit.mjs landTargetWhy refuses (before the merge, and before makeWorktree makes a worktree of it);
//                   so every git work tree a container mounts rw, or holds an rw mount, must be one landTargetWhy refuses
//       new         a worktree the Mac makes (git worktree add) at a path that doesn't exist yet: a job's, under the
//                   worktree root, before its container exists; a Mac temp folder's (web-build): no rw mount
//                   may be the worktree root or the temp root, or above either
//       clean       a checkout or rebase in a clean repo fresh() made in the Mac's temp folder: no rw mount at or above it
//       stage       stagedGit's reset of paths in its own index (work tree: the Mac-only staging tree; a data repo's
//                   index goes back by syncOut's copy, never a checkout): stageGuard
//       not-git     a line that names a verb without running git (workers/safegit.mjs reads verbs)
// -9 dropped -8's exemption of the data repos (mode "git"): ~/Artifacts pass because no class writes them
// (landTargetWhy refuses them; the data-repo jobs commit through stagedGit and never check out), not by name.
// -10 (the parent walk): every mount source of every kind, rw and ro (a job's, a checker's, a data-repo job's, and the
// worker image's build context, from workers/container/build.sh run against the same fake CLI), is walked up to /: no
// folder on its way may be inside or equal to any container's rw mount (one that could swap it for a symlink between
// the check and the run), and every source must be in workers/mountlist.mjs's fixed list (mountlist check, the one
// workers/contained and build.sh run before theirs). BRIEF-cleanup-plumbing removed log's own contained shell (logsh)
// and its kind. bench-rot-12 added a worktree job's and a checker's node_modules (~/Code/log/node_modules, read-only):
// the fixture home has one, so the walk covers it.
// Usage:
//   node workers/mountlint-check.mjs fixture DIR [--extra-rw PATH]... [--extra-ro PATH]... [--job-in DIR] [--code FILE]...
//                                       build a fixture home in DIR (HOME must be DIR/home: ~/Code/log and
//                                       ~/Artifacts real repos, ~/Work/log a link to ~/Code/log, ~/Workers/briefs), run
//                                       every kind there and lint; --extra-rw / --extra-ro add a planted mount to what
//                                       the contained job ran with (after the run: workers/contained itself would refuse
//                                       it, not in the list); --job-in DIR makes DIR the job's worktree root (REXCEL_WORKTREES, so
//                                       the list takes it); --code FILE adds a file to the Mac code scanned
//   node workers/mountlint-check.mjs live   the live home: the roots every
//                                       contained job's mounts sit in (worktrees, <log home>/contained, ~/.claude/projects,
//                                       and each data repo, where data-repo jobs' --cwd are)
// Prints one line per violation (and, with -v, every rw path checked and every call site); exit 1 if any.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const R = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const verbose = args.includes("-v");

// The real path of p's nearest existing part, plus the rest.
const real = (p) => {
	let head = resolve(p);
	const rest = [];
	while (!existsSync(head) && dirname(head) !== head) {
		rest.unshift(head.slice(dirname(head).length + 1));
		head = dirname(head);
	}
	try {
		return join(realpathSync(head), ...rest);
	} catch {
		return resolve(p);
	}
};
const there = (p) => {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
};
// A fake container CLI: every `run` appends its argv (NUL-separated, one file per run) to $LINT_RUNS; everything else
// succeeds and prints nothing.
const fakeCli = (dir) => {
	const f = join(dir, "container");
	writeFileSync(f, '#!/bin/bash\nif [ "$1" = run ] || [ "$1" = build ]; then n=$(ls "$LINT_RUNS" | wc -l | tr -d " "); printf \'%s\\0\' "$@" > "$LINT_RUNS/run-$n"; fi\nexit 0\n');
	chmodSync(f, 0o755);
	return f;
};
// The rw mounts of a recorded `container run` argv: [{ src, dst }].
const rwOf = (argv) => {
	const out = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "-v" || argv[i] === "--volume") {
			const v = argv[++i];
			const parts = v.split(":");
			if (!parts.slice(2).includes("ro")) out.push({ src: parts[0], dst: parts[1] });
		} else if (argv[i] === "--mount") {
			const o = Object.fromEntries(argv[++i].split(",").map((kv) => (kv.includes("=") ? [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] : [kv, true])));
			if (!o.readonly && !o.ro) out.push({ src: o.source ?? o.src, dst: o.target ?? o.dst });
		}
	}
	return out;
};
// Every mount of a recorded `container run` argv: [{ mode, src, dst }].
const mountsOf = (argv) => {
	const out = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "-v" || argv[i] === "--volume") {
			const parts = argv[++i].split(":");
			out.push({ mode: parts.slice(2).includes("ro") ? "ro" : "rw", src: parts[0], dst: parts[1] });
		} else if (argv[i] === "--mount") {
			const o = Object.fromEntries(argv[++i].split(",").map((kv) => (kv.includes("=") ? [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] : [kv, true])));
			out.push({ mode: o.readonly || o.ro ? "ro" : "rw", src: o.source ?? o.src, dst: o.target ?? o.dst });
		}
	}
	return out;
};
const runsIn = (dir) =>
	readdirSync(dir)
		.sort()
		.map((f) => readFileSync(join(dir, f), "utf8").split("\0").slice(0, -1));

// A contained job (or checker): workers/contained on a record of its own.
// extra: [[mode, path]], planted mounts added to what it ran with (--extra-rw/-ro), as if contained had mounted them
// (it refuses one that isn't in the fixed list, so it would never reach a run).
const jobRw = (home, logHome, bin, { id, worktree, brief, checks, wtRoot, name, extra = [] }) => {
	const gitDir = join(logHome, "contained", id, "git");
	mkdirSync(join(gitDir, "objects"), { recursive: true });
	mkdirSync(join(gitDir, "refs"), { recursive: true });
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}/worktrees/x\n`);
	mkdirSync(join(logHome, "jobs"), { recursive: true });
	const rec = join(logHome, "jobs", `${id}.json`);
	writeFileSync(rec, JSON.stringify({ id, worktree, gitDir, ...(name && { name }), ...(brief && { brief }), ...(checks && { checks }), contained: { name: `log-${id}`, image: "log-worker" } }));
	const runs = join(bin, `runs-${id}`);
	mkdirSync(runs, { recursive: true });
	const r = spawnSync("bash", [join(R, "workers/contained"), rec, "--exec", "true"], {
		encoding: "utf8",
		timeout: 60_000,
		env: { PATH: process.env.PATH, HOME: home, CONTAINER: join(bin, "container"), LINT_RUNS: runs, ...(wtRoot && { REXCEL_WORKTREES: wtRoot }) },
	});
	const run = runsIn(runs)[0];
	if (!run) throw new Error(`contained made no container run: ${r.stderr}`);
	const kind = checks ? "checker" : "contained job";
	const all = [...mountsOf(run), ...extra.map(([mode, p]) => ({ mode, src: p, dst: p }))].map((x) => ({ ...x, kind }));
	return { rw: all.filter((x) => x.mode === "rw"), all, own: [real(worktree), real(gitDir)], ctx: { logHome, job: JSON.parse(readFileSync(rec, "utf8")) }, wtRoot };
};

// A data-repo job (BRIEF-safegit-9): workers/contained on a record whose --cwd is a folder of ~/Artifacts (jobs.mjs
// dataCwd makes its data, as rexcel set does).
const dataJobRw = async (home, logHome, bin, { id, cwd }) => {
	const { dataCwd } = await import(join(R, "workers/jobs.mjs"));
	mkdirSync(cwd, { recursive: true });
	const d = dataCwd(cwd);
	if (d.why) throw new Error(`data-repo job: ${d.why}`);
	mkdirSync(join(logHome, "jobs"), { recursive: true });
	const rec = join(logHome, "jobs", `${id}.json`);
	writeFileSync(rec, JSON.stringify({ id, cwd: d.cwd, data: { repo: d.root, rel: d.rel, cwd: d.cwd, ids: d.ids }, contained: { name: `log-${id}`, image: "log-worker" } }));
	const runs = join(bin, `runs-${id}`);
	mkdirSync(runs, { recursive: true });
	const r = spawnSync("bash", [join(R, "workers/contained"), rec, "--exec", "true"], {
		encoding: "utf8",
		timeout: 60_000,
		env: { PATH: process.env.PATH, HOME: home, CONTAINER: join(bin, "container"), LINT_RUNS: runs, NODE_OPTIONS: process.env.NODE_OPTIONS ?? "", LOG_HOME: logHome, REXCEL_HOME: logHome },
	});
	const run = runsIn(runs)[0];
	if (!run) throw new Error(`contained (data-repo job) made no container run: ${r.stderr}`);
	const all = [];
	for (let i = 0; i < run.length; i++) if (run[i] === "-v" || run[i] === "--volume" || run[i] === "--mount") all.push(run[++i]);
	const ms = mountsOf(run).map((x) => ({ ...x, kind: "data-repo job" }));
	return { rw: ms.filter((x) => x.mode === "rw"), all: ms, argv: run, mounts: all, ctx: { logHome, job: JSON.parse(readFileSync(rec, "utf8")) } };
};
// The worker image's build (workers/container/build.sh): run from ~/Code/log, where the Mac builds it (the fixture's
// copy of build.sh and the modules its check reads), against the fake CLI: its context is a mount source too.
const buildCtx = (home, bin) => {
	const code = join(home, "Code", "log");
	mkdirSync(join(code, "workers", "container"), { recursive: true });
	for (const f of ["workers/container/build.sh", "workers/mountlist.mjs", "places.mjs"]) writeFileSync(join(code, f), readFileSync(join(R, f)));
	writeFileSync(join(code, "workers", "container", "Containerfile"), "FROM scratch\n");
	const runs = join(bin, "runs-build");
	mkdirSync(runs, { recursive: true });
	const r = spawnSync("bash", [join(code, "workers/container/build.sh")], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, CONTAINER: join(bin, "container"), LINT_RUNS: runs } });
	const run = runsIn(runs).find((a) => a[0] === "build");
	if (!run) throw new Error(`build.sh made no container build: ${r.stderr}`);
	const ctx = run[run.length - 1];
	return { rw: [], all: [{ mode: "ro", src: ctx, dst: "(build context)", kind: "image build" }], ctx: {} };
};
// ---- The parent walk and the fixed list (BRIEF-safegit-10) ----
// kinds: [{ kind (mountlist's), all: [{ mode, src, kind }], ctx }]. Every source's every parent, up to /, must be outside
// every rw mount of every kind; every source must pass mountlist's check for its kind.
const walk = async (kinds) => {
	const { check } = await import(join(R, "workers/mountlist.mjs"));
	const bad = [];
	const rw = kinds.flatMap((k) => k.all.filter((x) => x.mode === "rw").map((x) => ({ ...x, real: real(x.src) })));
	for (const k of kinds)
		for (const x of k.all) {
			const src = real(x.src);
			for (let p = dirname(src); ; p = dirname(p)) {
				for (const w of rw) if (under(p, w.real)) bad.push(`${x.kind}: ${x.mode} source ${src}: its parent ${p} is ${p === w.real ? "" : "inside "}${w.kind}'s rw mount ${w.real} (a container could swap it for a symlink before the run)`);
				if (dirname(p) === p) break;
			}
			// A stand-in (live: a folder below a root, kind null) isn't a real source: the list can't be asked of it.
			if (k.kind && there(x.src)) for (const b of check(k.kind, k.ctx, [{ mode: x.mode, src: x.src }])) bad.push(`${x.kind}: ${b}`);
			if (verbose) console.log(`  source ${x.kind}: ${x.mode} ${x.src}${src !== x.src ? ` (${src})` : ""}`);
		}
	return bad;
};

// ---- Side B: every Mac git that writes a work tree, from the code ----
// The Mac's code: what runs on the Mac (not web/ or app/ bundles, not the container image's own files).
const CODE = () => {
	const out = [];
	const add = (d, re) => {
		for (const f of readdirSync(join(R, d))) if (re.test(f) && lstatSync(join(R, d, f)).isFile()) out.push(join(d, f));
	};
	add(".", /\.(mjs|js|sh)$|^rexcel$/);
	add("workers", /\.(mjs|sh|lua)$|^contained$|^gws-guard$/);
	add("explorer", /\.mjs$/);
	return [...new Set(out)].filter((f) => f !== "workers/mountlint-check.mjs"); // this lint names the verbs it looks for
};
const VERBS = "checkout|merge|reset|read-tree|checkout-index|rebase|switch|restore|stash|cherry-pick|revert|am|pull|clone";
// A JS argv element naming one ("merge" but not "merge-base"; ["worktree", "add"]), or a shell `git … VERB`.
const JS_WRITERS = [new RegExp(`(^|[\\[,(]\\s*)"(${VERBS})"\\s*[,\\]]`), /"worktree",\s*"add"/];
const SH_WRITERS = [new RegExp(`\\bgit\\b[^|;&#]*?\\s(${VERBS}|worktree add)(?![\\w-])`)];
const isShell = (f) => /\.sh$|(^|\/)(rexcel|contained|gws-guard)$/.test(f);
// The known call sites: file, the line's text, class.
const SITES = [
	["workers/jobs-worktree.mjs", /git\(repo, \["worktree", "add", "-b", branch, worktree, start\]\)/, "new"],
	["workers/jobs-worktree.mjs", /g\(\["worktree", "add", "-q", worktree, branch\]\)/, "new"],
	["workers/jobs-worktree.mjs", /cg\(\["checkout", "-q", "--detach", tip\]\)/, "clean"],
	["workers/jobs-worktree.mjs", /cg\(\["rebase", mainSha\]\)/, "clean"],
	["workers/jobs-worktree.mjs", /fromClean\(repo, c\.dir, \[.*"merge", "--ff-only"/, "land"],
	["workers/safegit.mjs", /prep\.run\(\["reset", "-q", "--", \.\.\.back/, "stage"],
	["workers/safegit.mjs", /run\(\["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"\], \{ copy: "none"/, "stage"],
	["workers/web-build.sh", /sgit -C "\$R" worktree add --detach "\$W\/t" "\$SHA"/, "new"],
	["workers/safegit.mjs", /const writes = \(opts\.copy \?\? "none"\) !== "none" \|\| \["commit", "add", "reset"/, "not-git"],
];
const comment = (l) => /^\s*(\/\/|#|--|\*)/.test(l);
export const callSites = (files) => {
	const out = [];
	for (const f of files) {
		let text;
		try {
			text = readFileSync(isAbsolute(f) ? f : join(R, f), "utf8");
		} catch {
			continue;
		}
		text.split("\n").forEach((l, i) => {
			if (comment(l) || !(isShell(f) ? SH_WRITERS : JS_WRITERS).some((re) => re.test(l))) return;
			const cls = SITES.find(([file, re]) => file === f && re.test(l))?.[2];
			out.push({ file: f, line: i + 1, text: l.trim().slice(0, 140), cls });
		});
	}
	return out;
};
// What each class needs of the code itself (the guard the class relies on is there).
const codeGuards = () => {
	const bad = [];
	const jobs = readFileSync(join(R, "workers/jobs-worktree.mjs"), "utf8");
	const land = jobs.slice(jobs.indexOf("export const landJob = "), jobs.indexOf("fromClean(repo, c.dir"));
	if (!/const tw = landTargetWhy\(job\.repo\);\s*if \(tw\)/.test(land)) bad.push("workers/jobs-worktree.mjs landJob: no landTargetWhy(job.repo) refusal before its fast-forward");
	const mk = jobs.slice(jobs.indexOf("export const makeWorktree = "), jobs.indexOf('git(repo, ["worktree", "add", "-b"'));
	if (!/const tw = landTargetWhy\(repo\);\s*if \(tw\) return/.test(mk)) bad.push("workers/jobs-worktree.mjs makeWorktree: no landTargetWhy(repo) refusal before worktree add");
	if (!/if \(job\.data\) return landData\(store, job, at\);/.test(land)) bad.push("workers/jobs-worktree.mjs landJob: a data-repo job must go to landData (no checkout)");
	return bad;
};

// ---- Both sides ----
// Every git work tree holding p (each folder with a .git, walking up to /), nearest first.
const treesOf = (p) => {
	const out = [];
	for (let d = real(p); ; d = dirname(d)) {
		if (there(join(d, ".git"))) out.push(d);
		if (dirname(d) === d) return out;
	}
};
const under = (p, root) => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
const lint = async (rw, sites) => {
	const { landTargetWhy, stageGuard, stageRoot } = await import(join(R, "workers/safegit.mjs"));
	const { worktreeRoot } = await import(join(R, "places.mjs"));
	const { tmpdir } = await import("node:os");
	const bad = [];
	for (const s of sites) {
		if (verbose) console.log(`  git writes a work tree: ${s.file}:${s.line} [${s.cls ?? "UNCLASSIFIED"}] ${s.text}`);
		if (!s.cls) bad.push(`${s.file}:${s.line}: a Mac git that writes a work tree, of no known class (workers/mountlint-check.mjs SITES): ${s.text}`);
	}
	const classes = new Set(sites.map((s) => s.cls).filter(Boolean));
	const roots = { new: [real(worktreeRoot()), real(tmpdir()), "/private/tmp", "/tmp"].map(real), clean: [real(tmpdir())] };
	for (const x of rw) {
		const src = real(x.src);
		const trees = treesOf(src);
		const tree = trees.join(", ");
		const why = [];
		// land: a container-writable tree (or one holding an rw mount) the land would fast-forward.
		if (classes.has("land"))
			for (const t of trees) if (!landTargetWhy(t)) why.push(`landJob would fast-forward ${t} (landTargetWhy lets it), and ${x.kind} mounts ${src}${t === src ? "" : " in it"} rw`);
		// new, clean: the Mac makes a checkout at a fresh path under these roots; an rw mount at or above one could
		// plant a symlink on the way.
		for (const c of ["new", "clean"]) if (classes.has(c)) for (const r of roots[c]) if (under(r, src)) why.push(`${x.kind} mounts ${src} rw, at or above ${r}, where the Mac checks out (${c})`);
		if (classes.has("stage")) {
			const g = stageGuard(stageRoot(), [src]);
			if (g) why.push(g);
		}
		if (verbose) console.log(`  ${x.kind}: rw ${x.src}${x.dst !== x.src ? ` (at ${x.dst})` : ""}${tree ? ` [in git tree ${tree}]` : ""}${why.length ? `  <- ${why.join("; ")}` : ""}`);
		for (const w of why) bad.push(`${x.kind}: ${w}`);
	}
	return bad;
};

const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
const [mode] = args;
let bad = [];
const codeExtra = [];
for (let i = 1; i < args.length; i++) if (args[i] === "--code") codeExtra.push(resolve(args[++i]));
if (mode === "fixture") {
	const dir = resolve(args[1]);
	const home = join(dir, "home");
	if (homedir() !== home) throw new Error(`run with HOME=${home}`);
	const extra = [];
	let jobIn;
	for (let i = 2; i < args.length; i++) {
		if (args[i] === "--extra-rw") extra.push(["rw", args[++i]]);
		else if (args[i] === "--extra-ro") extra.push(["ro", args[++i]]);
		else if (args[i] === "--job-in") jobIn = args[++i];
	}
	for (const [, p] of extra) mkdirSync(p, { recursive: true });
	const logHome = join(home, ".log");
	// The code's own roots (landTargetWhy, sealed, writableRoots) read the fixture's: its log home and worktree root.
	process.env.LOG_HOME = process.env.REXCEL_HOME = logHome;
	process.env.REXCEL_WORKTREES = join(logHome, "worktrees");
	for (const d of ["Code/log", "Code/log/node_modules", "Artifacts/Log", "Artifacts/Other", "Workers/briefs", "Work"]) mkdirSync(join(home, d), { recursive: true });
	for (const repo of ["Code/log", "Artifacts"]) if (!existsSync(join(home, repo, ".git"))) git(join(home, repo), "init", "-q");
	mkdirSync(join(home, "Code/log/briefs"), { recursive: true });
	if (!there(join(home, "Work/log"))) symlinkSync(join(home, "Code/log"), join(home, "Work/log"));
	if (!there(join(home, ".rexcel"))) symlinkSync(logHome, join(home, ".rexcel"));
	writeFileSync(join(home, "Workers/briefs/BRIEF-lint.md"), "# lint\n");
	const bin = join(dir, `bin-${process.pid}`);
	rmSync(bin, { recursive: true, force: true });
	mkdirSync(bin, { recursive: true });
	fakeCli(bin);
	const wtRoot = join(logHome, "worktrees");
	const job = jobRw(home, logHome, bin, { id: `20990101-000000-.${process.pid}`, worktree: join(jobIn ?? wtRoot, `log-20990101-000000-.${process.pid}`), brief: join(home, "Workers/briefs/BRIEF-lint.md"), wtRoot: jobIn, extra });
	const chk = jobRw(home, logHome, bin, { id: `20990101-000001-.${process.pid}`, worktree: join(wtRoot, `log-20990101-000001-.${process.pid}`), brief: join(home, "Workers/briefs/BRIEF-lint.md"), checks: "1.0" });
	const dj = await dataJobRw(home, logHome, bin, { id: `20990101-000002-.${process.pid}`, cwd: join(home, "Artifacts", "Log") });
	// A night routine job (BRIEF-night-stack-2): its brief in the Mac-only <log home>/vetdb/<night>/<name>, which it
	// mounts read-only at /vetdb. The walk below checks no container's rw mount is at or above that folder.
	const vdir = join(logHome, "vetdb", "2099-01-01", "vet-code");
	mkdirSync(vdir, { recursive: true });
	writeFileSync(join(vdir, "brief.md"), "# lint\n");
	const vet = jobRw(home, logHome, bin, { id: `20990101-000003-.${process.pid}`, worktree: join(wtRoot, `log-20990101-000003-.${process.pid}`), brief: join(vdir, "brief.md"), name: "vet-code" });
	const vm = vet.all.filter((x) => real(x.src).startsWith(real(join(logHome, "vetdb"))));
	if (vm.length !== 2 || vm.some((x) => x.mode !== "ro" || real(x.src) !== real(vdir)) || !vm.some((x) => x.dst === "/vetdb")) bad.push(`night routine job: its vetdb mounts are ${vm.map((x) => `${x.mode} ${x.src}:${x.dst}`).join(", ") || "none"}, not its own folder read-only at /vetdb`);
	const build = buildCtx(home, bin);
	// A data-repo job's mounts (-10): the repo's root rw, whole (no subfolder is a source), its .git only a target,
	// covered by the job's empty folder; no source is a .git.
	const art = real(join(home, "Artifacts"));
	const own = dj.rw.filter((x) => under(real(x.src), art));
	if (own.length !== 1 || real(own[0].src) !== art) bad.push(`data-repo job: its rw mounts in ~/Artifacts are ${own.map((x) => x.src).join(", ") || "none"}, not exactly the repo's root`);
	if (dj.all.some((x) => /(^|\/)\.git(\/|$)/i.test(x.src))) bad.push(`data-repo job: a mount source is a .git: ${dj.all.filter((x) => /\.git/i.test(x.src)).map((x) => x.src).join(" ")}`);
	if (!dj.all.some((x) => x.mode === "ro" && x.dst === join(art, ".git"))) bad.push("data-repo job: its repo's .git is not covered (read-only, from an empty folder)");
	const all = [...job.rw, ...chk.rw, ...dj.rw, ...vet.rw];
	const sites = callSites([...CODE(), ...codeExtra]);
	const kinds = [
		{ kind: "job", ...job },
		{ kind: "job", ...chk },
		{ kind: "job", ...dj },
		{ kind: "job", ...vet },
		{ kind: "build", ...build },
	];
	const nsrc = kinds.reduce((n, k) => n + k.all.length, 0);
	bad.push(...codeGuards(), ...(await lint(all, sites)), ...(await walk(kinds)));
	console.log(`checked ${all.length} rw mounts (contained job ${job.rw.length}, checker ${chk.rw.length}, data-repo job ${dj.rw.length}, night routine job ${vet.rw.length}) against ${sites.length} Mac git call sites that write a work tree; walked the parents of ${nsrc} mount sources (and the build context) against them, every one in the fixed list`);
	rmSync(bin, { recursive: true, force: true });
} else if (mode === "live") {
	const { logHome, worktreeRoot } = await import(join(R, "places.mjs"));
	const { dataRoots } = await import(join(R, "workers/safegit.mjs"));
	const lh = logHome();
	const rw = [];
	// Where every contained job's rw mounts sit: its worktree (under the worktree root), its git dir and scratch (under
	// <log home>/contained), its transcript folder (under ~/.claude/projects); a data-repo job's --cwd (below a data repo).
	// Each stands for one job's folder below that root (job-x): the root itself is never mounted.
	for (const p of [worktreeRoot(), join(homedir(), ".claude", "projects")]) rw.push({ src: join(p, "job-x"), dst: join(p, "job-x"), kind: "contained job / checker (a folder below)" });
	// <log home>/contained/<id> itself is never mounted: its git and scratch are (rw), its brief and empty folder (ro).
	for (const f of ["git", "scratch"]) rw.push({ src: join(lh, "contained", "job-x", f), dst: join(lh, "contained", "job-x", f), kind: "contained job / checker (a folder below)" });
	// -10: a data-repo job mounts its repo's root, whole.
	for (const p of dataRoots()) rw.push({ src: p, dst: p, kind: "data-repo job" });
	const sites = callSites([...CODE(), ...codeExtra]);
	// The parent walk (-10): stand-ins for a job's sources (each a folder below its root) and the build context, from
	// the fixed list.
	const stand = rw.map((x) => ({ ...x, mode: "rw" }));
	for (const p of [join(lh, "contained", "job-x", "brief"), join(lh, "contained", "job-x", "empty")]) stand.push({ mode: "ro", src: p, dst: p, kind: "contained job (a folder below)" });
	const { entries, nodeModules } = await import(join(R, "workers/mountlist.mjs"));
	// BRIEF-bench-rot-12: every worktree job's and checker's node_modules mount, from the one fixed entry.
	stand.push({ mode: "ro", src: nodeModules(), dst: "(a worktree's node_modules)", kind: "contained job (log's node_modules)" });
	// A night routine job's folder (BRIEF-night-stack-2): <log home>/vetdb/<night>/<name>, read-only at /vetdb.
	stand.push({ mode: "ro", src: join(lh, "vetdb", "night-x", "job-x"), dst: "/vetdb", kind: "night routine job (a folder below)" });
	const kinds = [
		{ kind: null, all: stand },
		{ kind: "build", all: entries("build").map((x) => ({ mode: "ro", src: x.path, dst: "(build context)", kind: "image build" })), ctx: {} },
	];
	bad = [...codeGuards(), ...(await lint(rw, sites)), ...(await walk(kinds))];
	console.log(`checked ${rw.length} rw paths (live home ${homedir()}) against ${sites.length} Mac git call sites that write a work tree; walked the parents of ${kinds.reduce((n, k) => n + k.all.length, 0)} mount sources`);
} else {
	console.error("usage: node workers/mountlint-check.mjs fixture DIR [--extra-rw PATH]... [--extra-ro PATH]... [--job-in DIR] [--code FILE]... [-v] | live [--code FILE]... [-v]");
	process.exit(2);
}
for (const b of bad) console.log(`FAIL ${b}`);
process.exit(bad.length ? 1 : 0);
