import test from "node:test";
import assert from "node:assert/strict";
import { extractBashCommand, parseBashSubcircuit } from "../web/src/lib/bash-subcircuit.ts";
import { parsePythonSubcircuit } from "../web/src/lib/python-subcircuit.ts";
import { extractFirstSqlPlan, parseSqlToPlan, type SqlPlanNode } from "../web/src/lib/sql-plan.ts";

const flattenOps = (n: SqlPlanNode): string[] => [n.op, ...n.children.flatMap(flattenOps)];

test("parses SELECT/JOIN/WHERE/GROUP BY/ORDER BY/LIMIT/UNION/DML into relational-algebra SqlPlans", () => {
	const sel = parseSqlToPlan(
		`WITH recent AS (SELECT id, kind FROM entries)
       SELECT e.kind, COUNT(*) AS n
       FROM entries e
       LEFT JOIN threads t ON e.thread = t.id
       WHERE e.id > 1000
       GROUP BY e.kind
       ORDER BY n DESC
       LIMIT 25`,
		"sqlite",
	);
	assert.ok(sel);
	const ops = flattenOps(sel.root);
	for (const expected of ["scan", "join", "filter", "agg", "sort", "project"]) {
		assert.ok(ops.includes(expected), `expected ${expected} in ${ops.join(",")}`);
	}

	const unionPlan = parseSqlToPlan("SELECT id FROM a WHERE x = 1 UNION ALL SELECT id FROM b WHERE y = 2", "duckdb");
	assert.equal(unionPlan?.root.op, "union");
	assert.equal(unionPlan?.root.children.length, 2);

	const upd = parseSqlToPlan("UPDATE todos SET status = 'done' WHERE id = 'x'", "sqlite");
	assert.equal(upd?.root.label, "UPDATE todos");
	assert.deepEqual(flattenOps(upd!.root), ["op", "filter", "scan"]);

	const del = parseSqlToPlan("DELETE FROM entries WHERE id < 10", "sqlite");
	assert.equal(del?.root.label, "DELETE entries");
	assert.deepEqual(flattenOps(del!.root), ["op", "filter", "scan"]);
});

test("unpacks nested Python heredoc with con.execute SQL inside for-loops and nested if/for blocks", () => {
	const cmd = `python3 - <<'PY'
import sqlite3, json
con = sqlite3.connect('/Users/test/.log-server/log.sqlite')
for eid, raw in con.execute("SELECT id, record FROM entries WHERE kind = 'log.assistant' ORDER BY id DESC LIMIT 400"):
    d = json.loads(raw)
    for part in d.get("parts", []):
        if part.get("type") == "tool-call":
            print(eid, part.get("name"))
for eid, raw in con.execute("SELECT id, record FROM entries WHERE kind = 'pi.toolResult' ORDER BY id DESC LIMIT 200"):
    d = json.loads(raw)
    if d.get("isError"):
        print("err", eid)
PY`;

	const stages = parseBashSubcircuit(cmd);
	assert.ok(stages);
	const sqlStages = stages.filter((s) => !!s.sqlPlan);
	assert.equal(sqlStages.length, 2);

	for (const s of sqlStages) {
		const ops = flattenOps(s.sqlPlan!.root);
		for (const expected of ["scan", "filter", "sort", "project"]) {
			assert.ok(ops.includes(expected), `expected ${expected} in ${ops.join(",")}`);
		}
	}

	const firstSqlIdx = stages.indexOf(sqlStages[0]);
	const firstForIdx = stages.findIndex((s) => s.kind === "loop" && s.opLabel.includes("eid"));
	assert.ok(firstForIdx > firstSqlIdx);
	assert.ok(stages[firstForIdx].from.includes(firstSqlIdx));
	assert.equal(stages[firstForIdx].edgeLabel, "rows");
	assert.ok((stages[firstForIdx].loopBodyIdxs?.length ?? 0) >= 3);

	const nestedForIdx = stages.findIndex((s) => s.kind === "loop" && s.opLabel.includes("part"));
	assert.ok(nestedForIdx > firstForIdx);
	assert.ok(stages[firstForIdx].loopBodyIdxs?.includes(nestedForIdx));
	assert.ok((stages[nestedForIdx].loopBodyIdxs?.length ?? 0) >= 1);
});

test("resolves Python SQL string variables passed into cur.execute(q) and handles >3 loops without cap", () => {
	const py = `
q = """
SELECT thread_id, COUNT(*) AS cnt
FROM entries
WHERE kind = 'log.user'
GROUP BY thread_id
ORDER BY cnt DESC
LIMIT 10
"""
rows = cur.execute(q).fetchall()
for i in range(4):
    print(i)
for j in ['a', 'b']:
    print(j)
for k in range(3):
    print(k)
for m in range(2):
    print(m)
`;
	const stages = parsePythonSubcircuit(py);
	const sql = stages.find((s) => !!s.sqlPlan);
	assert.ok(sql);
	assert.equal(sql.varName, "rows");
	assert.ok(flattenOps(sql.sqlPlan!.root).includes("agg"));
	const loops = stages.filter((s) => s.kind === "loop");
	assert.equal(loops.length, 4);
	assert.equal(loops[0].staticIterations, 4);
	assert.equal(loops[1].staticIterations, 2);
});

test("recursively unpacks direct sqlite3/duckdb CLI calls and nested bash -c loops containing SQL", () => {
	const direct = parseBashSubcircuit(
		`sqlite3 ~/.log-server/log.sqlite "SELECT id, kind FROM entries WHERE id > 50 ORDER BY id DESC LIMIT 10"`,
	);
	assert.ok(direct);
	assert.ok(direct.some((s) => !!s.sqlPlan && s.sqlPlan.engine === "sqlite"));

	const nested = parseBashSubcircuit(
		`bash -c 'for id in 10 20 30; do duckdb -c "SELECT * FROM events WHERE id = $id LIMIT 5"; done'`,
	);
	assert.ok(nested);
	const loop = nested.find((s) => s.kind === "loop");
	const sql = nested.find((s) => !!s.sqlPlan);
	assert.equal(loop?.staticIterations, 3);
	assert.equal(sql?.sqlPlan?.engine, "duckdb");
	assert.ok(loop?.loopBodyIdxs?.includes(nested.indexOf(sql!)));
});

test("dedupes SQL plans so loop headers and stdout gather nodes never duplicate embedded SQL", () => {
	const cmd = `python3 - <<'PY'
import sqlite3, json
con = sqlite3.connect('log.sqlite')
for eid, raw in con.execute("SELECT id, record FROM entries WHERE kind = 'log.user' LIMIT 50"):
    r = json.loads(raw)
    if r.get("ok"):
        print(eid)
    else:
        print("no", eid)
PY`;
	const stages = parseBashSubcircuit(cmd);
	assert.ok(stages);
	const sqlStages = stages.filter((s) => !!s.sqlPlan);
	assert.equal(sqlStages.length, 1);
	assert.equal(sqlStages[0].kind, "transform");
	assert.ok(stages.every((s) => s.kind !== "loop" || !s.sqlPlan));
	assert.ok(stages.every((s) => s.opClass !== "gather" || !s.sqlPlan));
});

test("extractBashCommand preserves escaped backticks and strips JS line continuations", () => {
	const src = String.raw`tools.bash({
  command: ` + "`" + String.raw`echo "=== status ===" && \
sqlite3 -readonly /tmp/app.sqlite "SELECT id, kind FROM entries LIMIT 5" && \
gh pr edit 1 --body-file - <<'EOF'
Fixes \`parser\` and \`layout\` bugs.
EOF` + "`" + `
})`;
	const cmd = extractBashCommand(src);
	assert.ok(cmd);
	assert.ok(cmd.includes("Fixes `parser` and `layout` bugs."), `escaped backticks chopped: ${cmd}`);
	assert.ok(!cmd.includes("\\ sqlite3") && !cmd.includes("\\\n"), `line continuation leaked: ${cmd}`);

	const stages = parseBashSubcircuit(cmd);
	assert.ok(stages);
	assert.ok(stages.some((s) => !!s.sqlPlan && s.sqlPlan.engine === "sqlite"), "sqlite3 after line continuation should unpack SqlPlan");
});

test("honors set -e fail-fast mode as sequential barriers instead of parallel fan-out", () => {
	const cmd = `set -euo pipefail
cd /tmp/project
.venv/bin/python3 scripts/build.py
python3 verify.py
"$CHROME" --headless=new --screenshot=/tmp/out.png http://localhost:3000
git add -A
git commit -m "build"`;
	const stages = parseBashSubcircuit(cmd);
	assert.ok(stages);
	// Every stage after the first must chain sequentially (only 1 root stage with empty `from`)
	const roots = stages.filter((s) => s.from.length === 0);
	assert.equal(roots.length, 1, `set -e script should have 1 root stage, got ${roots.length}`);
	// Quoted command name `"$CHROME"` should be stripped of surrounding quotes
	const chromeStage = stages.find((s) => s.opLabel.includes("CHROME"));
	assert.ok(chromeStage);
	assert.ok(!chromeStage.opLabel.startsWith('"'), `quoted opLabel leaked: ${chromeStage.opLabel}`);
});

test("unpacks semicolon-separated python3 -c one-liners and assert-only loop bodies", () => {
	const oneLiner = `echo "=== cfg ==="
python3 -c 'import json,os; d=json.load(open("config.json")); print(json.dumps(d))'
grep -n "port" server.ts | head -n 10`;
	const stages = parseBashSubcircuit(oneLiner);
	assert.ok(stages);
	assert.ok(stages.some((s) => s.opLabel === "json.load"), "python3 -c should unpack json.load");
	assert.ok(stages.some((s) => s.opLabel === "print"), "python3 -c should unpack print");
	assert.ok(!stages.some((s) => s.opLabel === "python3"), "python3 -c should not stay opaque");

	const pyAssert = `
for bad in ("secret", "token", "leak"):
    assert bad not in text, f"found {bad}"
print("OK")
`;
	const pyStages = parsePythonSubcircuit(pyAssert);
	const loop = pyStages.find((s) => s.kind === "loop");
	assert.ok(loop);
	assert.equal(loop.staticIterations, 3);
	assert.ok((loop.loopBodyIdxs?.length ?? 0) >= 1, "assert loop body must not be empty");
	assert.ok(pyStages.some((s) => s.opLabel === "assert"));
});

test("unpacks inline bun -e / node -e file I/O and parses SQL with CTEs, EXTRACT(FROM), COPY, and concat literals", () => {
	const bunCmd = `echo "---read---"
bun -e 'const d = await Bun.file("/tmp/in.json").json(); await Bun.write("/tmp/out.json", JSON.stringify(d));'
echo "---done---"
ls -la /tmp/out.json`;
	const stages = parseBashSubcircuit(bunCmd);
	assert.ok(stages);
	assert.ok(stages.some((s) => s.opLabel === "readFile"), "bun -e should unpack Bun.file");
	assert.ok(stages.some((s) => s.opLabel === "writeFile"), "bun -e should unpack Bun.write");

	// EXTRACT(EPOCH FROM ts) must NOT create a bogus scan("ts")
	const extractSql = parseSqlToPlan(
		"SELECT EXTRACT(EPOCH FROM created_at) AS sec, COUNT(*) FROM events WHERE status = 'ok' GROUP BY 1",
		"duckdb",
	);
	assert.ok(extractSql);
	const scans: string[] = [];
	const collectScans = (n: SqlPlanNode) => {
		if (n.op === "scan") scans.push(n.label);
		for (const c of n.children) collectScans(c);
	};
	collectScans(extractSql.root);
	assert.deepEqual(scans, ["events"]);

	// CTE with column list + outer WHERE/ORDER/LIMIT
	const cteSql = parseSqlToPlan(
		`WITH recent(id, kind) AS (SELECT id, kind FROM raw_events WHERE id > 100)
     SELECT kind, COUNT(*) AS n FROM recent WHERE kind != 'ping' GROUP BY kind ORDER BY n DESC LIMIT 5`,
		"sqlite",
	);
	assert.ok(cteSql);
	const ops = flattenOps(cteSql.root);
	for (const expected of ["scan", "filter", "agg", "sort", "project"]) {
		assert.ok(ops.includes(expected), `expected ${expected} in ${ops.join(",")}`);
	}

	// DuckDB COPY (...) TO 'file.parquet'
	const copySql = parseSqlToPlan("COPY (SELECT id, score FROM metrics WHERE score > 0.5) TO '/tmp/high.parquet'", "duckdb");
	assert.ok(copySql);
	assert.equal(copySql.root.op, "op");
	assert.ok(copySql.root.label.includes("COPY"));

	// Python implicit parenthesized string concatenation for SQL
	const pyConcat = `
q = (
    "SELECT id, status "
    "FROM jobs "
    "WHERE status = 'running' "
    "ORDER BY id DESC LIMIT 10"
)
rows = cur.execute(q).fetchall()
`;
	const pyStages = parsePythonSubcircuit(pyConcat);
	assert.ok(pyStages.some((s) => !!s.sqlPlan && s.varName === "rows"), "parenthesized concat SQL var should unpack");

	// Truncated JSON query fallback
	const truncPlan = extractFirstSqlPlan(`{"db":"/tmp/t.duckdb","query":"\\n SELECT id, kind FROM runs WHERE ok = 1 AND score > ...`, "duckdb");
	assert.ok(truncPlan);
});

