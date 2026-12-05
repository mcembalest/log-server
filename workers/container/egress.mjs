// egress: a contained job's only way out (workers/container/README.md §Network). An HTTPS CONNECT proxy on
// 127.0.0.1:3128 inside the container, run by entry.sh as its own user (logproxy), which the container's firewall lets
// out to port 443 of public addresses (and DNS at the resolver) and nobody else. It tunnels CONNECT HOST:443 when HOST is
// on the allow-list, by name, without reading the TLS inside; anything else gets 403 at once. The agent's own traffic
// (HTTPS_PROXY) has no other route: its direct connects and DNS are rejected by the firewall.
//   node egress.mjs   with LOG_ALLOW="host host .suffix" (a leading "." allows that domain's subdomains; "*" allows
//                     any host name, still only public addresses on 443),
//                     LOG_EGRESS_LOG (a file: one line per decision), LOG_EGRESS_PORT (default 3128)
import { createServer } from "node:http";
import { connect, isIPv4 } from "node:net";
import { lookup } from "node:dns/promises";
import { appendFileSync } from "node:fs";

const allow = String(process.env.LOG_ALLOW ?? "api.anthropic.com")
	.split(/[\s,]+/)
	.map((h) => h.trim().toLowerCase())
	.filter(Boolean);
const logFile = process.env.LOG_EGRESS_LOG;
const port = Number(process.env.LOG_EGRESS_PORT || 3128);
const say = (verdict, target, why = "") => {
	if (!logFile) return;
	try {
		appendFileSync(logFile, `${new Date().toISOString()} ${verdict} ${target}${why ? ` (${why})` : ""}\n`);
	} catch {}
};
export const allowed = (host, list = allow) => list.some((a) => a === "*" || (a.startsWith(".") ? host.endsWith(a) && host.length > a.length : host === a));
// Not public: the Mac (the network's gateway), other jobs, the container itself, link-local and the like. The firewall
// rejects these for logproxy too; this says why at once instead of a refused connect.
export const privateV4 = (ip) => {
	const [a, b] = ip.split(".").map(Number);
	return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
};

const server = createServer((req, res) => {
	// Plain HTTP (GET http://…) is never forwarded: only CONNECT to HTTPS.
	say("deny", req.url, "not CONNECT");
	res.writeHead(403, { "content-type": "text/plain" }).end("contained: egress only by HTTPS CONNECT to allowed hosts\n");
});
server.on("connect", async (req, sock, head) => {
	const target = String(req.url);
	const m = /^([A-Za-z0-9.-]+):(\d+)$/.exec(target);
	const host = m?.[1].toLowerCase().replace(/\.$/, "");
	const no = (why) => {
		say("deny", target, why);
		sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\ncontained: ${target} is not allowed (${why})\n`);
	};
	sock.on("error", () => {});
	if (!m || isIPv4(host)) return no("a host name is needed");
	if (m[2] !== "443") return no("port 443 only");
	if (!allowed(host)) return no("not on the allow-list");
	let ip;
	try {
		({ address: ip } = await lookup(host, { family: 4 }));
	} catch (e) {
		return no(`no address: ${e.code ?? e.message}`);
	}
	if (privateV4(ip)) return no(`resolves to ${ip}, not public`);
	let open = false;
	const up = connect(443, ip, () => {
		open = true;
		say("allow", target, ip);
		sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head?.length) up.write(head);
		up.pipe(sock);
		sock.pipe(up);
	});
	up.setTimeout(15_000, () => up.destroy(new Error("connect timeout")));
	up.on("connect", () => up.setTimeout(0));
	up.on("error", (e) => (open ? sock.destroy() : no(`connect to ${ip}: ${e.code ?? e.message}`)));
	sock.on("close", () => up.destroy());
});
server.on("clientError", (_, s) => s.destroy());
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
	server.listen(port, "127.0.0.1", () => say("start", `127.0.0.1:${port}`, `allow ${allow.join(" ")}`));
}
