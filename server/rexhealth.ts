// Is the Rex server there, and is it the same one? log outlives Rex restarts (it runs under launchd), so everything
// that holds a Rex connection (the engine, the events stream) waits for Rex and reconnects through this.
//
// Polls `rex server status --json` (never autostarting a server: a rival server at the app's socket would be worse
// than none) every few seconds. Emits "down" once when Rex stops answering, and "up" once when it answers again, with
// restarted: true when its instance_id changed (a new server process: every program in every block has ended, and
// the sessions came back as plain shells). A restart missed between two polls still reads as down then up.
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";

export const watchRex = ({ every = 3000, log = console.log } = {}) => {
	const rex = new EventEmitter();
	let up; // undefined until the first answer or miss
	let instance, version;
	const status = () =>
		new Promise((resolve) =>
			execFile("rex", ["server", "status", "--json", "--autostart=false"], { timeout: 4000 }, (err, out) => {
				try {
					resolve(err ? undefined : JSON.parse(out));
				} catch {
					resolve(undefined);
				}
			}),
		);
	const check = async () => {
		const s = await status();
		if (!s?.instance_id) {
			if (up !== false) {
				if (up) log("rex: server not answering; waiting for it");
				up = false;
				rex.emit("down");
			}
			return;
		}
		if (up && s.instance_id === instance) return;
		if (up) rex.emit("down"); // restarted between polls
		const restarted = instance !== undefined && s.instance_id !== instance;
		const from = version;
		[up, instance, version] = [true, s.instance_id, s.rex_version];
		if (restarted) log(`rex: server is back (${from} -> ${version}); reconnecting`);
		else if (from !== undefined) log("rex: server answering again");
		rex.emit("up", { restarted, from, version });
	};
	const loop = async () => {
		await check().catch((e) => log("rex: status check failed", e));
		setTimeout(loop, every).unref?.();
	};
	loop();
	rex.isUp = () => up === true;
	// Resolves once Rex answers (at once if it does now).
	rex.ready = () => (up ? Promise.resolve() : new Promise((r) => rex.once("up", r)));
	return rex;
};
