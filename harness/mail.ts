// Messages between threads as mail (docs/threads.md): a tell joins the receiver's current work when it is busy, and
// otherwise waits in its mailbox (log_state "mail", key = conversation id) until it next wakes for another reason (the user,
// a job note, its daily round, an urgent tell). Waking a thread to read a message it could read later was 58% of
// log-thread spend (11-27..12-05). The sender marks a tell `now` when it can't wait (the user is waiting on the answer).
// When a thread wakes, the first request of its run delivers the mailbox as one third-person message steered into
// that run, so the mail lands in the transcript (log.sqlite) where it was read.
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import { del, entries, get, set } from "../server/state.ts";

const STORE = "mail";

export const mailbox = (cid, home) => get(STORE, String(cid), [], home);
export const post = (cid, letter, home) => set(STORE, String(cid), [...mailbox(cid, home), letter], home);
const take = (cid, home) => {
	const box = mailbox(cid, home);
	if (box.length) del(STORE, String(cid), home);
	return box;
};

// A mailbox no wake reaches would hold its letters forever (seen 12-06: AP's thread, which has no daily round, held a
// report for 24 h). So a letter older than maxAge is delivered with a wake of its own: mail bounds latency, not drops it.
export const sweepMail = ({ deliver, home, maxAge = 6 * 3_600_000, now = Date.now() }) => {
	for (const [cid, box] of entries(STORE, home)) {
		if (!Array.isArray(box) || !box.length || now - Math.min(...box.map((l) => l.at ?? now)) < maxAge) continue;
		const got = take(cid, home);
		Promise.resolve(deliver(cid, letters(got), got)).catch((e) => {
			console.error(`log: old mail for ${cid} not delivered; back in its mailbox:`, e?.message ?? e);
			for (const l of got) post(cid, l, home);
		});
	}
};

// One message holding every letter, oldest first.
export const letters = (box) =>
	box.length === 1
		? box[0].text
		: `${box.length} messages from other threads, read now:\n\n${box.map((l, i) => `${i + 1}. ${l.text}`).join("\n\n")}`;

// deliver(cid, text, box): submits the mail into the thread's running work (a steer). home: log's folder.
export const mailHook = ({ deliver, home }) =>
	hook(GenerationTask, {
		beforeRequest: async (_request, api) => {
			const cid = api.conversationId;
			const box = take(cid, home);
			if (box.length)
				Promise.resolve(deliver(cid, letters(box), box)).catch((e) => {
					console.error(`log: mail for ${cid} not delivered; back in its mailbox:`, e?.message ?? e);
					for (const l of box) post(cid, l, home);
				});
			return undefined;
		},
	});

// Wiring for log.ts: the hook for the harness, and a 10-minute sweep for old mail once the harness is open.
export const mailer = ({ conversation, kind, home, ctx }) => {
	const deliver = async (cid, text, box) =>
		(await conversation(Number(cid)))?.submit({ type: "input", content: text, entry: { kind, data: { text, at: Date.now(), by: "mail", letters: box.map((l) => l.data ?? { by: l.by, at: l.at }) } }, whenBusy: "steer" }, ctx);
	const sweep = () => { try { sweepMail({ deliver, home }); } catch (e) { console.log("log: mail sweep failed", e?.message ?? e); } };
	return { hook: mailHook({ home, deliver }), start: () => setInterval(sweep, 600_000).unref() };
};
