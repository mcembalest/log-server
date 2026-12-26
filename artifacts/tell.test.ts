import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArtifactIndex } from "./docs.ts";
import { resolveTarget, resolveTargetInfo, type ArtifactIndexView } from "./rooms.ts";
import { artifactExtension, executeTell, tellStep, tellTool } from "./tool.ts";
import { harnessText } from "../harness/prompt.ts";
import { mailbox } from "../harness/mail.ts";
import { Todos } from "../todos/todos.ts";

const IX: ArtifactIndexView = {
	root: 1,
	rooms: [
		{ id: 1, title: "Main chat", home: null },
		{ id: 17437, title: "Log", home: 1 },
		{ id: 25243, title: "UI", home: 17437 },
		{ id: 16712, title: "Library", home: 1 },
		{ id: 267519, title: "Code Mode", home: 1 },
		{ id: 328368, title: "Mesh", home: 1 },
	],
	items: [
		{ id: 40001, title: "Library notes", home: 16712 },
		{ id: 40002, title: "Picasso Draft A", home: 267519 },
		{ id: 40003, title: "Picasso Draft B", home: 267519 },
	],
};

test("resolveTarget handles numeric ids, exact names, slugs, unique prefixes, and room preference", () => {
	assert.equal(resolveTarget(IX, 267519), 267519);
	assert.equal(resolveTarget(IX, "267519"), 267519);
	assert.equal(resolveTarget(IX, "main"), 1);
	assert.equal(resolveTarget(IX, "Main Chat"), 1);
	assert.equal(resolveTarget(IX, "UI"), 25243);
	assert.equal(resolveTarget(IX, "ui"), 25243);
	assert.equal(resolveTarget(IX, "codemode"), 267519);
	assert.equal(resolveTarget(IX, "Code Mode"), 267519);
	assert.equal(resolveTarget(IX, "mesh"), 328368);
	// Room wins cleanly over artifact when exact title matches a room or unique room matches prefix
	assert.equal(resolveTarget(IX, "library"), 16712);
	assert.equal(resolveTarget(IX, "lib"), 16712);
});

test("resolveTarget rejects ambiguous or unknown targets clearly", () => {
	assert.throws(() => resolveTarget(IX, "Picasso Draft"), /ambiguous thread "Picasso Draft".*40002.*40003/);
	assert.throws(() => resolveTarget(IX, "nonexistent-thread"), /no thread matching "nonexistent-thread"/);
	assert.throws(() => resolveTarget(IX, "   "), /tell needs a thread id or name/);
});

test("tellTool is registered directly in artifactExtension and formats tellStep cleanly", () => {
	const names = (artifactExtension.tools ?? []).map((t: any) => t.name);
	assert.ok(names.includes("tell"), "tell tool should be registered on artifactExtension");
	assert.ok(names.includes("artifact"), "artifact tool should remain registered");
	assert.equal((tellTool as any).name, "tell");

	const step = tellStep({ id: "c1", name: "tell", arguments: { to: "codemode", text: "weave Iteration Depth" } });
	assert.equal(step.name, "tell");
	assert.equal(step.summary, "tell codemode (fyi)");
	assert.deepEqual(step.artifact, { action: "tell", id: "codemode", text: "weave Iteration Depth", call: "c1" });
});

test("harnessText removes the obsolete Nov 15 codemode replay timestamp-comment workaround", () => {
	const txt = harnessText({
		agent: { model: { provider: "google", id: "gemini-4-neon" } },
		harnesses: { describe: () => "Model: Gemini 4 Neon." },
		dbPath: "/tmp/log.sqlite",
		PORT: 4747,
		LAUNCHD: false,
		SERVER_LABEL: "test",
	});
	assert.doesNotMatch(txt, /replays the journaled tool results/i);
	assert.doesNotMatch(txt, /start every script with a unique comment/i);
	assert.match(txt, /call the tool directly/i);
});

const makeHarnessApi = (opts: {
	from?: number;
	callId?: string;
	getIndex: () => ArtifactIndexView;
	busyIds?: Set<number>;
	memo?: Map<string, unknown>;
	failOnceOnSubmit?: { pending: boolean };
}) => {
	const submits: { id: number; draft: any }[] = [];
	const details: any[] = [];
	const memoStore = opts.memo ?? new Map<string, unknown>();
	const busyIds = opts.busyIds ?? new Set<number>();
	const api = {
		conversationId: opts.from ?? 1,
		callId: opts.callId ?? "call-1",
		snapshot: async (doc: unknown) => {
			if (doc === ArtifactIndex) return opts.getIndex();
			if (doc === Todos) return { items: [] };
			return undefined;
		},
		conversation: async (id: number) => ({
			id,
			submit: async (draft: any) => {
				if (opts.failOnceOnSubmit?.pending) {
					opts.failOnceOnSubmit.pending = false;
					throw new Error("transient storage error");
				}
				const busy = busyIds.has(id);
				if (!busy && draft.whenIdle === "reject") {
					const err = new Error(`Conversation ${id} is idle`);
					err.name = "ConversationIdle";
					throw err;
				}
				submits.push({ id, draft });
				return { id: `sub-${submits.length}`, status: busy ? "queued" : "placed" };
			},
		}),
		memo: async (...args: unknown[]) => {
			const name = String(args[0]);
			if (memoStore.has(name)) return memoStore.get(name);
			if (args.length >= 3 && args[1] !== undefined) {
				memoStore.set(name, args[1]);
				return args[1];
			}
			return undefined;
		},
		details: async (d: unknown) => {
			details.push(d);
		},
	};
	return { api, submits, details, memoStore };
};

test("synthetic acceptance: busy thread queues routine FYI (no mid-turn steer) while explicit urgent correction steers only intended target", async () => {
	const busyIds = new Set([25243, 267519]); // both UI and Code Mode are busy
	const { api: fyiApi, submits: fyiSubmits, details: fyiDetails } = makeHarnessApi({
		from: 1,
		callId: "call-fyi",
		getIndex: () => IX,
		busyIds,
	});

	// 1. Default routine FYI to busy UI thread -> queues followUp, zero mid-turn steer, sibling Code Mode untouched.
	const fyiRes = await executeTell({ to: "ui", text: "note: keep sidebar density compact" }, fyiApi, {});
	assert.equal(fyiSubmits.length, 1);
	assert.equal(fyiSubmits[0].id, 25243);
	assert.equal(fyiSubmits[0].draft.whenBusy, "followUp");
	assert.equal(fyiSubmits[0].draft.whenIdle, "reject");
	assert.equal(fyiSubmits[0].draft.entry.data.how, "followUp");
	assert.equal(fyiSubmits[0].draft.entry.data.steer, undefined);
	const fyiOut = fyiRes.output[0].text;
	assert.match(fyiOut, /25243 \("UI"\)/);
	assert.match(fyiOut, /delivery: queued followUp, no mid-turn steer/);
	assert.match(fyiOut, /handling: pending/);
	assert.deepEqual(fyiDetails[0], { tell: { id: 25243, title: "UI", delivery: "queued_followUp", handling: "pending" } });

	// 2. Explicit urgent correction (steer: true) -> steers ONLY intended busy UI thread, Code Mode untouched.
	const { api: steerApi, submits: steerSubmits, details: steerDetails } = makeHarnessApi({
		from: 1,
		callId: "call-steer",
		getIndex: () => IX,
		busyIds,
	});
	const steerRes = await executeTell({ to: "ui", text: "stop: wrong branch, switch to main", kind: "ask", steer: true }, steerApi, {});
	assert.equal(steerSubmits.length, 1);
	assert.equal(steerSubmits[0].id, 25243);
	assert.equal(steerSubmits[0].draft.whenBusy, "steer");
	assert.equal(steerSubmits[0].draft.whenIdle, "reject");
	assert.equal(steerSubmits[0].draft.entry.data.how, "steer");
	assert.equal(steerSubmits[0].draft.entry.data.steer, true);
	const steerOut = steerRes.output[0].text;
	assert.match(steerOut, /25243 \("UI"\)/);
	assert.match(steerOut, /delivery: queued steer/);
	assert.match(steerOut, /handling: pending/);
	assert.deepEqual(steerDetails[0], { tell: { id: 25243, title: "UI", delivery: "queued_steer", handling: "pending", steer: true } });

	// Sibling busy thread 267519 received neither submission.
	assert.equal([...fyiSubmits, ...steerSubmits].filter((s) => s.id === 267519).length, 0);

	// tellStep formats steer flag cleanly.
	assert.equal(tellStep({ id: "c2", name: "tell", arguments: { to: "ui", text: "stop", kind: "ask", steer: true } }).summary, "tell ui (ask) steer");
});

test("idle target falls back to idempotent mailbox on routine FYI and wakes without mid-turn steer on now: true", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "log-tell-mail-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));

	const memo = new Map<string, unknown>();
	const { api: mailApi, submits: mailSubmits } = makeHarnessApi({
		from: 1,
		callId: "call-mail-1",
		getIndex: () => IX,
		busyIds: new Set(),
		memo,
	});
	const res1 = await executeTell({ to: "mesh", text: "summary for next wake", kind: "fyi" }, mailApi, {}, { home });
	assert.equal(mailSubmits.length, 0);
	assert.match(res1.output[0].text, /328368 \("Mesh"\)/);
	assert.match(res1.output[0].text, /delivery: mailbox; handling: pending next wake/);
	assert.equal(mailbox(328368, home).length, 1);
	assert.equal(mailbox(328368, home)[0].data.how, "mail");

	// Retrying the same callId does not duplicate the mailbox letter.
	await executeTell({ to: "mesh", text: "summary for next wake", kind: "fyi" }, mailApi, {}, { home });
	assert.equal(mailbox(328368, home).length, 1);

	// now: true wakes an idle target cleanly without setting steer.
	const { api: nowApi, submits: nowSubmits } = makeHarnessApi({
		from: 1,
		callId: "call-now-1",
		getIndex: () => IX,
		busyIds: new Set(),
	});
	const nowRes = await executeTell({ to: "mesh", text: "urgent check", kind: "ask", now: true }, nowApi, {}, { home });
	assert.equal(nowSubmits.length, 1);
	assert.equal(nowSubmits[0].draft.whenBusy, "followUp");
	assert.equal(nowSubmits[0].draft.whenIdle, undefined);
	assert.match(nowRes.output[0].text, /328368 \("Mesh"\)/);
	assert.match(nowRes.output[0].text, /delivery: placed\/wake; handling: pending/);
});

test("pins resolved target and requestId across retries even if titles rename or collide before retry", async () => {
	// Room-priority lookup resolves "library" -> room 16712 ("Library") unambiguously over artifact 40001 ("Library notes").
	assert.deepEqual(resolveTargetInfo(IX, "library"), { id: 16712, title: "Library", room: true });

	let currentIndex: ArtifactIndexView = {
		root: IX.root,
		rooms: IX.rooms!.map((r) => ({ ...r })),
		items: IX.items.map((i) => ({ ...i })),
	};
	const memo = new Map<string, unknown>();
	const failOnce = { pending: true };
	const { api, submits } = makeHarnessApi({
		from: 1,
		callId: "call-retry-lib",
		getIndex: () => currentIndex,
		busyIds: new Set([16712, 99999]),
		memo,
		failOnceOnSubmit: failOnce,
	});

	// Attempt 1 resolves "library" -> 16712, pins it in memo, then fails transiently during submit.
	await assert.rejects(() => executeTell({ to: "library", text: "keep pinned on retry", kind: "fyi" }, api, {}), /transient storage error/);
	assert.equal(submits.length, 0);

	// Before retry, room 16712 is renamed and a competing room "Library" (99999) is created.
	currentIndex = {
		root: IX.root,
		rooms: [
			...IX.rooms!.map((r) => (r.id === 16712 ? { ...r, title: "Docs Archive" } : { ...r })),
			{ id: 99999, title: "Library", home: 1 },
		],
		items: IX.items.map((i) => ({ ...i })),
	};

	// Retry stays pinned to 16712 (never retargets to 99999) and uses the pinned requestId.
	const retryRes = await executeTell({ to: "library", text: "keep pinned on retry", kind: "fyi" }, api, {});
	assert.equal(submits.length, 1);
	assert.equal(submits[0].id, 16712);
	assert.equal(submits[0].draft.requestId, "tell:1:call-retry-lib");
	assert.equal(submits[0].draft.whenBusy, "followUp");
	assert.match(retryRes.output[0].text, /16712 \("Docs Archive"\)/);
});
