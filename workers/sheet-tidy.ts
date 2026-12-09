// The sheet shows only work in flight: a cel whose latest job closed HOLD_MS ago or more is removed (`rexcel rm`),
// by code, hourly. The Workers thread did this by hand on every job note, mostly in turns that ended '·' (Usage
// reaction mail-empty). The setter has the hold to follow up in the cel; a new set on it opens a new job.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseMacros } from "./jobs-store.ts";

export const HOLD_MS = 6 * 3600_000;
const REXCEL = fileURLToPath(new URL("../rexcel", import.meta.url));

// The addresses to remove: each formula's latest job (by set time) closed at least hold ago.
export const stale = (macros, jobs, now = Date.now(), hold = HOLD_MS) => {
	const latest = new Map();
	for (const j of jobs) if (j.addr && (j.set ?? 0) >= (latest.get(j.addr)?.set ?? -1)) latest.set(j.addr, j);
	return [...parseMacros(macros).keys()].filter((a) => {
		const j = latest.get(a);
		return j?.closed && now - j.closed >= hold;
	});
};

export const tidySheet = ({ home, jobs, log = console.log }) => {
	let macros = "";
	try {
		macros = readFileSync(`${home}/macros`, "utf8");
	} catch {
		return [];
	}
	const gone = stale(macros, jobs());
	for (const a of gone) {
		const r = spawnSync(REXCEL, ["rm", a], { encoding: "utf8", timeout: 30_000 });
		log(`sheet-tidy: rexcel rm ${a}: ${r.status === 0 ? "ok" : (r.stderr || r.stdout || "").trim().split("\n").at(-1)}`);
	}
	return gone;
};
