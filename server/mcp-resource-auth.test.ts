import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createServer } from "node:http";
import { once } from "node:events";
import { gatewayConfig, grantSnapshot, verifier } from "./mcp-resource-auth.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

test("remote JWKS verifier binds an access token to one issuer, audience, subject and client", async t => {
	const config = gatewayConfig.parse({
		resource: "https://gateway.example/mcp", issuer: "https://issuer.example/", jwksUri: "https://issuer.example/keys",
		listenPort: 5550, backendPort: 5551, grantsFile: "/example/grants.json",
		clients: [{ app: "alpha", clientId: "a", subject: "owner", localToken: "x".repeat(40) }],
	});
	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const issuer = createServer((req, res) => {
		assert.equal(req.url, "/keys");
		assert.equal(req.headers.authorization, undefined);
		res.end(JSON.stringify({ keys: [jwk] }));
	});
	issuer.listen(0, "127.0.0.1");
	await once(issuer, "listening");
	t.after(() => { issuer.close(); });
	const jwks = new URL("http://127.0.0.1:" + (issuer.address() as {port:number}).port + "/keys");
	assert.equal(gatewayConfig.safeParse({ ...config, jwksUri: jwks.href }).success, false);
	const verify = verifier(config, createRemoteJWKSet(jwks));
	const now = Math.floor(Date.now()/1000);
	const sign = async (overrides = {}, typ = "at+jwt", key = privateKey) => "Bearer " + await new SignJWT({
		iss: config.issuer, aud: config.resource, sub: "owner", client_id: "a", scope: "log.read", iat: now, exp: now+300, ...overrides,
	}).setProtectedHeader({alg:"ES256", typ}).sign(key);
	assert.equal((await verify(await sign()))?.client.app, "alpha");
	assert.equal((await verify(await sign({ scope: "log.read.extra" })))?.permitted, false);
	for (const overrides of [{ exp: now-1 }, { exp: now+4000 }, { exp: undefined }, { nbf: now+100 }, { sub: "other" },
		{ client_id: "b" }, { iss: "https://other.example" }, { aud: [config.resource, "other"] }, { aud: "other" }, { cnf: {} }])
		assert.equal(await verify(await sign(overrides)), undefined);
	assert.equal(await verify(await sign({}, "JWT")), undefined);
	assert.equal(await verify(await sign({}, "at+jwt", (await generateKeyPair("ES256")).privateKey)), undefined);
	assert.equal(gatewayConfig.safeParse({ ...config, clients: [...config.clients, ...config.clients] }).success, false);
});

test("optional scopes require both binding opt-in and token grant, and cap backend grant permissions", async t => {
	const dir = mkdtempSync(tmpdir() + "/mcp-auth-");
	const grantsFile = dir + "/grants.json";
	t.after(() => rmSync(dir, { recursive: true }));
	const tokenA = "a".repeat(40);
	const tokenB = "b".repeat(40);
	const config = gatewayConfig.parse({
		resource: "https://gateway.example/mcp", issuer: "https://issuer.example/", jwksUri: "https://issuer.example/keys",
		listenPort: 5552, backendPort: 5553, grantsFile,
		clients: [
			{ app: "readonly", clientId: "ro", subject: "owner", localToken: tokenA },
			{ app: "bidir", clientId: "bi", subject: "owner", localToken: tokenB, scopes: ["log.read", "log.write", "log.events.webhook"] },
		],
	});
	// Binding scopes must always include log.read and contain no duplicates.
	assert.equal(gatewayConfig.safeParse({ ...config, clients: [{ ...config.clients[0], scopes: ["log.write"] }] }).success, false);
	assert.equal(gatewayConfig.safeParse({ ...config, clients: [{ ...config.clients[0], scopes: ["log.read", "log.read"] }] }).success, false);

	const shaA = createHash("sha256").update(tokenA).digest("hex");
	const shaB = createHash("sha256").update(tokenB).digest("hex");
	writeFileSync(grantsFile, JSON.stringify([
		{ app: "readonly", sha256: shaA, threads: [2], send: [2] },
		{ app: "bidir", sha256: shaB, threads: [2], send: [2], webhooks: { profile: "standard", urlPrefixes: ["https://hooks.example.com/cb/"], threads: [2] } },
	]));
	assert.equal(grantSnapshot(config, config.clients[0]), undefined);
	assert.ok(grantSnapshot(config, config.clients[1]));

	// Read-only binding rejects backend webhook grant even if send is empty.
	writeFileSync(grantsFile, JSON.stringify([
		{ app: "readonly", sha256: shaA, threads: [2], webhooks: { profile: "standard", urls: ["https://hooks.example.com/x"], threads: [2] } },
		{ app: "bidir", sha256: shaB, threads: [2], send: [3] },
	]));
	assert.equal(grantSnapshot(config, config.clients[0]), undefined);
	assert.equal(grantSnapshot(config, config.clients[1]), undefined);

	// Token scopes intersect with binding scopes.
	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = await exportJWK(publicKey);
	const issuer = createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] })));
	issuer.listen(0, "127.0.0.1");
	await once(issuer, "listening");
	t.after(() => { issuer.close(); });
	const verify = verifier(config, createRemoteJWKSet(new URL("http://127.0.0.1:" + (issuer.address() as { port: number }).port + "/keys")));
	const now = Math.floor(Date.now() / 1000);
	const mint = (clientId: string, scopeStr: string) => new SignJWT({
		iss: config.issuer, aud: config.resource, sub: "owner", client_id: clientId, scope: scopeStr, iat: now, exp: now + 300,
	}).setProtectedHeader({ alg: "ES256", typ: "at+jwt" }).sign(privateKey).then(t => "Bearer " + t);

	const roWithAll = await verify(await mint("ro", "log.read log.write log.events.webhook"));
	assert.equal(roWithAll?.permitted, true);
	assert.deepEqual([...(roWithAll?.scopes ?? [])], ["log.read"]);

	const biReadOnly = await verify(await mint("bi", "log.read"));
	assert.equal(biReadOnly?.permitted, true);
	assert.deepEqual([...(biReadOnly?.scopes ?? [])], ["log.read"]);

	const biFull = await verify(await mint("bi", "log.read log.write log.events.webhook"));
	assert.equal(biFull?.permitted, true);
	assert.deepEqual([...(biFull?.scopes ?? [])], ["log.read", "log.write", "log.events.webhook"]);
});

test("RFC 7662 opaque token introspection enforces active, issuer, audience, subject, client, TTL and scope bounds", async () => {
	const config = gatewayConfig.parse({
		resource: "https://gateway.example/mcp",
		issuer: "https://idp.example/",
		introspection: {
			endpoint: "https://idp.example/oauth/introspect",
			clientId: "rs-log-gateway",
			clientSecret: "s".repeat(32),
		},
		listenPort: 5554,
		backendPort: 5555,
		grantsFile: "/example/grants.json",
		clients: [{ app: "alpha", clientId: "client-a", subject: "owner-a", localToken: "x".repeat(40), scopes: ["log.read", "log.write"] }],
	});
	// Rejects config with neither jwksUri nor introspection, and rejects non-HTTPS introspection endpoint.
	assert.equal(gatewayConfig.safeParse({ ...config, introspection: undefined }).success, false);
	assert.equal(gatewayConfig.safeParse({ ...config, introspection: { ...config.introspection!, endpoint: "http://127.0.0.1/introspect" } }).success, false);

	const now = Math.floor(Date.now() / 1000);
	const opaque = "opaque_access_token_" + "k".repeat(24);
	let nextBody: unknown = {};
	let nextStatus = 200;
	let nextContentType = "application/json";
	let lastCall: { input: string; auth: string | null; body: string; redirect?: RequestRedirect } | undefined;

	const mockFetch = async (input: string, init: RequestInit) => {
		const h = new Headers(init.headers);
		lastCall = { input, auth: h.get("authorization"), body: String(init.body ?? ""), redirect: init.redirect };
		return new Response(typeof nextBody === "string" ? nextBody : JSON.stringify(nextBody), {
			status: nextStatus,
			headers: { "content-type": nextContentType },
		});
	};
	const verify = verifier(config, undefined, mockFetch);

	const baseActive = {
		active: true,
		iss: config.issuer,
		aud: config.resource,
		sub: "owner-a",
		client_id: "client-a",
		scope: "log.read log.write log.events.webhook",
		iat: now,
		exp: now + 300,
	};
	nextBody = baseActive;
	const ok = await verify("Bearer " + opaque);
	assert.equal(ok?.client.app, "alpha");
	assert.equal(ok?.permitted, true);
	// Intersected with binding scopes (log.events.webhook dropped because binding only opted into read+write).
	assert.deepEqual([...(ok?.scopes ?? [])], ["log.read", "log.write"]);
	assert.equal(lastCall?.input, "https://idp.example/oauth/introspect");
	assert.equal(lastCall?.redirect, "error");
	assert.equal(lastCall?.auth, "Basic " + Buffer.from(`rs-log-gateway:${"s".repeat(32)}`).toString("base64"));
	assert.match(lastCall?.body ?? "", /token_type_hint=access_token/);

	// Missing log.read yields permitted: false (so gateway emits 403 insufficient_scope).
	nextBody = { ...baseActive, scope: "log.write" };
	assert.equal((await verify("Bearer " + opaque))?.permitted, false);

	// Inactive, wrong issuer/audience/subject/client, expired, >1h TTL, future nbf, cnf, non-200, wrong content-type, oversize all fail closed.
	for (const bad of [
		{ ...baseActive, active: false },
		{ ...baseActive, active: "true" },
		{ ...baseActive, iss: "https://other.example/" },
		{ ...baseActive, aud: "https://other.example/mcp" },
		{ ...baseActive, aud: [config.resource, "other"] },
		{ ...baseActive, sub: "other" },
		{ ...baseActive, client_id: "other" },
		{ ...baseActive, exp: now - 1 },
		{ ...baseActive, exp: now + 4000 },
		{ ...baseActive, nbf: now + 120 },
		{ ...baseActive, cnf: { jkt: "x" } },
	]) {
		nextBody = bad;
		assert.equal(await verify("Bearer " + opaque), undefined);
	}
	nextBody = baseActive;
	nextStatus = 500;
	assert.equal(await verify("Bearer " + opaque), undefined);
	nextStatus = 200;
	nextContentType = "text/plain";
	assert.equal(await verify("Bearer " + opaque), undefined);
	nextContentType = "application/json";
	nextBody = "x".repeat(17000);
	assert.equal(await verify("Bearer " + opaque), undefined);
	// Too-short opaque token rejected before hitting introspection.
	lastCall = undefined;
	assert.equal(await verify("Bearer short"), undefined);
	assert.equal(lastCall, undefined);
});

test("opt-in tsidp v0.0.23 introspection profile validates [client_id, resource] aud, OIDC-only scopes, and local-only Log permissions", async () => {
	const config = gatewayConfig.parse({
		resource: "https://mcp-edge.example.ts.net/mcp",
		issuer: "https://idp.example.ts.net",
		introspection: {
			endpoint: "https://idp.example.ts.net/introspect",
			clientId: "tsidp-client-1",
			clientSecret: "s".repeat(32),
			profile: "tsidp",
		},
		listenPort: 5556,
		backendPort: 5557,
		grantsFile: "/example/grants.json",
		clients: [
			{ app: "ro-app", clientId: "tsidp-client-ro", subject: "1234567890", localToken: "r".repeat(40) },
			{ app: "rw-app", clientId: "tsidp-client-rw", subject: "1234567890", localToken: "w".repeat(40), scopes: ["log.read", "log.write"] },
		],
	});

	const iat = Math.floor(Date.now() / 1000);
	const opaque = "tsidp_v0023_opaque_token_" + "t".repeat(24);
	let nextBody: unknown = {};
	const verify = verifier(config, undefined, async () =>
		new Response(JSON.stringify(nextBody), { status: 200, headers: { "content-type": "application/json" } }));

	// Exact tsidp v0.0.23 wire payload: aud=[client_id, resource], exp=iat+300, nbf=iat-300, scope="openid".
	const baseRo = {
		active: true,
		iss: config.issuer,
		sub: "1234567890",
		client_id: "tsidp-client-ro",
		exp: iat + 300,
		iat,
		nbf: iat - 300,
		token_type: "Bearer",
		jti: "jti-001",
		aud: ["tsidp-client-ro", config.resource],
		scope: "openid",
	};
	nextBody = baseRo;
	const okRo = await verify("Bearer " + opaque);
	assert.equal(okRo?.client.app, "ro-app");
	assert.equal(okRo?.permitted, true);
	// Local binding defaults to log.read only (never grants log.write / log.events.webhook).
	assert.deepEqual([...(okRo?.scopes ?? [])], ["log.read"]);

	// Standard OIDC scopes alongside openid are accepted; local rw binding gets its opted-in scopes.
	nextBody = { ...baseRo, client_id: "tsidp-client-rw", aud: ["tsidp-client-rw", config.resource], scope: "openid profile email offline_access" };
	const okRw = await verify("Bearer " + opaque);
	assert.equal(okRw?.client.app, "rw-app");
	assert.deepEqual([...(okRw?.scopes ?? [])], ["log.read", "log.write"]);

	// Rejects missing resource in aud, foreign extra audience, non-array/empty aud, missing openid, non-OIDC scope, wrong client/sub/iss, expired, future nbf, cnf, inactive.
	for (const bad of [
		{ ...baseRo, aud: ["tsidp-client-ro"] },
		{ ...baseRo, aud: ["tsidp-client-ro", config.resource, "https://foreign.example/mcp"] },
		{ ...baseRo, aud: config.resource },
		{ ...baseRo, aud: [] },
		{ ...baseRo, aud: [123, config.resource] },
		{ ...baseRo, scope: "profile email" },
		{ ...baseRo, scope: "" },
		{ ...baseRo, scope: "openid log.read" },
		{ ...baseRo, scope: "openid admin" },
		{ ...baseRo, client_id: "tsidp-client-rw" }, // aud still has tsidp-client-ro -> foreign to client_id!
		{ ...baseRo, sub: "9999999999" },
		{ ...baseRo, iss: "https://other.example.ts.net" },
		{ ...baseRo, exp: iat - 1 },
		{ ...baseRo, exp: iat + 4000 },
		{ ...baseRo, nbf: iat + 120 },
		{ ...baseRo, cnf: { jkt: "x" } },
		{ ...baseRo, active: false },
	]) {
		nextBody = bad;
		assert.equal(await verify("Bearer " + opaque), undefined, JSON.stringify(bad));
	}
});

test("RFC 9207 exact iss and RFC 8707 canonical resource binding reject normalization/confusion variants in both strict and tsidp profiles", async () => {
	const iat = Math.floor(Date.now() / 1000);
	const opaque = "rfc_conformance_opaque_" + "c".repeat(24);
	for (const profile of ["strict", "tsidp"] as const) {
		const config = gatewayConfig.parse({
			resource: "https://mcp-edge.example.ts.net/mcp",
			issuer: "https://idp.example.ts.net",
			introspection: {
				endpoint: "https://idp.example.ts.net/introspect",
				clientId: "rs-client",
				clientSecret: "s".repeat(32),
				profile,
			},
			listenPort: 5558,
			backendPort: 5559,
			grantsFile: "/example/grants.json",
			clients: [{ app: "ro-app", clientId: "client-1", subject: "sub-1", localToken: "r".repeat(40) }],
		});
		let nextBody: unknown = {};
		const verify = verifier(config, undefined, async () =>
			new Response(JSON.stringify(nextBody), { status: 200, headers: { "content-type": "application/json" } }));
		const base = {
			active: true,
			iss: config.issuer,
			sub: "sub-1",
			client_id: "client-1",
			exp: iat + 300,
			iat,
			nbf: iat - 10,
			aud: profile === "tsidp" ? ["client-1", config.resource] : config.resource,
			scope: profile === "tsidp" ? "openid" : "log.read",
		};
		nextBody = base;
		assert.equal((await verify("Bearer " + opaque))?.permitted, true, `baseline ${profile}`);

		// RFC 9207 exact iss comparison (no trailing-slash or case normalization, no missing/array iss).
		for (const badIss of [
			"https://idp.example.ts.net/",
			"https://IDP.example.ts.net",
			"http://idp.example.ts.net",
			"",
			undefined,
			[config.issuer],
		]) {
			nextBody = { ...base, iss: badIss };
			assert.equal(await verify("Bearer " + opaque), undefined, `${profile} bad iss ${JSON.stringify(badIss)}`);
		}

		// RFC 8707 canonical resource binding (no trailing slash, origin-only, query string, scheme downgrade, or subpath drift).
		for (const badRes of [
			"https://mcp-edge.example.ts.net/mcp/",
			"https://mcp-edge.example.ts.net",
			"https://mcp-edge.example.ts.net/mcp?x=1",
			"http://mcp-edge.example.ts.net/mcp",
			"https://MCP-EDGE.example.ts.net/mcp",
			"https://mcp-edge.example.ts.net/mcp/extra",
		]) {
			nextBody = { ...base, aud: profile === "tsidp" ? ["client-1", badRes] : badRes };
			assert.equal(await verify("Bearer " + opaque), undefined, `${profile} bad resource ${badRes}`);
		}
	}
});
