// Trace check: is every todo's recorded history a behaviour of TodoLifecycle.tla?
// The record: every todo tool call in log.sqlite (its arguments, and its result to skip refused writes), replayed in
// order through the real merge (todos/todos.ts), gives each todo's status and gate after each write; the live list
// gives its full state now (parked, the user's tap, #ERR, star, cap, cost alert). Server-side steps (Tap, Expire, Park,
// Fail, Recover, CostGate, Star) leave no tool call, so up to HIDDEN unlogged steps may happen before each observation.
// Run: bun specs/tla/todo-trace.ts [--keep DIR] [--json]   (exit 0 all conform, 1 some don't, 2 no checker)
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { merge } from "../../todos/todos.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const ES = process.env.EVERYSTATE || "/opt/homebrew/bin/everystate";
const DB = process.env.LOG_DB || join(homedir(), ".log/log.sqlite");
const HIDDEN = 4;
const argv = process.argv.slice(2);
const keep = argv.includes("--keep") ? argv[argv.indexOf("--keep") + 1] : undefined;
const asJson = argv.includes("--json");
if (!existsSync(ES)) (console.log(`no everystate at ${ES}; set EVERYSTATE`), process.exit(2));

const db = new Database(DB, { readonly: true });
// Every todo call (assistant entries) and its result (tool-result entries), joined by the call id.
const calls = new Map();
for (const r of db
	.query(
		`SELECT e.id, e.conversation_id c, json_extract(j.value,'$.id') cid, json_extract(j.value,'$.arguments') args,
		        json_extract(e.record,'$.model[0].timestamp') at
		 FROM entries e, json_each(json_extract(e.record,'$.model[0].content')) j
		 WHERE json_extract(e.record,'$.kind')='pi.assistant' AND json_extract(j.value,'$.type')='toolCall' AND json_extract(j.value,'$.name')='todo'`,
	)
	.all())
	calls.set(r.cid, r);
const results = db
	.query(
		`SELECT id, conversation_id c, json_extract(record,'$.model[0].toolCallId') cid, json_extract(record,'$.model[0].content[0].text') text
		 FROM entries WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='todo' ORDER BY id`,
	)
	.all();
const live = JSON.parse(db.query(`SELECT r.content FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.kind='log.todos' AND d.owner_id=1 ORDER BY r.seq DESC LIMIT 1`).get()?.content ?? "{}");
db.close();

// Which writes were to the user's one list: those whose result lists at least two ids the main chat's results list.
const idsIn = (text) => new Set([...String(text ?? "").matchAll(/^\[[ >x!]\] ([A-Za-z0-9][\w.-]*)\./gm)].map((m) => m[1]));
const mainIds = new Set();
for (const r of results) if (r.c === 1) for (const id of idsIn(r.text)) mainIds.add(id);
const onMain = (r) => r.c === 1 || [...idsIn(r.text)].filter((id) => mainIds.has(id)).length >= 2;
// Writes from codemode (tools.todo inside a script) are nested tool tasks: their arguments are kept, their results
// are not, so a nested write counts as the user's list when its thread's direct writes were, and is never known refused.
const mainThreads = new Set(results.filter(onMain).map((r) => r.c));
const db2 = new Database(DB, { readonly: true });
const nested = db2
	.query(`SELECT id, conversation_id c, json_extract(record,'$.input.call.arguments') args, json_extract(record,'$.startedAt') at FROM tasks
	        WHERE kind='pi.tool' AND json_extract(record,'$.input.kind')='nested' AND json_extract(record,'$.input.call.name')='todo'
	          AND json_extract(record,'$.state.outcome.status')='completed'`)
	.all();
db2.close();
const steps = [
	...results.flatMap((r) => {
		const call = calls.get(r.cid);
		return call && !/^Refused/.test(r.text ?? "") && onMain(r) ? [{ id: r.id, c: r.c, args: call.args, at: call.at }] : [];
	}),
	...nested.filter((n) => mainThreads.has(n.c)).map((n) => ({ id: n.id, c: n.c, args: n.args, at: n.at })),
].sort((a, b) => a.id - b.id);

// Replay. Each todo's observations: after each write that changed it, {action, state: {status, gate}}.
let list = [];
const traces = new Map(); // id -> observations
const seen = (id) => traces.get(id) ?? (traces.set(id, [{ state: { status: "none" } }]), traces.get(id));
const obs = (t) => ({ status: t.status, gate: !!(t.gate && String(t.gate).trim()) });
let writes = 0;
for (const r of steps) {
	const call = r;
	let args;
	try {
		args = typeof call.args === "string" ? JSON.parse(call.args) : call.args;
	} catch {
		continue;
	}
	const patch = args.items == null && (args.set || args.drop);
	if (args.items == null && !patch) continue; // a read
	const old = list;
	const byId = new Map(old.map((t) => [t.id, t]));
	let next;
	const drops = new Set((args.drop ?? []).map(String));
	if (patch) {
		const built = [];
		for (const p of args.set ?? []) {
			const id = String(p.id);
			const { id: _i, ...fields } = p;
			const item = { ...(byId.get(id) ?? {}), ...fields, id };
			for (const k of Object.keys(item)) if (item[k] === null) delete item[k];
			if (!byId.has(id) && (!String(item.text ?? "").trim() || !item.status)) continue;
			built.push(item);
		}
		const done = new Map(merge(old, built, call.at ?? 0, r.c).map((t) => [t.id, t]));
		next = old.filter((t) => !drops.has(t.id)).map((t) => done.get(t.id) ?? t);
		for (const [id, t] of done) if (!byId.has(id)) next.push(t);
	} else {
		next = merge(old, args.items, call.at ?? 0, r.c);
		const sent = new Set(next.map((t) => t.id));
		for (const t of old) if (t.status === "done" && !sent.has(t.id) && !drops.has(t.id)) next.push(t);
	}
	writes++;
	const after = new Map(next.map((t) => [t.id, t]));
	for (const t of next) {
		const prev = byId.get(t.id);
		const a = obs(t);
		if (!prev) seen(t.id).push({ action: "Add", state: a, at: r.id });
		else if (JSON.stringify(obs(prev)) !== JSON.stringify(a)) seen(t.id).push({ action: "Write", state: a, at: r.id });
	}
	for (const t of old) if (!after.has(t.id)) seen(t.id).push({ action: "Drop", state: { status: "none" }, at: r.id });
	list = next;
}

// The live list's full state closes each trace (an item no longer on it closes at "none").
const now = new Map((live.items ?? []).map((t) => [t.id, t]));
const full = (t) => ({
	status: t.status,
	gate: !!(t.gate && String(t.gate).trim()),
	parked: !!t.parked,
	tap: t.pending ? "pending" : t.unhandled ? "unhandled" : "none",
	err: !!t.error,
	star: !!t.priority,
	cap: !!t.cap,
	alerted: !!t.costAlertAt,
});
for (const [id, t] of now) seen(id).push({ state: full(t), at: "live" });
for (const [id, tr] of traces) if (!now.has(id) && tr.at(-1).state.status !== "none") tr.push({ state: { status: "none" }, at: "live" });

// Check each trace.
const dir = keep ? (mkdirSync(keep, { recursive: true }), keep) : mkdtempSync(join(tmpdir(), "todo-trace-"));
const bad = [];
let ok = 0;
for (const [id, tr] of traces) {
	const file = join(dir, `${id.replace(/[^\w.-]/g, "_")}.jsonl`);
	writeFileSync(file, tr.map((o) => JSON.stringify(o)).join("\n") + "\n");
	const run = spawnSync(ES, ["conform", "-json", "-hidden", String(HIDDEN), "-trace", file, "-config", join(HERE, "TodoLifecycle.cfg"), join(HERE, "TodoLifecycle.tla")], { encoding: "utf8" });
	if (run.status === 0) ok++;
	else {
		let why = (run.stdout || run.stderr || "").trim();
		try {
			const j = JSON.parse(run.stdout);
			why = j.message ?? j.error ?? JSON.stringify(j).slice(0, 300);
			if (j.observation != null) why += ` (observation ${j.observation}: ${JSON.stringify(tr[j.observation] ?? tr[j.observation - 1])})`;
		} catch {}
		bad.push({ id, exit: run.status, why: why.slice(0, 400), file });
	}
}
const summary = { writes, todos: traces.size, conform: ok, nonconform: bad.length, bad };
if (asJson) console.log(JSON.stringify(summary, null, 1));
else {
	console.log(`todo trace check: ${writes} writes to the user's list replayed, ${traces.size} todos, ${ok} conform, ${bad.length} don't (traces in ${dir})`);
	for (const b of bad) console.log(`  ${b.id} (exit ${b.exit}): ${b.why}`);
}
process.exit(bad.length ? 1 : 0);
