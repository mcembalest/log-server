import { createServer } from "node:http";
import { handleFiles } from "../ref/files.mjs";
import { embedPort, embedServe } from "./origin.mjs";
import { body, json, send } from "./http.mjs";

// The embed origin (origin.mjs): GET/HEAD of /api/artifacts/embed, /api/artifacts/<id>/frame and active /media files,
// with the sandbox CSP as a header. Bound like the main port. Taken or failing, log goes on without it (embeds then
// fail to load; nothing falls back to the main port).
export const startEmbed = ({ media, artifacts }) => {
	const embedHandle = async (req, res, url) =>
		url.pathname.startsWith("/media/") || url.pathname === "/api/file" ? handleFiles(req, res, url, { media, send }) : artifacts.handle(req, res, url, { json, body, send });
	const embedServer = createServer();
	const onEmbed = embedServe(embedHandle);
	embedServer.on("request", (req, res) =>
		onEmbed(req, res).catch((e) => {
			console.log(`log: embed ${req.method} ${req.url} failed: ${e?.stack ?? e}`);
			if (res.headersSent) res.destroy();
			else res.writeHead(500, { "content-type": "text/plain" }).end("failed");
		}),
	);
	embedServer.once("error", (e) => console.log(`log: the embed port ${embedPort()} failed (${e.code ?? e.message}); embeds won't load`));
	embedServer.listen(embedPort(), "127.0.0.1", () => console.log(`log: embed origin http://localhost:${embedPort()}`));
};
