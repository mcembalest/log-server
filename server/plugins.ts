// Plugin seam for log.mjs: personal organs (plugins/personal.mjs) register here; core stays plugin-free.
// Plugin contract:
// {
//   name: string,
//   setup(ctx) => {
//     handle?(req, res, url, helpers): boolean | Promise<boolean>,
//     spaPaths?: string[],   // e.g. ["/scan"] served as index.html
//     ownAuth?: string[],    // paths whose handler checks its caller itself: served before log's page-origin check
//     stop?(): void | Promise<void>,
//   } | void
// }
// LOG_PLUGINS: unset, "", "all" or "*" enable every registered plugin; "none", "0" or "off" none; "a,b" only those named.

export const parsePluginFilter = (env = process.env.LOG_PLUGINS) => {
	const v = String(env ?? "").trim().toLowerCase();
	if (v === "" || v === "all" || v === "*") return { all: true, names: new Set() };
	if (v === "none" || v === "0" || v === "off") return { all: false, names: new Set() };
	return { all: false, names: new Set(v.split(",").map((s) => s.trim()).filter(Boolean)) };
};

export const createPluginRegistry = ({ enabled = parsePluginFilter() } = {}) => {
	const plugins = [];
	const started = [];
	const on = (name) => enabled.all || enabled.names.has(String(name).toLowerCase());
	const register = (plugin) => {
		if (on(plugin.name)) plugins.push(plugin);
		return api;
	};
	const api = {
		register,
		registerAll: (list) => (list.forEach(register), api),
		start(ctx) {
			for (const plugin of plugins) {
				const r = plugin.setup(ctx) ?? {};
				started.push({ name: plugin.name, handle: r.handle, spaPaths: r.spaPaths ?? [], ownAuth: r.ownAuth ?? [], stop: r.stop });
			}
			return api;
		},
		async handle(req, res, url, helpers) {
			for (const p of started) if (p.handle && (await p.handle(req, res, url, helpers))) return true;
			return false;
		},
		ownsAuth: (pathname) => started.some((p) => p.ownAuth.includes(pathname)),
		isSpaPath: (pathname) => started.some((p) => p.spaPaths.includes(pathname)),
		names: () => started.map((p) => p.name),
		async stop() {
			for (const p of started) {
				try {
					await p.stop?.();
				} catch (e) {
					console.log(`plugin ${p.name}: stop failed`, e.message);
				}
			}
		},
	};
	return api;
};
