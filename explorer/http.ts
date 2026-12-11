// The explorer's routes: GET /api/explorer (the week's movements), /api/explorer/node (one thread's sheet),
// /api/explorer/semantic (one thread's path through meaning), /api/explorer/atlas (everything, by thread) and
// /api/services (the background services, server/services.ts).
import { explorer, explorerNode } from "./api.ts";
import { atlas } from "./atlas.ts";
import { semantic } from "./semantic.ts";
import { services } from "../server/services.ts";
export { hear } from "../server/services.ts";

type Ctx = {
	dbPath: string;
	home: string;
	rooms: () => any[];
	items: () => any[];
	decisions: () => string;
	openTodos: (id: number) => Promise<any[]>;
	allTodos: () => Promise<any[]>;
	root: number;
	json: (req: any, res: any, v: unknown) => unknown;
};

const bad = (res: any, why: string) => (res.writeHead(400, { "content-type": "text/plain" }).end(why), true);

export const handleExplorer = async (req: any, res: any, url: URL, c: Ctx) => {
	if (req.method === "GET" && url.pathname === "/api/services") return c.json(req, res, await services(c.home)), true;
	if (req.method !== "GET" || !url.pathname.startsWith("/api/explorer")) return false;
	const p = url.pathname;
	if (p === "/api/explorer") return c.json(req, res, explorer({ dbPath: c.dbPath, rooms: c.rooms(), items: c.items(), since: Number(url.searchParams.get("since") ?? NaN), decisions: c.decisions() })), true;
	if (p === "/api/explorer/semantic") {
		const thread = Number(url.searchParams.get("thread") ?? 1);
		if (!Number.isInteger(thread)) return bad(res, "thread: a thread id");
		return c.json(req, res, await semantic({ dbPath: c.dbPath, storePath: `${c.home}/semantic.sqlite`, thread })), true;
	}
	if (p === "/api/explorer/node") {
		const id = Number(url.searchParams.get("id"));
		if (!Number.isInteger(id)) return bad(res, "id: a thread id");
		return c.json(req, res, explorerNode({ dbPath: c.dbPath, id, todos: await c.openTodos(id).catch(() => []) })), true;
	}
	if (p === "/api/explorer/atlas") {
		const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days") ?? 7) || 7));
		return c.json(req, res, atlas({ dbPath: c.dbPath, rooms: c.rooms(), items: c.items(), todos: await c.allTodos().catch(() => []), days, root: c.root })), true;
	}
	return false;
};
