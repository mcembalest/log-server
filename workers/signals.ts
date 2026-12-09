// What an agent's own signals say about it, read for events.ts: a wakeup it scheduled, a container still computing.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { CONTAINER } from "./jobs-shared.ts";

// The wakeup a Claude Code turn scheduled for itself (its ScheduleWakeup tool, after the turn's last prompt), read from
// the transcript's tail: { delaySeconds, reason } | undefined.
export const wakeupOf = (path) => {
	if (!path) return undefined;
	let lines;
	try {
		lines = readFileSync(path, "utf8").slice(-200_000).split("\n");
	} catch {
		return undefined;
	}
	let w;
	for (const line of lines) {
		let e;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		const c = e?.message?.content;
		if (e?.type === "user" && (typeof c === "string" || (Array.isArray(c) && !c.some((x) => x?.type === "tool_result")))) w = undefined;
		if (e?.type === "assistant" && Array.isArray(c)) for (const x of c) if (x?.type === "tool_use" && x.name === "ScheduleWakeup") w = x.input ?? {};
	}
	return w && { delaySeconds: Number(w.delaySeconds) || 0, reason: w.reason };
};
// Whether a job's container is computing: its processes other than the agent use more than BUSY_CPU % CPU together.
export const containerBusy = (name) =>
	new Promise((resolve) =>
		execFile(CONTAINER, ["exec", name, "ps", "-eo", "pcpu=,comm="], { timeout: 15_000 }, (err, out) => {
			if (err) return resolve(false);
			const cpu = String(out)
				.split("\n")
				.map((l) => l.trim().split(/\s+/))
				.filter(([, c]) => c && !/^(claude|ps|sh|bash)$/.test(c))
				.reduce((a, [p]) => a + (Number(p) || 0), 0);
			resolve(cpu > 20);
		}),
	);
