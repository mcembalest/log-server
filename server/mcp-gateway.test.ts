import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { WebhookSendRequest } from "@modelcontextprotocol/server/ext/events";
import { listener } from "./scoped-mcp.ts";
import { gateway } from "./mcp-gateway.ts";
import { loadGatewayConfig } from "./mcp-resource-auth.ts";

async function bind(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as { port: number }).port;
}

test("OAuth discovery and read-only transport through the real scoped Log listener", async t => {
	const home = mkdtempSync(tmpdir() + "/mcp-resource-");
	const grantsFile = home + "/mcp-grants.json";
	const db = new DatabaseSync(":memory:");
	const servers: Server[] = [];
	t.after(() => {
		for (const s of servers) s.close();
		db.close();
		rmSync(home, { recursive: true });
	});
	const clients = ["alpha","beta"].map(app => ({ app, clientId: "client-" + app, subject: "owner-" + app,
		localToken: randomBytes(32).toString("hex") }));
	const grants = clients.map(({ app, localToken }, i) => ({ app, threads: [2+i],
		sha256: createHash("sha256").update(localToken).digest("hex") }));
	const save = (rows: unknown) => writeFileSync(grantsFile, JSON.stringify(rows));
	save(grants);
	const old = process.env.LOG_MCP_EVENTS;
	process.env.LOG_MCP_EVENTS = "1";
	t.after(() => { if (old === undefined) delete process.env.LOG_MCP_EVENTS; else process.env.LOG_MCP_EVENTS = old; });
	db.exec("CREATE TABLE entries(id,conversation_id,commit_seq,record)");
	const harness = { conversation: () => ({ entries() {
		save([grants[1]]);
		return { items: [{ kind: "log.user", id: 4, data: { text: "withdrawn" } }] };
	} }) };
	const backend = listener({ home, harness } as any, () => ({ root: 1, rooms: [{ id: 2, title: "alpha" }, { id: 3, title: "beta" }], artifacts: [] }), db);
	servers.push(backend);
	const backendPort = await bind(backend);
	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const issuer = createServer((req, res) => {
		assert.equal(req.url, "/keys");
		assert.equal(req.headers.authorization, undefined);
		res.end(JSON.stringify({ keys: [jwk] }));
	});
	servers.push(issuer);
	const keyPort = await bind(issuer);
	const host = "gateway.example";
	const resource = "https://" + host + "/mcp";
	const configPath = home + "/gateway.json";
	writeFileSync(configPath, JSON.stringify({ resource, issuer: "https://issuer.example/",
		jwksUri: "https://issuer.example/keys", listenPort: 5511, backendPort, grantsFile, clients }), { mode: 0o600 });
	const config = loadGatewayConfig(configPath);
	chmodSync(configPath, 0o644);
	assert.throws(() => loadGatewayConfig(configPath));
	const proxy = gateway(config, createRemoteJWKSet(new URL("http://127.0.0.1:" + keyPort + "/keys")));
	servers.push(proxy);
	const port = await bind(proxy);
	const issue = (i: number, scope = "log.read", subject = clients[i].subject) => new SignJWT({
		client_id: clients[i].clientId, scope, sub: subject,
	}).setIssuer(config.issuer).setAudience(resource).setIssuedAt().setExpirationTime("5m").setProtectedHeader({ alg: "ES256", typ: "at+jwt" }).sign(privateKey);
	const [alpha, beta] = await Promise.all([issue(0), issue(1)]);
	const call = (token = "", path = "/mcp", body?: unknown, headers: Record<string,string> = {}) =>
		new Promise<{ status: number; raw: string; challenge?: string }>((resolve, reject) => {
			const req = request({ hostname: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST",
				headers: { host, "content-type": "application/json", ...(token && { authorization: "Bearer " + token }), ...headers } }, res => {
				let raw = "";
				res.setEncoding("utf8").on("data", part => { raw += part; }).on("end", () =>
					resolve({ status: res.statusCode!, raw, challenge: res.headers["www-authenticate"] }));
			});
			req.on("error", reject);
			req.end(typeof body === "string" ? body : JSON.stringify(body));
		});
	const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
	const tree = rpc("tools/call", { name: "thread_tree", arguments: {} });
	const blocked = await call("", "/mcp", tree);
	assert.equal(blocked.status, 401);
	assert.match(blocked.challenge!, /resource_metadata="https:\/\/gateway.example\/.well-known\/oauth-protected-resource\/mcp"/);
	for (const suffix of ["", "/mcp"]) {
		const metadata = await call("", "/.well-known/oauth-protected-resource" + suffix);
		assert.deepEqual(JSON.parse(metadata.raw), { resource, authorization_servers: [config.issuer], bearer_methods_supported: ["header"], scopes_supported: ["log.read"] });
	}
	const wrong = await call(await issue(0,"other"), "/mcp", tree);
	assert.equal(wrong.status, 403);
	assert.match(wrong.challenge!, /insufficient_scope/);
	assert.equal((await call(await issue(0, "log.read", clients[1].subject), "/mcp", tree)).status, 401);
	for (const path of ["/", "/api/mcp", "/api/health", "/mcp?token=x", "/mcp/"]) assert.equal((await call(alpha, path, tree)).status, 404);
	for (const headers of [{ origin: "https://attacker.example" }, { host: "elsewhere.example" }] as Record<string,string>[])
		assert.equal((await call(alpha, "/mcp", tree, headers)).status, 403);
	assert.equal((await call(alpha, "/mcp", "x".repeat(33000))).status, 413);
	assert.equal((await call(alpha, "/mcp", [tree])).status, 403);
	for (const request of [rpc("tools/call", { name: "message_submit" }), rpc("events/subscribe"), rpc("resources/read")])
		assert.equal((await call(alpha, "/mcp", request)).status, 403);
	const result = async (token: string, body: object, headers = {}) => {
		const r = await call(token, "/mcp", body, headers);
		assert.equal(r.status, 200);
		assert.ok(!r.raw.includes(token) && clients.every(c => !r.raw.includes(c.localToken)));
		return JSON.parse(r.raw.match(/^data: (.*)$/m)?.[1] ?? r.raw).result;
	};
	const init = await result(alpha, rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
	assert.equal(init.serverInfo.name, "log");
	const version = "2026-07-28";
	const _meta = { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} };
	assert.ok((await result(alpha, rpc("server/discover", { _meta }), { "MCP-Protocol-Version": version, "Mcp-Method": "server/discover" })).capabilities.tools);
	assert.equal((await result(alpha, rpc("tools/list"))).tools.length, 6);
	const eventMeta = { ..._meta, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } } };
	const poll = (thread: number) => result(alpha, rpc("events/poll", { _meta: eventMeta, name: "message.created", arguments: { thread } }),
		{ "MCP-Protocol-Version": version, "Mcp-Method": "events/poll", "Mcp-Name": "message.created" });
	assert.deepEqual((await poll(2)).events, []);
	assert.equal((await poll(3)), undefined);
	assert.equal((await result(alpha, rpc("tools/call", { ...tree.params, _meta }),
		{ "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": "thread_tree" })).structuredContent.threads[0].id, 2);
	const one = await result(alpha, tree, { "x-forwarded-for": "beta", "x-log-app": "beta" });
	assert.deepEqual(one.structuredContent.threads, [{ id: 2, title: "alpha", kind: "room" }]);
	assert.equal((await result(beta, tree)).structuredContent.threads[0].id, 3);
	assert.ok((await result(alpha, rpc("tools/call", { name: "atlas", arguments: { thread: 3 } }))).isError);
	const withdrawn = await call(alpha, "/mcp", rpc("tools/call", { name: "entry_read", arguments: { thread: 2, id: 4 } }));
	assert.equal(withdrawn.status, 401);
	assert.doesNotMatch(withdrawn.raw, /withdrawn/);
	save([{ ...grants[0], send: [2] }, grants[1]]);
	assert.equal((await call(alpha, "/mcp", tree)).status, 401);
	save([grants[1]]);
	assert.equal((await call(alpha, "/mcp", tree)).status, 401);
	assert.equal((await call(beta, "/mcp", tree)).status, 200);
	for (let i = 0; i < 62; i++) await call(alpha, "/mcp", tree);
	assert.equal((await call(alpha, "/mcp", tree)).status, 429);
	assert.equal((await call(beta, "/mcp", tree)).status, 200);
});

test("opt-in bidirectional OAuth gateway e2e: dynamic webhook prefix, pull/push exchange, anti-self-trigger, reply loop bound, and read-only enforcement", async t => {
	const home = mkdtempSync(tmpdir() + "/mcp-bidir-");
	const dbPath = home + "/log.sqlite";
	const grantsFile = home + "/mcp-grants.json";
	const servers: Server[] = [];
	const oldEnv = {
		events: process.env.LOG_MCP_EVENTS,
		webhooks: process.env.LOG_MCP_WEBHOOKS,
		followUp: process.env.LOG_MCP_FOLLOW_UP,
	};
	process.env.LOG_MCP_EVENTS = "1";
	process.env.LOG_MCP_WEBHOOKS = "1";
	process.env.LOG_MCP_FOLLOW_UP = "1";

	const ctx = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(dbPath),
		{ models: createModels({}), registry: createRegistry() }, ctx);
	const root = await harness.root(ctx);
	const synth = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
	const roDb = new DatabaseSync(dbPath, { readOnly: true });

	t.after(async () => {
		for (const s of servers) s.close();
		roDb.close();
		await harness.close(ctx);
		rmSync(home, { recursive: true, force: true });
		if (oldEnv.events === undefined) delete process.env.LOG_MCP_EVENTS; else process.env.LOG_MCP_EVENTS = oldEnv.events;
		if (oldEnv.webhooks === undefined) delete process.env.LOG_MCP_WEBHOOKS; else process.env.LOG_MCP_WEBHOOKS = oldEnv.webhooks;
		if (oldEnv.followUp === undefined) delete process.env.LOG_MCP_FOLLOW_UP; else process.env.LOG_MCP_FOLLOW_UP = oldEnv.followUp;
	});

	const clients = [
		{ app: "loggpt-synth", clientId: "client-loggpt", subject: "owner-synth", localToken: randomBytes(32).toString("hex"),
			scopes: ["log.read", "log.write", "log.events.webhook"] as const },
		{ app: "duet-synth", clientId: "client-duet", subject: "owner-synth", localToken: randomBytes(32).toString("hex"),
			scopes: ["log.read", "log.write"] as const },
		{ app: "readonly-synth", clientId: "client-ro", subject: "owner-synth", localToken: randomBytes(32).toString("hex") },
	];
	const sha = (tok: string) => createHash("sha256").update(tok).digest("hex");
	const callbackPrefix = "https://callbacks.example.com/mcp/";
	const dynamicCallback = callbackPrefix + "run-42";
	const webhookSecretBytes = randomBytes(32);
	const webhookSecret = "whsec_" + webhookSecretBytes.toString("base64");
	writeFileSync(grantsFile, JSON.stringify([
		{
			app: "loggpt-synth",
			sha256: sha(clients[0].localToken),
			threads: [synth.id],
			send: [synth.id],
			webhooks: { profile: "standard", urlPrefixes: [callbackPrefix], threads: [synth.id] },
		},
		{
			app: "duet-synth",
			sha256: sha(clients[1].localToken),
			threads: [synth.id],
			send: [synth.id],
		},
		{
			app: "readonly-synth",
			sha256: sha(clients[2].localToken),
			threads: [synth.id],
		},
	]), { mode: 0o600 });

	let challenges = 0;
	const deliveries: WebhookSendRequest[] = [];
	const deliveryWaiters: Array<(req: WebhookSendRequest) => void> = [];
	const waitDelivery = (timeoutMs = 10000) => new Promise<WebhookSendRequest>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Timed out waiting for webhook delivery")), timeoutMs);
		deliveryWaiters.push(req => { clearTimeout(timer); resolve(req); });
	});
	const backend = listener(
		{ home, harness, ctx } as any,
		() => ({ root: root.id, rooms: [{ id: synth.id, title: "synth-bidir" }], artifacts: [] }),
		roDb,
		async (req) => {
			assert.equal(req.trusted, false);
			const parsed = JSON.parse(req.body);
			if (parsed.type === "verification") {
				challenges++;
				return { status: 200, body: req.body };
			}
			deliveries.push(req);
			deliveryWaiters.shift()?.(req);
			return { status: 200, body: "" };
		},
	);
	servers.push(backend);
	const backendPort = await bind(backend);

	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const issuer = createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] })));
	servers.push(issuer);
	const keyPort = await bind(issuer);

	const host = "bidir.example";
	const resource = "https://" + host + "/mcp";
	const configPath = home + "/gateway.json";
	writeFileSync(configPath, JSON.stringify({
		resource, issuer: "https://issuer.example/", jwksUri: "https://issuer.example/keys",
		listenPort: 5512, backendPort, grantsFile, clients,
	}), { mode: 0o600 });
	const config = loadGatewayConfig(configPath);
	const proxy = gateway(config, createRemoteJWKSet(new URL("http://127.0.0.1:" + keyPort + "/keys")));
	servers.push(proxy);
	const port = await bind(proxy);

	const issue = (idx: number, scope: string) => new SignJWT({
		client_id: clients[idx].clientId, scope, sub: clients[idx].subject,
	}).setIssuer(config.issuer).setAudience(resource).setIssuedAt().setExpirationTime("5m")
		.setProtectedHeader({ alg: "ES256", typ: "at+jwt" }).sign(privateKey);
	const [tokLoggpt, tokLoggptRo, tokDuet, tokReadOnly] = await Promise.all([
		issue(0, "log.read log.write log.events.webhook"),
		issue(0, "log.read"),
		issue(1, "log.read log.write"),
		issue(2, "log.read"),
	]);

	const call = (token = "", path = "/mcp", body?: unknown, headers: Record<string, string> = {}) =>
		new Promise<{ status: number; raw: string; challenge?: string }>((resolve, reject) => {
			const req = request({
				hostname: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST",
				headers: { host, "content-type": "application/json", ...(token && { authorization: "Bearer " + token }), ...headers },
			}, res => {
				let raw = "";
				res.setEncoding("utf8").on("data", part => { raw += part; }).on("end", () =>
					resolve({ status: res.statusCode!, raw, challenge: res.headers["www-authenticate"] }));
			});
			req.on("error", reject);
			req.end(typeof body === "string" ? body : JSON.stringify(body));
		});
	const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
	const ok = async (token: string, body: object, headers: Record<string, string> = {}) => {
		const r = await call(token, "/mcp", body, headers);
		assert.equal(r.status, 200, r.raw);
		return JSON.parse(r.raw.match(/^data: (.*)$/m)?.[1] ?? r.raw).result;
	};
	const version = "2026-07-28";
	const eventsMeta = {
		"io.modelcontextprotocol/protocolVersion": version,
		"io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
	};
	const modernHeaders = (method: string, name?: string) => ({
		"MCP-Protocol-Version": version,
		"Mcp-Method": method,
		...(name ? { "Mcp-Name": name } : {}),
	});

	// 1. Metadata advertises only configured opt-in scopes.
	const meta = JSON.parse((await call("", "/.well-known/oauth-protected-resource/mcp")).raw);
	assert.deepEqual(meta.scopes_supported, ["log.read", "log.write", "log.events.webhook"]);

	// 2. Read-only principal & read-only token are strictly enforced with 403 insufficient_scope,
	// and mismatched Mcp-Method / Mcp-Name headers are rejected with 403.
	assert.equal((await call(tokLoggpt, "/mcp", rpc("tools/call", { name: "thread_tree", arguments: {} }),
		{ "MCP-Protocol-Version": version, "Mcp-Method": "events/list" })).status, 403);
	assert.equal((await call(tokLoggpt, "/mcp", rpc("tools/call", { name: "thread_tree", arguments: {} }),
		{ "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": "message_submit" })).status, 403);
	assert.deepEqual((await ok(tokReadOnly, rpc("tools/call", { name: "thread_tree", arguments: {} }))).structuredContent.threads,
		[{ id: synth.id, title: "synth-bidir", kind: "room" }]);
	for (const [tok, body, expectedScope] of [
		[tokReadOnly, rpc("tools/call", { name: "message_submit", arguments: { thread: synth.id, nonce: "ro1", kind: "send", text: "blocked" } }), "log.write"],
		[tokReadOnly, rpc("tools/call", { name: "message_status", arguments: { thread: synth.id, nonce: "ro1" } }), "log.write"],
		[tokReadOnly, rpc("events/subscribe", { _meta: eventsMeta, name: "message.created", arguments: { thread: synth.id }, delivery: { mode: "webhook", url: dynamicCallback, secret: webhookSecret } }), "log.events.webhook"],
		[tokDuet, rpc("events/subscribe", { _meta: eventsMeta, name: "message.created", arguments: { thread: synth.id }, delivery: { mode: "webhook", url: dynamicCallback, secret: webhookSecret } }), "log.events.webhook"],
		[tokLoggptRo, rpc("tools/call", { name: "message_submit", arguments: { thread: synth.id, nonce: "ro2", kind: "send", text: "blocked" } }), "log.write"],
		[tokLoggptRo, rpc("events/subscribe", { _meta: eventsMeta, name: "message.created", arguments: { thread: synth.id }, delivery: { mode: "webhook", url: dynamicCallback, secret: webhookSecret } }), "log.events.webhook"],
	] as const) {
		const res = await call(tok, "/mcp", body);
		assert.equal(res.status, 403);
		assert.match(res.challenge!, new RegExp(`scope="${expectedScope}", error="insufficient_scope"`));
	}

	// 3. loggpt-synth subscribes to a dynamic callback URL under urlPrefixes (signed challenge verified); outside prefix is rejected.
	const badSub = await ok(tokLoggpt, rpc("events/subscribe", {
		_meta: eventsMeta, name: "message.created", arguments: { thread: synth.id },
		delivery: { mode: "webhook", url: "https://callbacks.example.com/other/run-42", secret: webhookSecret },
	}), modernHeaders("events/subscribe", "message.created"));
	assert.equal(badSub, undefined);
	assert.equal(challenges, 0);

	const sub = await ok(tokLoggpt, rpc("events/subscribe", {
		_meta: eventsMeta, name: "message.created", arguments: { thread: synth.id },
		delivery: { mode: "webhook", url: dynamicCallback, secret: webhookSecret },
	}), modernHeaders("events/subscribe", "message.created"));
	assert.ok(sub?.id);
	assert.equal(challenges, 1);

	// Establish duet-synth's initial poll cursor before messages arrive.
	const initPoll = await ok(tokDuet, rpc("events/poll", {
		_meta: eventsMeta, name: "message.created", arguments: { thread: synth.id },
	}), modernHeaders("events/poll", "message.created"));
	assert.deepEqual(initPoll.events, []);
	let duetCursor: string = initPoll.cursor;

	// 4. loggpt-synth submits attributed message -> message_status confirms native entry -> ZERO self-trigger webhook.
	const m1 = (await ok(tokLoggpt, rpc("tools/call", {
		name: "message_submit",
		arguments: { thread: synth.id, nonce: "lg-1", kind: "send", text: "Hello Duet from LogGPT synth" },
	}))).structuredContent;
	assert.equal(m1.acceptance, "submitted");
	assert.ok(m1.entry);
	const m1Status = (await ok(tokLoggpt, rpc("tools/call", {
		name: "message_status",
		arguments: { thread: synth.id, nonce: "lg-1" },
	}))).structuredContent;
	assert.equal(m1Status.submissionId, m1.submissionId);
	assert.equal(m1Status.entry, m1.entry);
	await new Promise(r => setTimeout(r, 650));
	assert.equal(deliveries.length, 0, "loggpt-synth must not receive a webhook for its own message");

	// 5. duet-synth polls, reads loggpt-synth's third_person message, replies via replyTo, and sees ZERO self-trigger on next poll.
	const duetPoll1 = await ok(tokDuet, rpc("events/poll", {
		_meta: eventsMeta, name: "message.created", arguments: { thread: synth.id }, cursor: duetCursor,
	}), modernHeaders("events/poll", "message.created"));
	assert.equal(duetPoll1.events.length, 1);
	assert.equal(duetPoll1.events[0].data.entityId, m1.entry);
	duetCursor = duetPoll1.cursor;

	const duetRead = (await ok(tokDuet, rpc("tools/call", {
		name: "entry_read", arguments: { thread: synth.id, id: m1.entry },
	}))).structuredContent;
	assert.equal(duetRead.role, "third_person");
	assert.equal(duetRead.source, "log.third");
	assert.equal(duetRead.thirdPerson, true);
	assert.equal(duetRead.by, "MCP app loggpt-synth / send");
	assert.match(duetRead.text, /Hello Duet from LogGPT synth/);

	const nextWebhook = waitDelivery();
	const m2 = (await ok(tokDuet, rpc("tools/call", {
		name: "message_submit",
		arguments: { thread: synth.id, nonce: "duet-1", kind: "reply", replyTo: m1.entry, text: "Acknowledged by Duet synth" },
	}))).structuredContent;
	assert.equal(m2.acceptance, "submitted");
	assert.ok(m2.entry);

	const duetPollSelf = await ok(tokDuet, rpc("events/poll", {
		_meta: eventsMeta, name: "message.created", arguments: { thread: synth.id }, cursor: duetCursor,
	}), modernHeaders("events/poll", "message.created"));
	assert.deepEqual(duetPollSelf.events, [], "duet-synth must not trigger on its own reply via events/poll");

	// 6. loggpt-synth receives signed webhook push for duet-synth's reply -> verifies HMAC -> reads entry -> replies back -> ZERO self-trigger.
	const pushed = await nextWebhook;
	assert.equal(pushed.url, dynamicCallback);
	const expectedSig = "v1," + createHmac("sha256", webhookSecretBytes)
		.update(`${pushed.headers["webhook-id"]}.${pushed.headers["webhook-timestamp"]}.${pushed.body}`)
		.digest("base64");
	assert.equal(pushed.headers["webhook-signature"], expectedSig);
	const pushedBody = JSON.parse(pushed.body);
	assert.equal(pushedBody.data.entityId, m2.entry);

	const loggptRead = (await ok(tokLoggpt, rpc("tools/call", {
		name: "entry_read", arguments: { thread: synth.id, id: m2.entry },
	}))).structuredContent;
	assert.equal(loggptRead.role, "third_person");
	assert.equal(loggptRead.by, `MCP app duet-synth / reply to entry ${m1.entry}`);
	assert.match(loggptRead.text, /Acknowledged by Duet synth/);

	const m3 = (await ok(tokLoggpt, rpc("tools/call", {
		name: "message_submit",
		arguments: { thread: synth.id, nonce: "lg-ack", kind: "reply", replyTo: m2.entry, text: "Round-trip confirmed" },
	}))).structuredContent;
	assert.equal(m3.acceptance, "submitted");
	const countBeforeWait = deliveries.length;
	await new Promise(r => setTimeout(r, 650));
	assert.equal(deliveries.length, countBeforeWait, "loggpt-synth ack must not self-trigger a webhook");

	// 7. Cross-app reply-chain depth limit stops runaway ping-pong deterministically.
	let prev = m3.entry as number;
	for (let step = 4; step <= 6; step++) {
		const tok = step % 2 === 0 ? tokDuet : tokLoggpt;
		const res = (await ok(tok, rpc("tools/call", {
			name: "message_submit",
			arguments: { thread: synth.id, nonce: `loop-${step}`, kind: "reply", replyTo: prev, text: `hop ${step}` },
		}))).structuredContent;
		assert.equal(res.acceptance, "submitted");
		prev = res.entry;
	}
	const blockedHop = await ok(tokLoggpt, rpc("tools/call", {
		name: "message_submit",
		arguments: { thread: synth.id, nonce: "loop-7", kind: "reply", replyTo: prev, text: "must stop" },
	}));
	assert.equal(blockedHop.isError, true);
	// Even without replyTo (kind="send"), consecutive MCP-app turns are halted until a human or assistant turn intervenes.
	const blockedSend = await ok(tokDuet, rpc("tools/call", {
		name: "message_submit",
		arguments: { thread: synth.id, nonce: "loop-send-7", kind: "send", text: "must also stop" },
	}));
	assert.equal(blockedSend.isError, true);

	// 8. readonly-synth can still read the exchanged messages cleanly.
	const roRead = (await ok(tokReadOnly, rpc("tools/call", {
		name: "entry_read", arguments: { thread: synth.id, id: m3.entry },
	}))).structuredContent;
	assert.equal(roRead.role, "third_person");
	assert.equal(roRead.by, `MCP app loggpt-synth / reply to entry ${m2.entry}`);
});

test("OAuth gateway supports optional RFC 7662 opaque introspection without weakening scope enforcement", async t => {
	const home = mkdtempSync(tmpdir() + "/mcp-introspect-");
	const grantsFile = home + "/mcp-grants.json";
	const db = new DatabaseSync(":memory:");
	const servers: Server[] = [];
	t.after(() => {
		for (const s of servers) s.close();
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const localToken = randomBytes(32).toString("hex");
	writeFileSync(grantsFile, JSON.stringify([{
		app: "opaque-ro",
		threads: [2],
		sha256: createHash("sha256").update(localToken).digest("hex"),
	}]), { mode: 0o600 });
	const backend = listener({ home } as any, () => ({ root: 1, rooms: [{ id: 2, title: "synth-opaque" }], artifacts: [] }), db);
	servers.push(backend);
	const backendPort = await bind(backend);

	const host = "opaque.example";
	const resource = "https://" + host + "/mcp";
	const issuer = "https://idp.example/";
	const now = Math.floor(Date.now() / 1000);
	const activeToken = "tsidp_opaque_access_token_" + "9".repeat(24);
	const mockFetch = async (_input: string, init: RequestInit) => {
		const params = new URLSearchParams(String(init.body ?? ""));
		const active = params.get("token") === activeToken;
		return new Response(JSON.stringify(active ? {
			active: true, iss: issuer, aud: resource, sub: "owner-opaque",
			client_id: "client-opaque", scope: "log.read", iat: now, exp: now + 300,
		} : { active: false }), { status: 200, headers: { "content-type": "application/json" } });
	};
	const proxy = gateway({
		resource, issuer,
		introspection: { endpoint: "https://idp.example/introspect", clientId: "rs", clientSecret: "s".repeat(24) },
		listenPort: 5518, backendPort, grantsFile,
		clients: [{ app: "opaque-ro", clientId: "client-opaque", subject: "owner-opaque", localToken, scopes: ["log.read"] }],
	}, undefined, mockFetch);
	servers.push(proxy);
	const port = await bind(proxy);

	const post = (token: string, body: object) => new Promise<{ status: number; raw: string; challenge?: string }>((resolve, reject) => {
		const req = request({
			hostname: "127.0.0.1", port, path: "/mcp", method: "POST",
			headers: { host, "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
		}, res => {
			let raw = "";
			res.setEncoding("utf8").on("data", p => { raw += p; }).on("end", () =>
				resolve({ status: res.statusCode!, raw, challenge: res.headers["www-authenticate"] }));
		});
		req.on("error", reject);
		req.end(JSON.stringify(body));
	});
	const tree = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thread_tree", arguments: {} } };
	assert.equal((await post("inactive_opaque_token_0000000000", tree)).status, 401);
	const okRes = await post(activeToken, tree);
	assert.equal(okRes.status, 200);
	assert.match(okRes.raw, /synth-opaque/);
	const writeRes = await post(activeToken, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "message_submit", arguments: {} } });
	assert.equal(writeRes.status, 403);
	assert.match(writeRes.challenge!, /scope="log\.write", error="insufficient_scope"/);
});

test("OAuth gateway tsidp v0.0.23 profile advertises openid metadata, validates [client_id, resource] aud, and enforces local-only scopes", async t => {
	const home = mkdtempSync(tmpdir() + "/mcp-tsidp-");
	const grantsFile = home + "/mcp-grants.json";
	const db = new DatabaseSync(":memory:");
	const servers: Server[] = [];
	t.after(() => {
		for (const s of servers) s.close();
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const localToken = randomBytes(32).toString("hex");
	writeFileSync(grantsFile, JSON.stringify([{
		app: "tsidp-ro",
		threads: [2],
		sha256: createHash("sha256").update(localToken).digest("hex"),
	}]), { mode: 0o600 });
	const backend = listener({ home } as any, () => ({ root: 1, rooms: [{ id: 2, title: "synth-tsidp" }], artifacts: [] }), db);
	servers.push(backend);
	const backendPort = await bind(backend);

	const host = "mcp-tsidp.example.ts.net";
	const resource = "https://" + host + "/mcp";
	const issuer = "https://idp.example.ts.net";
	const iat = Math.floor(Date.now() / 1000);
	const goodToken = "tsidp_good_opaque_token_" + "7".repeat(24);
	const missingResToken = "tsidp_no_res_opaque_token_" + "8".repeat(24);
	const foreignAudToken = "tsidp_foreign_aud_token_" + "9".repeat(24);

	const mockFetch = async (_input: string, init: RequestInit) => {
		const tok = new URLSearchParams(String(init.body ?? "")).get("token");
		const common = {
			active: true, iss: issuer, sub: "1234567890", client_id: "client-tsidp",
			exp: iat + 300, iat, nbf: iat - 300, token_type: "Bearer", jti: "jti-gw", scope: "openid",
		};
		const body = tok === goodToken ? { ...common, aud: ["client-tsidp", resource] }
			: tok === missingResToken ? { ...common, aud: ["client-tsidp"] }
			: tok === foreignAudToken ? { ...common, aud: ["client-tsidp", resource, "https://other.example/mcp"] }
			: { active: false };
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	};
	const proxy = gateway({
		resource, issuer,
		introspection: { endpoint: "https://idp.example.ts.net/introspect", clientId: "rs", clientSecret: "s".repeat(24), profile: "tsidp" },
		listenPort: 5519, backendPort, grantsFile,
		clients: [{ app: "tsidp-ro", clientId: "client-tsidp", subject: "1234567890", localToken, scopes: ["log.read"] }],
	}, undefined, mockFetch);
	servers.push(proxy);
	const port = await bind(proxy);

	const call = (token: string, path: string, body?: object) => new Promise<{ status: number; raw: string; challenge?: string }>((resolve, reject) => {
		const req = request({
			hostname: "127.0.0.1", port, path, method: body ? "POST" : "GET",
			headers: { host, ...(body && { "content-type": "application/json" }), ...(token && { authorization: "Bearer " + token }) },
		}, res => {
			let raw = "";
			res.setEncoding("utf8").on("data", p => { raw += p; }).on("end", () =>
				resolve({ status: res.statusCode!, raw, challenge: res.headers["www-authenticate"] }));
		});
		req.on("error", reject);
		req.end(body ? JSON.stringify(body) : undefined);
	});

	// Protected resource metadata advertises ["openid"] under tsidp profile.
	const meta = JSON.parse((await call("", "/.well-known/oauth-protected-resource/mcp")).raw);
	assert.deepEqual(meta, { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: ["openid"] });

	const tree = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thread_tree", arguments: {} } };
	const unauth = await call("", "/mcp", tree);
	assert.equal(unauth.status, 401);
	assert.match(unauth.challenge!, /scope="openid"/);

	// Missing resource or extra foreign audience in aud -> 401.
	assert.equal((await call(missingResToken, "/mcp", tree)).status, 401);
	assert.equal((await call(foreignAudToken, "/mcp", tree)).status, 401);

	// Valid tsidp token reads synthetic thread; write & webhook still fail with 403 insufficient_scope.
	const okRes = await call(goodToken, "/mcp", tree);
	assert.equal(okRes.status, 200);
	assert.match(okRes.raw, /synth-tsidp/);
	const writeRes = await call(goodToken, "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "message_submit", arguments: {} } });
	assert.equal(writeRes.status, 403);
	assert.match(writeRes.challenge!, /scope="log\.write", error="insufficient_scope"/);
	const hookRes = await call(goodToken, "/mcp", { jsonrpc: "2.0", id: 3, method: "events/subscribe", params: {} });
	assert.equal(hookRes.status, 403);
	assert.match(hookRes.challenge!, /scope="log\.events\.webhook", error="insufficient_scope"/);
});

test("gateway handles authenticated post-connect discovery probes (-32601) and unknown notifications (202) locally without dialing :4749", async t => {
	const home = mkdtempSync(tmpdir() + "/mcp-probes-");
	const grantsFile = home + "/mcp-grants.json";
	const servers: Server[] = [];
	t.after(async () => {
		for (const s of servers) await new Promise(r => s.close(r));
		rmSync(home, { recursive: true, force: true });
	});

	const localToken = "local_probe_token_" + "6".repeat(24);
	const saveGrants = (grants: unknown[]) => writeFileSync(grantsFile, JSON.stringify(grants), { mode: 0o600 });
	saveGrants([{
		app: "duet-probe-test",
		threads: [2],
		send: [],
		archived: false,
		sha256: createHash("sha256").update(localToken).digest("hex"),
	}]);

	// Counting upstream stub standing in for 127.0.0.1:4749 to prove zero upstream dials on local -32601 / 202 / 403 paths.
	let upstreamHits = 0;
	const backend = createServer((req, res) => {
		upstreamHits++;
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }));
		});
	});
	servers.push(backend);
	const backendPort = await bind(backend);

	const { privateKey, publicKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const jwks = createServer((_, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [{ ...jwk, kid: "k1", use: "sig", alg: "ES256" }] })));
	servers.push(jwks);
	const jwksPort = await bind(jwks);

	const host = "probes.gateway.example";
	const resource = "https://" + host + "/mcp";
	const issuer = "https://idp.probes.example";
	const proxy = gateway({
		resource, issuer, jwksUri: "https://idp.probes.example/jwks",
		listenPort: 5520, backendPort, grantsFile,
		clients: [{ app: "duet-probe-test", clientId: "client-duet", subject: "sub-owner", localToken, scopes: ["log.read"] }],
	}, createRemoteJWKSet(new URL("http://127.0.0.1:" + jwksPort)));
	servers.push(proxy);
	const port = await bind(proxy);

	const token = await new SignJWT({ client_id: "client-duet", scope: "log.read" })
		.setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: "k1" })
		.setIssuer(issuer).setAudience(resource).setSubject("sub-owner")
		.setIssuedAt().setExpirationTime("5m").sign(privateKey);

	const post = (body: unknown, extraHeaders: Record<string, string> = {}, auth = token) =>
		new Promise<{ status: number; raw: string; contentType?: string; challenge?: string }>((resolve, reject) => {
			const req = request({
				hostname: "127.0.0.1", port, path: "/mcp", method: "POST",
				headers: { host, "content-type": "application/json", ...(auth && { authorization: "Bearer " + auth }), ...extraHeaders },
			}, res => {
				let raw = "";
				res.setEncoding("utf8").on("data", p => { raw += p; }).on("end", () =>
					resolve({
						status: res.statusCode!,
						raw,
						contentType: res.headers["content-type"],
						challenge: res.headers["www-authenticate"],
					}));
			});
			req.on("error", reject);
			req.end(JSON.stringify(body));
		});

	// 1. Positive: supported post-connect discovery/probe methods return HTTP 200 JSON-RPC -32601 locally.
	for (const [id, method] of [
		[1, "subscriptions/listen"],
		["req-res", "resources/list"],
		[3, "resources/templates/list"],
		[4, "prompts/list"],
		[5, "logging/setLevel"],
	] as const) {
		const r = await post({ jsonrpc: "2.0", id, method, params: {} }, { "Mcp-Method": method });
		assert.equal(r.status, 200, `${method} expected 200`);
		assert.match(r.contentType ?? "", /^application\/json/);
		assert.deepEqual(JSON.parse(r.raw), {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: "Method not found" },
		});
	}

	// 2. Positive: unlisted notifications/* without id return HTTP 202 empty locally.
	for (const method of ["notifications/cancelled", "notifications/progress", "notifications/roots/list_changed"]) {
		const r = await post({ jsonrpc: "2.0", method, params: {} }, { "Mcp-Method": method });
		assert.equal(r.status, 202, `${method} expected 202`);
		assert.equal(r.raw, "");
	}

	// Prove ZERO upstream calls reached :4749 for any -32601 or 202 response.
	assert.equal(upstreamHits, 0);

	// 3. Negative: batches, header mismatches, ungranted writes/webhooks, unlisted tools/call,
	// non-discovery methods, discovery probes missing id, and notifications with id still fail closed with 403.
	assert.equal((await post([{ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }])).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }, { "Mcp-Method": "tools/list" })).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thread_tree" } }, { "Mcp-Method": "tools/call", "Mcp-Name": "atlas" })).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "unknown_tool" } })).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "file:///etc/passwd" } })).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "x" } })).status, 403);
	assert.equal((await post({ jsonrpc: "2.0", method: "resources/list", params: {} })).status, 403); // missing id
	assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "notifications/cancelled", params: {} })).status, 403); // notification with id

	for (const [body, expectedScope] of [
		[{ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "message_submit", arguments: {} } }, "log.write"],
		[{ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "message_status", arguments: {} } }, "log.write"],
		[{ jsonrpc: "2.0", id: 12, method: "events/subscribe", params: {} }, "log.events.webhook"],
		[{ jsonrpc: "2.0", id: 13, method: "events/unsubscribe", params: {} }, "log.events.webhook"],
	] as const) {
		const r = await post(body);
		assert.equal(r.status, 403);
		assert.match(r.challenge ?? "", new RegExp(`scope="${expectedScope}", error="insufficient_scope"`));
	}

	// Still ZERO upstream dials after all rejected requests.
	assert.equal(upstreamHits, 0);

	// 4. Allowed method (ping) DOES reach upstream once.
	const pingRes = await post({ jsonrpc: "2.0", id: 99, method: "ping" });
	assert.equal(pingRes.status, 200);
	assert.equal(upstreamHits, 1);

	// 5. Revoked grant returns 401 (never 200/202) even on local probe / notification paths.
	saveGrants([]);
	assert.equal((await post({ jsonrpc: "2.0", id: 20, method: "resources/list", params: {} })).status, 401);
	assert.equal((await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} })).status, 401);
	assert.equal(upstreamHits, 1);
});
