// Checks /api/view (view.mjs, briefs/BRIEF-view-state.md) on a throwaway server over a temp log.sqlite: PUT then GET
// round-trips, null deletes, an oversize value is refused with 400 and leaves the stored value as it was.
//   node web/scripts/view-state.mjs
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { handleView, KEYS_MAX, VALUE_MAX } from "../../view.mjs";

const home = mkdtempSync(join(tmpdir(), "view-state-"));
if (!home.includes("view-state-")) throw new Error(`no temp dir: ${home}`);
const body = (req) => new Promise((ok) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => ok(s)); });
const json = (_req, res, v) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
const server = createServer(async (req, res) => {
	const url = new URL(req.url, "http://x");
	if (!(await handleView(req, res, url, { json, body, home }))) res.writeHead(404).end();
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}/api/view`;
const put = (key, value) => fetch(base, { method: "PUT", body: JSON.stringify({ key, value }) }).then((r) => r.status);
const get = () => fetch(base).then((r) => r.json());

try {
	assert.deepEqual(await get(), {});
	assert.equal(await put("ref.open", { path: "~/Ref/reading/a.pdf", section: "Reading" }), 204);
	assert.equal(await put("library.view", { sort: "title", f: {} }), 204);
	assert.deepEqual((await get())["ref.open"], { path: "~/Ref/reading/a.pdf", section: "Reading" });
	assert.deepEqual((await get())["library.view"], { sort: "title", f: {} });

	assert.equal(await put("ref.open", null), 204);
	assert.equal("ref.open" in (await get()), false, "null deletes");

	assert.equal(await put("library.view", "x".repeat(VALUE_MAX)), 400, "oversize is refused");
	assert.deepEqual((await get())["library.view"], { sort: "title", f: {} }, "a refused PUT changes nothing");
	assert.equal(await fetch(base, { method: "PUT", body: "{not json" }).then((r) => r.status), 400);
	assert.equal(await put("", 1), 400, "a key is needed");

	// Past KEYS_MAX the oldest written go.
	for (let i = 0; i < KEYS_MAX + 5; i++) assert.equal(await put(`k${i}`, i), 204);
	const all = await get();
	assert.equal(Object.keys(all).length, KEYS_MAX);
	assert.equal("library.view" in all, false);
	assert.equal(all[`k${KEYS_MAX + 4}`], KEYS_MAX + 4);
	console.log("view-state: ok");
} finally {
	server.close();
	rmSync(home, { recursive: true, force: true });
}
