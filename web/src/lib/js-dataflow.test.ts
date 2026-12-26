import test from "node:test"
import assert from "node:assert/strict"
import type { CodemodeCall } from "@/components/CodemodeBox"
import { buildJsDataflow } from "@/lib/js-dataflow"
import { layoutCircuit } from "@/lib/dataflow-layout"
import { parseBashSubcircuit } from "@/lib/bash-subcircuit"
import { parseShowHint } from "@/lib/show-hint"

const mkCall = (id: number, name: string, args: string, extra?: Partial<CodemodeCall>): CodemodeCall => ({
  id,
  name,
  args,
  status: "ok",
  durationMs: 12,
  outputBytes: 256,
  ...extra,
})

test("resolves helper wrappers, nested member mutations, and loop batching with zero rt_* orphans", () => {
  const code = `
const run = async (cmd) => (await tools.bash({ command: cmd })).output;
const wt = "/tmp/demo-repo";
const files = ["a.ts", "b.ts", "c.ts"];
const out = {};
out.head = await run(\`git -C \${wt} rev-parse --short HEAD\`);
out.hits = {};
for (const f of files) {
  out.hits[f] = await run(\`git -C \${wt} grep -n todo -- \${f} | head -n 5\`);
}
out.docs = await run(\`git -C \${wt} ls-files docs/\`);
return out;
`
  const calls: CodemodeCall[] = [
    mkCall(1, "bash", '{"command":"git -C /tmp/demo-repo rev-parse --short HEAD"}'),
    mkCall(2, "bash", '{"command":"git -C /tmp/demo-repo grep -n todo -- a.ts | head -n 5"}'),
    mkCall(3, "bash", '{"command":"git -C /tmp/demo-repo grep -n todo -- b.ts | head -n 5"}'),
    mkCall(4, "bash", '{"command":"git -C /tmp/demo-repo grep -n todo -- c.ts | head -n 5"}'),
    mkCall(5, "bash", '{"command":"git -C /tmp/demo-repo ls-files docs/"}'),
  ]
  const g = buildJsDataflow(code, calls)
  assert.equal(g.parsed, true)
  assert.equal(g.nodes.filter((n) => n.id.startsWith("rt_")).length, 0, "no floating rt_* fallback nodes")
  const loopNode = g.nodes.find((n) => n.kind === "loop")
  assert.ok(loopNode)
  assert.equal(loopNode.staticIterations, 3)
  const loopBash = g.nodes.find((n) => n.kind === "tool" && n.batchCount === 3)
  assert.ok(loopBash, "loop bash site should absorb all 3 runtime iterations")
  assert.ok(g.returns.length >= 2, "mutated `out` object should wire to returns")
})

test("unwraps .catch(), JSON.parse(await tools.read()), object spreads, return-object calls, and ternary tool calls", () => {
  const code = `
const [a, b] = await Promise.all([
  tools.read({ path: "/tmp/a.txt" }),
  tools.read({ path: "/tmp/b.txt" }).catch(() => ""),
]);
const parsed = JSON.parse(await tools.read({ path: "/tmp/c.json" }));
const merged = {
  ...JSON.parse(await tools.read({ path: "/tmp/d1.json" })),
  ...JSON.parse(await tools.read({ path: "/tmp/d2.json" })),
};
const extra = parsed.hasMore ? await tools.read({ path: "/tmp/more.txt" }) : null;
return {
  a,
  b,
  merged,
  extra,
  tail: await tools.read({ path: "/tmp/tail.txt" }),
};
`
  const calls = [
    mkCall(1, "read", '{"path":"/tmp/a.txt"}'),
    mkCall(2, "read", '{"path":"/tmp/b.txt"}'),
    mkCall(3, "read", '{"path":"/tmp/c.json"}'),
    mkCall(4, "read", '{"path":"/tmp/d1.json"}'),
    mkCall(5, "read", '{"path":"/tmp/d2.json"}'),
    mkCall(6, "read", '{"path":"/tmp/more.txt"}'),
    mkCall(7, "read", '{"path":"/tmp/tail.txt"}'),
  ]
  const g = buildJsDataflow(code, calls)
  assert.equal(g.nodes.filter((n) => n.id.startsWith("rt_")).length, 0)
  assert.equal(g.nodes.filter((n) => n.kind === "tool" && n.toolName === "read").length, 7)
  assert.ok(g.nodes.some((n) => n.kind === "gate" && n.opClass === "branch"), "ternary tool call emits gate")
  assert.ok(g.returns.some((r) => r.key === "tail"), "return-object tool call wires return key")
})

test("handles nested Promise.all([Promise.all(map)]) and multi-hop scatter pipelines with full batching", () => {
  const code = `
const [passA, passB] = await Promise.all([
  Promise.all(itemsA.map((x) => models.classify(cls, { state: x, questions: qA }))),
  Promise.all(itemsB.map((x) => models.classify(cls, { state: x, questions: qB }))),
]);
const replays = await Promise.all(
  cases.map(async (c) => {
    const sys = await tools.read({ path: \`/tmp/\${c}-sys.txt\` });
    const usr = await tools.read({ path: \`/tmp/\${c}-usr.txt\` });
    return await tools.llm_query({ system: sys, prompt: usr });
  }),
);
return { passA, passB, replays };
`
  const calls: CodemodeCall[] = [
    mkCall(1, "models.classify", '{"q":"A1"}'),
    mkCall(2, "models.classify", '{"q":"A2"}'),
    mkCall(3, "models.classify", '{"q":"B1"}'),
    mkCall(4, "models.classify", '{"q":"B2"}'),
    mkCall(5, "read", '{"path":"/tmp/c1-sys.txt"}'),
    mkCall(6, "read", '{"path":"/tmp/c1-usr.txt"}'),
    mkCall(7, "llm_query", '{"prompt":"u1"}'),
    mkCall(8, "read", '{"path":"/tmp/c2-sys.txt"}'),
    mkCall(9, "read", '{"path":"/tmp/c2-usr.txt"}'),
    mkCall(10, "llm_query", '{"prompt":"u2"}'),
  ]
  const g = buildJsDataflow(code, calls)
  assert.equal(g.nodes.filter((n) => n.id.startsWith("rt_")).length, 0)
  assert.equal(g.nodes.filter((n) => n.kind === "tool" && n.toolName === "models.classify").length, 2)
  const llmNode = g.nodes.find((n) => n.kind === "tool" && n.toolName === "llm_query")
  assert.ok(llmNode)
  assert.equal(llmNode.batchCount, 2, "3-hop scatter llm_query should absorb both iterations")
})

test("binds pure JS for-of loop variables, wires literal returns, prefers full AST over truncated call.args, and lays out cleanly", () => {
  const code = `
const sqlRes = await tools.sql({
  db: "/tmp/demo.duckdb",
  query: \`
    SELECT id, kind, COUNT(*) AS n
    FROM events
    WHERE id > 100
    GROUP BY id, kind
    ORDER BY n DESC
    LIMIT 20
  \`,
});
const lines = sqlRes.output.split("\\n");
const kept = [];
for (const line of lines) {
  const idx = line.indexOf(":");
  if (idx > 0) kept.push(line.slice(0, idx));
}
await tools.bash({
  command: \`
    echo "=== step 1 ==="
    python3 -c 'import json; d=json.loads("{}"); print(d)'
    sqlite3 /tmp/demo.sqlite "SELECT id FROM jobs WHERE status = 'ok' LIMIT 5"
  \`,
});
return "ok";
`
  // Simulate truncated runtime call.args (as stored in log.sqlite)
  const calls: CodemodeCall[] = [
    mkCall(1, "sql", '{"db":"/tmp/demo.duckdb","query":"\\n SELECT id, kind, COUNT(*) AS n\\n FROM events...'),
    mkCall(2, "bash", '{"command":"\\n echo \\"=== step 1 ===\\"\\n python3 -c ...'),
  ]
  const g = buildJsDataflow(code, calls)
  assert.equal(g.nodes.filter((n) => n.id.startsWith("rt_")).length, 0)
  assert.ok(g.nodes.filter((n) => !!n.sqlPlan).length >= 2, "both tools.sql and sqlite3 inside bash should unpack full SqlPlans")
  const loop = g.nodes.find((n) => n.kind === "loop")
  assert.ok(loop)
  assert.ok(g.edges.some((e) => e.from === loop.id && e.kind === "control"), "JS for-of loop must wire body nodes")
  assert.ok(g.returns.length >= 1, "literal return should wire from final effect wave")

  // Verify layout invariants across desktop (560px) and mobile (350px)
  for (const w of [560, 350]) {
    const layout = layoutCircuit(g, w)
    assert.equal(layout.placedNodes.length, g.nodes.length)
    for (let i = 0; i < layout.placedNodes.length; i++) {
      const a = layout.placedNodes[i]
      assert.ok([a.x, a.y, a.w, a.h].every(Number.isFinite) && a.w > 0 && a.h > 0)
      assert.ok(a.x >= -1 && a.x + a.w <= layout.wd + 2)
      for (let j = i + 1; j < layout.placedNodes.length; j++) {
        const b = layout.placedNodes[j]
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        assert.ok(!(ox > 1 && oy > 1), `overlap at w=${w} between ${a.node.id} and ${b.node.id}`)
      }
    }
    for (const wire of layout.wires) {
      assert.ok(!wire.d.includes("NaN") && !wire.d.includes("Infinity"))
    }
  }
})

test("parseShowHint always honors @show: none / neither without heuristic overrides", () => {
  const withLoop = `// @show: none
const res = await tools.bash({ command: \`bun -e 'for (const x of [1,2]) console.log(x)'\` });
return res;`
  assert.deepEqual(parseShowHint(withLoop), { script: false, diagram: false })

  const withSys1 = `// @show: none
const out = await models.classify(m, { state: {}, questions: {} });
return out;`
  assert.deepEqual(parseShowHint(withSys1), { script: false, diagram: false })

  assert.deepEqual(parseShowHint(`// @options: {"show": "none"}\nfor (let i=0;i<3;i++){}`), { script: false, diagram: false })
  assert.deepEqual(parseShowHint(`// @show: diagram\nreturn 1;`), { script: false, diagram: true })
  assert.deepEqual(parseShowHint(`// @show: code\nreturn 1;`), { script: true, diagram: false })
  assert.deepEqual(parseShowHint(`// @show: both\nreturn 1;`), { script: true, diagram: true })
  assert.equal(parseShowHint(`const s = "// @show: none";\nreturn s;`), undefined)
})

test("unpacks nested bun -e TypeScript / JS + embedded SQL inside tools.bash into multi-stage subcircuits", () => {
  const bunScript = `
~/.bun/bin/bun -e '
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT: string = "/Users/demo/Code/log";
const DIRS: string[] = ["server", "workers", "harness", "artifacts"];
const files: string[] = [];
const walk = (d: string): void => {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      walk(p);
    } else if (/\\.ts$/.test(name)) {
      files.push(p);
    }
  }
};
for (const d of DIRS) {
  walk(join(ROOT, d));
}
const hits: string[] = [];
for (const f of files) {
  const txt = readFileSync(f, "utf8");
  const lines = txt.split("\\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^const\\s+([A-Z_]+)\\s*=\\s*(\\d+)/.exec(lines[i]);
    if (m) hits.push(m[1]);
  }
}
console.log(JSON.stringify({ count: hits.length }));
'
`
  const stages = parseBashSubcircuit(bunScript)
  assert.ok(stages && stages.length >= 6, `expected rich nested JS/TS stages, got ${stages?.length ?? 0}`)
  assert.ok(stages.some((s) => s.kind === "loop" && s.staticIterations === 4), "for (const d of DIRS) should carry staticIterations=4")
  assert.ok(stages.some((s) => s.opLabel === "walk" && s.opClass === "fn"), "helper walk() should unpack inside loop")
  assert.ok(stages.some((s) => s.opLabel === "readdir"), "readdirSync inside walk should unpack")
  assert.ok(stages.some((s) => s.opLabel === "readFile"), "readFileSync inside file loop should unpack")
  assert.ok(stages.some((s) => s.opLabel === "exec" && s.opClass === "regex"), "regex .exec inside inner loop should unpack")
  assert.ok(stages.some((s) => s.opLabel === "stdout"), "console.log should wire to stdout stage")

  // Also verify embedded SQL inside `node -e` / `bun -e` unpacks a full SqlPlan
  const sqlJs = `bun -e 'import { Database } from "bun:sqlite"; const db = new Database("log.sqlite"); const rows = db.prepare("SELECT id, kind FROM entries WHERE id > 10 LIMIT 5").all(); console.log(JSON.stringify(rows));'`
  const sqlStages = parseBashSubcircuit(sqlJs)
  assert.ok(sqlStages && sqlStages.some((s) => !!s.sqlPlan), "embedded SQL inside bun -e should produce a SqlPlan")

  // Verify end-to-end buildJsDataflow + layoutCircuit on a codemode block wrapping bun -e
  const code = `// @show: none
const res = await tools.bash({ command: \`${bunScript.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\` });
return res.output;`
  const g = buildJsDataflow(code, [mkCall(1, "bash", '{"command":"~/.bun/bin/bun -e ..."}')])
  assert.ok(g.nodes.length >= 7, `expected bash call to unpack nested TS subcircuit, got ${g.nodes.length} nodes`)
  const layout = layoutCircuit(g, 560)
  assert.equal(layout.placedNodes.length, g.nodes.length)
  for (const w of layout.wires) assert.ok(!w.d.includes("NaN") && !w.d.includes("Infinity"))
})
