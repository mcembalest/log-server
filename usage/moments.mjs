// The Lifetime chart's moments are records (log_state store "moments", one per date; costhistory.mjs reads them), so the
// Usage thread edits them here, not in a file. Usage:
//   node usage/moments.mjs add <date> <title> [--kind life|build|tool|shock] [--note <text>]   (refuses a date that is there)
//   node usage/moments.mjs set <date> <title> [--kind ...] [--note ...]                        (add or replace)
//   node usage/moments.mjs rm <date>
//   node usage/moments.mjs list
// <date> is ISO (YYYY-MM-DD, or with a time: 2030-01-02T20:50) and is the record's key. LOG_HOME picks the home.
import { entries, get, set, stateDb } from "../server/state.mjs";

const KINDS = ["life", "build", "tool", "shock"];
const args = process.argv.slice(2);
const opt = (k) => {
	const i = args.indexOf(k);
	return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const kind = opt("--kind"), note = opt("--note");
const [cmd, date, title] = args;
const die = (m) => (console.error(`moments: ${m}`), process.exit(2));

if (cmd === "list") for (const [, m] of entries("moments")) console.log(`${m.date}  ${m.kind ?? "-"}  ${m.title}`);
else if ((cmd === "add" || cmd === "set") && date && title) {
	if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(date)) die(`date must be YYYY-MM-DD or YYYY-MM-DDTHH:MM, got ${date}`);
	if (kind && !KINDS.includes(kind)) die(`kind must be one of ${KINDS.join("|")}`);
	if (cmd === "add" && get("moments", date, undefined) !== undefined) die(`${date} is already a moment; use set to replace it`);
	set("moments", date, { date, title, ...(kind && { kind }), ...(note && { note }) });
	console.log(`moments: ${cmd} ${date} ${title}`);
} else if (cmd === "rm" && date) {
	const r = stateDb().prepare("DELETE FROM log_state WHERE store = 'moments' AND key = ?").run(date);
	if (!r.changes) die(`no moment at ${date}`);
	console.log(`moments: rm ${date}`);
} else die("usage: node usage/moments.mjs add|set <date> <title> [--kind k] [--note n] | rm <date> | list");
