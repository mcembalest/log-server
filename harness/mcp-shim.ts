#!/usr/bin/env node
// The MCP server an ACP harness (acp.mjs) starts for a turn: a stdio shim that runs nothing itself. tools/list and
// tools/call go to log (POST $LOG_MCP_URL with the local token from $LOG_MCP_TOKEN_FILE), which turns each call into an
// ordinary tool call of the thread's pi-durable run, so it runs exactly as Opus's would. The harness is $LOG_MCP_HARNESS
// (its adapter id, for log's router); the thread is $LOG_MCP_THREAD or the name of the thread's folder the CLI runs in
// (<harness home>/<thread>, $LOG_MCP_HOME); $LOG_MCP_TURN, when passed on, ties the call to its own turn. Each LOG_MCP_*
// falls back to its LOG_AGY_* name, as Neon's plugin and older configs set them.
// Protocol: MCP over stdio, one JSON-RPC message per line.
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

const env = (k) => process.env[`LOG_MCP_${k}`] || process.env[`LOG_AGY_${k}`] || "";
const url = env("URL") || "http://127.0.0.1:4747/api/mcp";
const token = (() => {
	try {
		return readFileSync(env("TOKEN_FILE"), "utf8").trim();
	} catch {
		return "";
	}
})();
const home = env("HOME");
const thread = env("THREAD") || (home && resolve(dirname(process.cwd())) === resolve(home) ? basename(process.cwd()) : "");
const turn = env("TURN") || undefined;
const harness = process.env.LOG_MCP_HARNESS || undefined;

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const ask = async (method, params) => {
	const r = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", "x-log-token": token },
		body: JSON.stringify({ harness, thread, turn, method, params }),
	});
	if (!r.ok) throw new Error(`log answered ${r.status}`);
	return r.json();
};

const handle = async (m) => {
	const reply = (result) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, result });
	const fail = (message, code = -32603) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, error: { code, message } });
	try {
		if (m.method === "initialize")
			return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "log", version: "1.0.0" } });
		if (m.method === "ping") return reply({});
		if (m.method?.startsWith("notifications/")) return;
		if (m.method === "tools/list") return reply(await ask("tools/list"));
		if (m.method === "tools/call") {
			if (!thread) return reply({ isError: true, content: [{ type: "text", text: "log's MCP server could not tell which thread this is." }] });
			const r = await ask("tools/call", m.params);
			if (r.error && !r.content) return fail(r.error);
			return reply(r);
		}
		return fail(`Method not found: ${m.method}`, -32601);
	} catch (e) {
		if (m.method === "tools/call") return reply({ isError: true, content: [{ type: "text", text: `log could not run the tool: ${e.message}` }] });
		fail(e.message);
	}
};

createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
	}
	handle(m);
});
