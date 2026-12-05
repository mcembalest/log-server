import { execFile } from "node:child_process";
import { join } from "node:path";
import { localDay, MAIN, ORGANS } from "../server/organs.mjs";
import { thirdInput } from "../artifacts/docs.mjs";
import { get as getState } from "../server/state.mjs";

// The daily flow reading (usage/flow.mjs): from 06:00, once a day, a child stores the last 30 days
// (log_state "flow"), redraws ~/.log/media/log-flow-30d.png and prints the triggers that tripped; each is posted to the Usage
// thread as a third-person note. Nothing tripped, nothing posted. Plain code: it wakes the thread only on a trip.
const USAGE_THREAD = ORGANS.usage ?? MAIN;
let flowRunning = false;
export const startFlow = ({ dir, home, harness, ctx }) => {
	const runFlow = () => {
		const day = localDay();
		if (flowRunning || new Date().getHours() < 6 || getState("flow", day, undefined, home)) return;
		flowRunning = true;
		execFile(process.execPath, [join(dir, "usage/flow.mjs"), "--daily"], { timeout: 300_000, env: { ...process.env, LOG_HOME: home } }, async (e, out, err) => {
			flowRunning = false;
			if (e) return console.log("log: flow reading failed", err.trim() || e.message);
			try {
				const { notes } = JSON.parse(out.trim().split("\n").at(-1));
				if (!notes.length) return;
				const conv = await harness.conversation(USAGE_THREAD, ctx);
				if (!conv) throw new Error(`no thread ${USAGE_THREAD}`);
				for (const text of notes) await conv.submit({ ...thirdInput(text, "Usage (flow)"), whenBusy: "followUp" }, ctx);
			} catch (x) {
				console.log("log: flow notes failed", x.message);
			}
		});
	};
	runFlow();
	setInterval(runFlow, 600_000).unref();
};
