// The pinned memory topics (briefs/BRIEF-memory-records.md, BRIEF-memory-rows.md): rows of log.sqlite's `pins` table.
// path is the topic plus ".md" (me/preferences.md for the topic me/preferences, memtable.mjs), as when topics were
// files. position orders them (the prompt takes them in order until the pin budget); `by` says who pinned.
//   pins(path PRIMARY KEY, position, at ms, by)
//   node ~/Code/log/pins.mjs add|rm <topic> | list     (LOG_HOME picks the home; a topic like me/preferences)
import { logHome } from "./places.mjs";
import { stateDb } from "./state.mjs";

const ready = new Set();
const db = (home = logHome()) => {
	const d = stateDb(home);
	if (!ready.has(home)) {
		d.exec("CREATE TABLE IF NOT EXISTS pins (path TEXT PRIMARY KEY, position INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL)");
		ready.add(home);
	}
	return d;
};

// The pinned paths, in order.
export const pinPaths = (home) =>
	db(home)
		.prepare("SELECT path FROM pins ORDER BY position, path")
		.all()
		.map((r) => r.path);
export const pinRows = (home) => db(home).prepare("SELECT path, position, at, by FROM pins ORDER BY position, path").all();

// Pins path at the end (a path already pinned keeps its place). Returns whether the rows changed.
export const addPin = (path, by = "max", home, at = Date.now()) =>
	db(home)
		.prepare("INSERT OR IGNORE INTO pins (path, position, at, by) SELECT ?1, coalesce(max(position), 0) + 1, ?2, ?3 FROM pins")
		.run(path, at, by).changes > 0;
export const removePin = (path, home) => db(home).prepare("DELETE FROM pins WHERE path = ?").run(path).changes > 0;

if (import.meta.url === `file://${process.argv[1]}`) {
	const [cmd, raw] = process.argv.slice(2);
	const { topicOf, readTopic, memoryDb } = await import("./memtable.mjs");
	const topic = topicOf(raw);
	if (cmd === "list") console.log(pinPaths().join("\n"));
	else if ((cmd === "add" || cmd === "rm") && topic) {
		if (cmd === "add" && !readTopic(memoryDb(), topic)) (console.log(`no live topic ${topic} (tools.memory { list })`), (process.exitCode = 1));
		else {
			const changed = cmd === "add" ? addPin(`${topic}.md`, "agent") : removePin(`${topic}.md`);
			console.log(`${cmd} ${topic}: ${changed ? "done" : "no change"}`);
		}
	} else (console.log("usage: node pins.mjs add|rm <topic, like me/preferences> | list"), (process.exitCode = 2));
}
