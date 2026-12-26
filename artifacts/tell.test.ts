import assert from "node:assert/strict";
import test from "node:test";
import { resolveTarget, type ArtifactIndexView } from "./rooms.ts";
import { artifactExtension, tellStep, tellTool } from "./tool.ts";
import { harnessText } from "../harness/prompt.ts";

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
