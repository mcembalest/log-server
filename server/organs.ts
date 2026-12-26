// Which thread plays each organ's part in this instance, from the config (organs.* in server/config.ts). A role
// with 0 / unset is undefined, and what would go to it goes to the main chat (MAIN) or nowhere, as each caller says.
//   log        the design memo's thread       workers   job notes and the sheet      todos   the shared list, gate answers
//   artifacts  artifacts and rooms            ref       the library                  usage   cost and flow
//   ui         the view, diagrams, explorer   memory    memory topics                room    the organs' room (organization)
// TZ: the instance's time zone, for day boundaries and stamps: LOG_TZ, else config system.tz, else the machine's.
import { bootstrapConfig, conf } from "./config.ts";
import { logHome, tilde } from "./places.ts";

export const MAIN = 1;
export const ROLES = ["log", "workers", "todos", "artifacts", "ref", "usage", "ui", "memory", "room"] as const;
const read = (home: string): Record<string, number> => {
	bootstrapConfig(home);
	const out: Record<string, number> = {};
	for (const r of ROLES) {
		const id = conf(`organs.${r}` as const, home);
		if (Number.isInteger(id) && id > 0) out[r] = id;
	}
	return out;
};
export const ORGANS = read(logHome());
export const ORGAN_THREADS = new Set(ROLES.map((r) => ORGANS[r]).filter((id) => id !== undefined));
// Each organ thread's name, by id (the main chat too), for reports.
export const ORGAN_NAMES: Record<number, string> = {
	[MAIN]: "main",
	...Object.fromEntries(ROLES.filter((r) => ORGANS[r]).map((r) => [ORGANS[r], ({ log: "Log", ui: "UI", room: "Log room", ref: "Library" } as Record<string, string>)[r] ?? r[0].toUpperCase() + r.slice(1)])),
};
export const TZ = process.env.LOG_TZ || conf("system.tz") || Intl.DateTimeFormat().resolvedOptions().timeZone;
// SQLite's 'localtime' (usage/views.sql) and Date's local methods follow the process's zone, so it is the instance's.
process.env.TZ = TZ;
// The instance's day: YYYY-MM-DD for a time, and the ms its midnight starts (daylight saving included).
export const localDay = (t = Date.now()) => new Date(t).toLocaleDateString("en-CA", { timeZone: TZ });
export const dayStartMs = (day: string): number => {
	const [y, m, d] = day.split("-").map(Number), guess = Date.UTC(y, m - 1, d);
	const off = (t: number) => t - Date.parse(new Date(t).toLocaleString("en-US", { timeZone: TZ, hourCycle: "h23" }) + " UTC");
	return guess + off(guess + off(guess));
};
// The view's copy, put into index.html as window.__log before the app runs.
export const instanceScript = () => `<script>window.__log=${JSON.stringify({ organs: ORGANS, tz: TZ, places: { library: tilde("library"), ref: tilde("library"), artifacts: tilde("artifacts") } })}</script>`;
