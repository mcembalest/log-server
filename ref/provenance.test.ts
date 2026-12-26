import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { makeProvenance, makeRefTrace, type ArtifactSummary, type RefProvenance } from "./provenance.ts";

async function serve(
	handler: ReturnType<typeof makeProvenance>,
	check: (get: (path: string, endpoint?: string) => Promise<Response>) => Promise<void>,
) {
	const server = createServer((req, res) => {
		void handler(req, res, new URL(req.url!, "http://localhost"), { json: (_, r, v) => r.end(JSON.stringify(v)) });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	try {
		await check((path, endpoint = "/api/ref/provenance") =>
			fetch(`http://127.0.0.1:${addr.port}${endpoint}?path=${encodeURIComponent(path)}`),
		);
	} finally {
		server.close();
		server.closeAllConnections();
	}
}

test("provenance resolves versioned file, catalog, artifacts, decisions/memory, threads and todos", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prov-"));
	try {
		const home = join(dir, "home");
		const refDir = join(home, "Ref");
		mkdirSync(join(refDir, "reading"), { recursive: true });
		const pdfPath = join(refDir, "reading", "shannon-1948-mathematical-theory.pdf");
		writeFileSync(pdfPath, "fake-pdf-bytes-v1");

		const dbPath = join(dir, "test.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE log_state (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (store, key));
			CREATE TABLE memory (id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, text TEXT NOT NULL, cites TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, by TEXT NOT NULL, "commit" TEXT, deleted INTEGER NOT NULL DEFAULT 0);
		`);
		db.prepare("INSERT INTO log_state VALUES ('ref-catalog', ?, ?)").run(
			"reading/shannon-1948-mathematical-theory.pdf",
			JSON.stringify({ section: "### Information theory\n", text: " — Claude Shannon, *A Mathematical Theory of Communication* (1948), BSTJ 27.\n", order: 1 }),
		);
		// Older memory revision and newer deleted revision should be ignored; decisions sorted first.
		db.prepare("INSERT INTO memory (topic, text, cites, at, by, deleted) VALUES (?, ?, ?, ?, ?, ?)").run(
			"projects/info", "older mentions shannon-1948-mathematical-theory", "[10]", 100, "agent", 0,
		);
		db.prepare("INSERT INTO memory (topic, text, cites, at, by, deleted) VALUES (?, ?, ?, ?, ?, ?)").run(
			"projects/info", "latest cites shannon-1948-mathematical-theory twice", "[11,12]", 200, "agent", 0,
		);
		db.prepare("INSERT INTO memory (topic, text, cites, at, by, deleted) VALUES (?, ?, ?, ?, ?, ?)").run(
			"decisions", "Decided entropy metric from shannon-1948-mathematical-theory", "[15]", 150, "agent", 0,
		);
		db.prepare("INSERT INTO memory (topic, text, cites, at, by, deleted) VALUES (?, ?, ?, ?, ?, ?)").run(
			"deleted-topic", "shannon-1948-mathematical-theory", "[]", 300, "agent", 1,
		);
		db.close();

		const arts: ArtifactSummary[] = [
			{ id: 101, title: "Entropy Memo", version: 4, path: "/tmp/entropy.md" },
			{ id: 102, title: "Unrelated", version: 1 },
		];
		const sources: Record<number, string> = {
			101: "See shannon-1948-mathematical-theory.pdf and shannon-1948-mathematical-theory.txt for proof.",
			102: "Nothing relevant here.",
		};
		let reads = 0;

		const handler = makeProvenance({
			dbPath,
			userHome: home,
			refDir,
			allowedRoots: [refDir],
			artifacts: () => arts,
			readArtifact: async (item) => {
				reads++;
				return sources[item.id];
			},
			mentions: async () => [{ thread: 1, title: "Main chat", count: 3, lastId: 99 }],
			allTodos: async () => [
				{ id: "done-1", text: "Archive shannon-1948-mathematical-theory", status: "done" },
				{ id: "act-1", text: "Verify claim", detail: "Check shannon-1948-mathematical-theory p.12", status: "active", owner: 101 },
			],
		});

		await serve(handler, async (get) => {
			const r = await get("~/Ref/reading/shannon-1948-mathematical-theory.pdf");
			assert.equal(r.status, 200);
			const body = (await r.json()) as RefProvenance;
			assert.equal(body.path, "~/Ref/reading/shannon-1948-mathematical-theory.pdf");
			assert.equal(body.stem, "shannon-1948-mathematical-theory");
			assert.ok(body.file && body.file.size === 17 && body.file.sha256.length === 12);
			assert.deepEqual(body.catalog, {
				key: "reading/shannon-1948-mathematical-theory.pdf",
				section: "Information theory",
				text: "Claude Shannon, *A Mathematical Theory of Communication* (1948), BSTJ 27.",
			});
			assert.deepEqual(body.artifacts, [{ id: 101, title: "Entropy Memo", version: 4, path: "/tmp/entropy.md", count: 2 }]);
			assert.equal(body.memory.length, 2);
			assert.equal(body.memory[0].topic, "decisions");
			assert.equal(body.memory[0].isDecision, true);
			assert.deepEqual(body.memory[0].cites, [15]);
			assert.equal(body.memory[1].topic, "projects/info");
			assert.deepEqual(body.memory[1].cites, [11, 12]);
			assert.deepEqual(body.threads, [{ thread: 1, title: "Main chat", count: 3, lastId: 99 }]);
			assert.deepEqual(body.todos.map((t) => t.id), ["act-1", "done-1"]);
			assert.equal(reads, 2);

			// Sibling .txt matches the same catalog entry by stem and reuses cached artifact sources.
			const r2 = await get("~/Ref/reading/shannon-1948-mathematical-theory.txt");
			assert.equal(r2.status, 200);
			const body2 = (await r2.json()) as RefProvenance;
			assert.equal(body2.catalog?.key, "reading/shannon-1948-mathematical-theory.pdf");
			assert.equal(reads, 2);

			// Generic README.md under a folder derives its stem from the parent folder, not "README".
			mkdirSync(join(refDir, "software", "cloudflare"), { recursive: true });
			writeFileSync(join(refDir, "software", "cloudflare", "README.md"), "# Cloudflare\n");
			const r3 = await get("~/Ref/software/cloudflare/README.md");
			assert.equal(r3.status, 200);
			const body3 = (await r3.json()) as RefProvenance;
			assert.equal(body3.stem, "cloudflare");

			// Outside ~/Ref or traversal is rejected with 400.
			assert.equal((await get("~/Code/secret.ts")).status, 400);
			assert.equal((await get("~/Ref/../.ssh/id_rsa")).status, 400);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("provenance handles fresh install with missing optional tables gracefully", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prov-fresh-"));
	try {
		const home = join(dir, "home");
		const refDir = join(home, "Ref");
		mkdirSync(join(refDir, "reading"), { recursive: true });
		writeFileSync(join(refDir, "reading", "fresh-2026-note.md"), "# Fresh\n");
		const dbPath = join(dir, "empty.sqlite");
		const db = new DatabaseSync(dbPath);
		db.close();

		const handler = makeProvenance({
			dbPath,
			userHome: home,
			refDir,
			allowedRoots: [refDir],
			artifacts: () => [],
			readArtifact: async () => undefined,
			mentions: async () => undefined,
			allTodos: async () => [],
		});

		await serve(handler, async (get) => {
			const r = await get("~/Ref/reading/fresh-2026-note.md");
			assert.equal(r.status, 200);
			const body = (await r.json()) as RefProvenance;
			assert.ok(body.file && body.file.sha256.length === 12);
			assert.equal(body.catalog, null);
			assert.deepEqual(body.artifacts, []);
			assert.deepEqual(body.memory, []);
			assert.deepEqual(body.threads, []);
			assert.deepEqual(body.todos, []);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("makeRefTrace resolves Library files under userHome even when dbPath lives in a separate state dir", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prov-trace-"));
	try {
		const userHome = join(dir, "user");
		const stateDir = join(userHome, ".log-server");
		const refDir = join(userHome, "Ref");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(join(refDir, "reading"), { recursive: true });
		const mdPath = join(refDir, "reading", "ord-2026-swarm-scaling.md");
		writeFileSync(mdPath, "# Swarm Scaling\n");

		const dbPath = join(stateDir, "log.sqlite");
		const db = new DatabaseSync(dbPath);
		db.close();

		const handler = makeRefTrace({
			dbPath,
			userHome,
			title: () => undefined,
			artifacts: () => [],
			readSnapshot: async () => undefined,
			allTodos: async () => [],
		});

		await serve(handler, async (get) => {
			const r1 = await get("~/Ref/reading/ord-2026-swarm-scaling.md");
			assert.equal(r1.status, 200);
			const b1 = (await r1.json()) as RefProvenance;
			assert.ok(b1.file && b1.file.size === 16 && b1.file.sha256.length === 12);

			const r2 = await get(mdPath);
			assert.equal(r2.status, 200);
			const b2 = (await r2.json()) as RefProvenance;
			assert.deepEqual(b2.file, b1.file);

			const r3 = await get("~/Ref/reading/ord-2026-swarm-scaling.md", "/api/library/provenance");
			assert.equal(r3.status, 200);
			const b3 = (await r3.json()) as RefProvenance;
			assert.deepEqual(b3.file, b1.file);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("provenance supports ~/.log-server/library as primary dir and resolves legacy ~/Ref paths via alias", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prov-libhome-"));
	try {
		const userHome = join(dir, "user");
		const stateDir = join(userHome, ".log-server");
		const libDir = join(stateDir, "library");
		mkdirSync(join(libDir, "reading"), { recursive: true });
		writeFileSync(join(libDir, "reading", "shannon-1948.md"), "# Communication\n");

		const dbPath = join(stateDir, "log.sqlite");
		const db = new DatabaseSync(dbPath);
		db.close();

		const handler = makeProvenance({
			dbPath,
			userHome,
			refDir: libDir,
			allowedRoots: [stateDir, libDir],
			artifacts: () => [],
			readArtifact: async () => undefined,
			mentions: async () => [],
			allTodos: async () => [],
		});

		await serve(handler, async (get) => {
			const r1 = await get("~/.log-server/library/reading/shannon-1948.md", "/api/library/provenance");
			assert.equal(r1.status, 200);
			const b1 = (await r1.json()) as RefProvenance;
			assert.equal(b1.path, "~/.log-server/library/reading/shannon-1948.md");
			assert.ok(b1.file && b1.file.size === 16);

			const r2 = await get("~/Ref/reading/shannon-1948.md", "/api/library/provenance");
			assert.equal(r2.status, 200);
			const b2 = (await r2.json()) as RefProvenance;
			assert.equal(b2.path, "~/.log-server/library/reading/shannon-1948.md");
			assert.deepEqual(b2.file, b1.file);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
