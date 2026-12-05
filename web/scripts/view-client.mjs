// Checks web/src/lib/view.ts's client side with a fake localStorage and fetch (node strips the types):
// a lazily-loaded view's adopt seeds the server from the old key and removes it; a startup GET answering after a newer
// local PUT doesn't snap the view back.
//   node web/scripts/view-client.mjs
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const puts = [];
let release;
const gate = new Promise((ok) => (release = ok));
const serverState = { "nav.sort.memory": "name" };
globalThis.fetch = async (url, init) => {
	if (init?.method === "PUT") {
		const { key, value } = JSON.parse(init.body);
		puts.push([key, value]);
		return { ok: true, status: 204 };
	}
	await gate; // the startup GET answers late
	return { ok: true, json: async () => structuredClone(serverState) };
};

store.set("log.rawView", "1");
const { adopt, getView, setView, ready } = await import("../src/lib/view.ts");

// The race: a local write (already PUT) before the GET answers must win over the server's older value.
setView("nav.sort.memory", "date");
await new Promise((ok) => setTimeout(ok, 400)); // debounce fires, PUT goes out
assert.deepEqual(puts.at(-1), ["nav.sort.memory", "date"]);
release();
await ready;
assert.equal(getView("nav.sort.memory", null), "date", "newer local write beats the late GET");

// Lazy adopt after the server answered: no server value → seeded + old key removed; server value → wins, old key removed.
store.set("log-library-view", JSON.stringify({ sort: "title" }));
adopt("library.view", "log-library-view", JSON.parse);
assert.deepEqual(getView("library.view", null), { sort: "title" });
assert.equal(store.has("log-library-view"), false, "old key removed");
assert.deepEqual(puts.at(-1), ["library.view", { sort: "title" }], "seeded to the server");

store.set("old.fold", "stale");
serverState["fold"] = "x";
setView("fold", "kept");
adopt("fold", "old.fold", (s) => s);
assert.equal(getView("fold", null), "kept", "an existing value is not overwritten");
assert.equal(store.has("old.fold"), false, "old key removed either way");
console.log("view-client: ok");
process.exit(0);
