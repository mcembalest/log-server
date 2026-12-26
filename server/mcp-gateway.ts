import { createServer, request, type IncomingMessage } from "node:http";
import { gatewayConfig, grantSnapshot, scope, SCOPES, verifier, webhookScope, writeScope, type GatewayConfigInput, type GatewayScope, type IntrospectFetch } from "./mcp-resource-auth.ts";

const reads = new Set(["thread_tree", "atlas", "history_search", "entry_read", "artifact_versions", "job_status"]);
const writes = new Set(["message_submit", "message_status"]);
const webhookMethods = new Set(["events/subscribe", "events/unsubscribe"]);
const methods = new Set(["initialize", "notifications/initialized", "server/discover", "ping", "tools/list", "tools/call", "events/list", "events/poll"]);
// Authenticated post-connect probes answered locally by the gateway without dialing :4749.
const unsupportedProbeMethods = new Set(["subscriptions/listen", "resources/list", "resources/templates/list", "prompts/list", "logging/setLevel"]);
const notificationMethod = /^notifications\/[a-zA-Z0-9_-]+(?:[./][a-zA-Z0-9_-]+)*$/;
const validRpcId = (id: unknown): id is string | number => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
const metadataPath = "/.well-known/oauth-protected-resource";
const limit = 32768;

async function bounded(stream: IncomingMessage, max: number) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > max) { stream.resume(); return; }
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

// Build a new request, never a transparent proxy. No inbound bearer, cookies,
// forwarding headers, URL, redirect, proxy environment or client Host reaches Log.
function callLocal(port: number, token: string, input: IncomingMessage, data: string, signal: AbortSignal) {
	const headers: Record<string, string> = {
		authorization: "Bearer " + token, accept: input.headers.accept ?? "application/json, text/event-stream",
		"content-type": "application/json",
	};
	for (const key of ["mcp-protocol-version", "mcp-method", "mcp-name"]) {
		const value = input.headers[key];
		if (typeof value === "string") headers[key] = value;
	}
	return new Promise<IncomingMessage>((resolve, reject) => {
		const upstream = request({ hostname: "127.0.0.1", port, agent: false, method: "POST", path: "/mcp", headers, signal }, resolve);
		upstream.once("error", reject);
		upstream.end(data);
	});
}

function quota(max: number) {
	let tokens = max, last = performance.now();
	return () => {
		const now = performance.now();
		tokens = Math.min(max, tokens + (now - last) * max / 60000);
		last = now;
		if (tokens < 1) return false;
		tokens--;
		return true;
	};
}

export function gateway(raw: GatewayConfigInput, keys?: Parameters<typeof verifier>[1], introspectFetch?: IntrospectFetch) {
	const config = gatewayConfig.parse(raw);
	const resource = new URL(config.resource);
	const authenticate = verifier(config, keys, introspectFetch);
	const all = quota(240);
	const apps = new Map(config.clients.map(c => [c.app, quota(60)]));
	const isTsidp = config.introspection?.profile === "tsidp";
	const advertisedScopes = new Set(config.clients.flatMap(c => c.scopes));
	const metadata = JSON.stringify({
		resource: config.resource, authorization_servers: [config.issuer],
		bearer_methods_supported: ["header"],
		scopes_supported: isTsidp ? ["openid"] : SCOPES.filter(s => advertisedScopes.has(s)),
	});
	const defaultChallengeScope = isTsidp ? "openid" : scope;
	const challengeOf = (required: string) =>
		'Bearer resource_metadata="' + resource.origin + metadataPath + '/mcp", scope="' + required + '"';
	const server = createServer({ maxHeaderSize: 16384, headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		const fail = (code: number, error?: string, required: string = defaultChallengeScope) => {
			if (code === 401 || (code === 403 && error))
				res.setHeader("WWW-Authenticate", challengeOf(required) + (error ? ', error="' + error + '"' : ""));
			if (code === 429) res.setHeader("Retry-After", "1");
			res.writeHead(code, { Connection: "close" }).end();
		};
		try {
			if (req.headers.host !== resource.host || req.headers.origin !== undefined ||
				["host", "authorization", "content-type", "mcp-method", "mcp-name", "mcp-protocol-version"]
					.some(h => (req.headersDistinct[h]?.length ?? 0) > 1)) return fail(403);
			if (!all()) return fail(429);
			if (req.url === metadataPath || req.url === metadataPath + "/mcp") {
				if (req.method !== "GET") { res.setHeader("Allow", "GET"); return fail(405); }
				res.writeHead(200, { "Content-Type": "application/json" }).end(metadata);
				return;
			}
			if (req.url !== "/mcp") return fail(404);
			if (req.method !== "POST") { res.setHeader("Allow", "POST"); return fail(405); }
			if (Number(req.headers["content-length"]) > limit) return fail(413);
			const identity = await authenticate(req.headers.authorization);
			if (!identity) return fail(401, req.headers.authorization ? "invalid_token" : undefined);
			if (!identity.permitted) return fail(403, "insufficient_scope");
			const { client, scopes, expires } = identity;
			if (!apps.get(client.app)?.()) return fail(429);
			if (req.headers["content-encoding"] || req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
				return fail(415);
			const body = await bounded(req, limit);
			if (!body) return fail(413);
			let rpc;
			try { rpc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { return fail(400); }
			if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") return fail(403);
			if (req.headers["mcp-method"] !== undefined && req.headers["mcp-method"] !== rpc.method) return fail(403);
			if (req.headers["mcp-name"] !== undefined && req.headers["mcp-name"] !== rpc.params?.name) return fail(403);
			let localAction: "method_not_found" | "accept_notification" | null = null;
			if (rpc.method === "tools/call") {
				const name = rpc.params?.name;
				if (writes.has(name)) {
					if (!scopes.has(writeScope)) return fail(403, "insufficient_scope", writeScope);
				} else if (!reads.has(name)) {
					return fail(403);
				}
			} else if (webhookMethods.has(rpc.method)) {
				if (!scopes.has(webhookScope)) return fail(403, "insufficient_scope", webhookScope);
			} else if (!methods.has(rpc.method)) {
				if (unsupportedProbeMethods.has(rpc.method) && validRpcId(rpc.id)) {
					localAction = "method_not_found";
				} else if (notificationMethod.test(rpc.method) && !("id" in rpc)) {
					localAction = "accept_notification";
				} else {
					return fail(403);
				}
			}
			const snapshot = grantSnapshot(config, client);
			if (!snapshot || Date.now() >= expires) return fail(401, "invalid_token");
			if (localAction === "method_not_found") {
				res.writeHead(200, { "Content-Type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }),
				);
				return;
			}
			if (localAction === "accept_notification") {
				res.writeHead(202).end();
				return;
			}
			const abort = new AbortController();
			res.once("close", () => abort.abort());
			const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
			const upstream = await callLocal(config.backendPort, client.localToken, req, JSON.stringify(rpc), signal);
			const code = upstream.statusCode ?? 502;
			const type = upstream.headers["content-type"]?.split(";")[0];
			if (code === 401) { upstream.destroy(); return fail(401, "invalid_token"); }
			if (code === 202 || code === 204) { upstream.destroy(); res.writeHead(code).end(); return; }
			if (![200, 400, 404, 406, 415].includes(code) || (type !== "application/json" && type !== "text/event-stream")) {
				upstream.destroy(); return fail(502);
			}
			const result = await bounded(upstream, 1024 * 1024);
			if (!result) { upstream.destroy(); return fail(502); }
			if (Date.now() >= expires || grantSnapshot(config, client) !== snapshot) return fail(401, "invalid_token");
			res.writeHead(code, { "Content-Type": type }).end(result);
		} catch { if (!res.headersSent) fail(502); else res.destroy(); }
	});
	server.maxConnections = 32;
	server.maxRequestsPerSocket = 100;
	server.setTimeout(15000, socket => socket.destroy());
	return server;
}
