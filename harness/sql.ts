// Native SQL tool for code mode (DuckDB + read-only SQLite/Parquet/JSON/CSV) that captures the real
// physical relational-algebra operator DAG via DuckDB JSON profiling so Codemode.tsx renders nested
// SQL wiring diagrams (scans -> filter sigma -> join bowtie -> group gamma -> sort/limit tau) with
// exact row counts, byte widths, and per-operator timings.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { conf } from "../server/config.ts";
import { parseSqlToPlan, type SqlOpKind, type SqlPlan, type SqlPlanNode } from "../web/src/lib/sql-plan.ts";

export { parseSqlToPlan, type SqlOpKind, type SqlPlan, type SqlPlanNode };

const execFileAsync = promisify(execFile);
const DUCKDB_BIN = "/opt/homebrew/bin/duckdb";
const MAX_LIMIT = 2000;

const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

const strOf = (v: unknown): string => {
	if (v == null) return "";
	if (Array.isArray(v)) return v.map(strOf).filter(Boolean).join(", ");
	if (typeof v === "object") return JSON.stringify(v);
	return String(v);
};

const shortFile = (f: string) => {
	const clean = f.replace(/^\/Users\/[^/]+\//, "~/");
	const parts = clean.split("/").filter(Boolean);
	return parts.length > 2 ? parts.slice(-2).join("/") : clean;
};

const classifyOp = (rawName: string): { op: SqlOpKind; sym: string } => {
	const u = rawName.toUpperCase();
	if (u.includes("SCAN") || u.includes("READ_") || u.includes("VALUES") || u.includes("DUMMY")) return { op: "scan", sym: "R" };
	if (u.includes("FILTER")) return { op: "filter", sym: "σ" };
	if (u.includes("JOIN") || u.includes("CROSS_PRODUCT")) return { op: "join", sym: "⋈" };
	if (u.includes("GROUP_BY") || u.includes("AGGREGATE") || u.includes("DISTINCT")) return { op: "agg", sym: "γ" };
	if (u.includes("TOP_N") || u.includes("ORDER_BY")) return { op: "sort", sym: "τ" };
	if (u.includes("LIMIT")) return { op: "limit", sym: "τ" };
	if (u.includes("UNION") || u.includes("INTERSECT") || u.includes("EXCEPT")) return { op: "union", sym: "∪" };
	if (u.includes("PROJECTION") || u.includes("WINDOW") || u.includes("UNNEST")) return { op: "project", sym: "π" };
	return { op: "op", sym: "λ" };
};

const labelFor = (
	op: SqlOpKind,
	rawName: string,
	extra: Record<string, unknown>,
	jsFiles?: Map<string, string>,
): { label: string; detail?: string } => {
	const tbl = strOf(extra.Table || extra.Function);
	const file = strOf(extra["Filename(s)"] || extra.File || extra.Files);
	const filters = strOf(extra.Filters || extra.Expression);
	const joinType = strOf(extra["Join Type"]);
	const cond = strOf(extra.Conditions);
	const groups = strOf(extra.Groups);
	const aggs = strOf(extra.Aggregates);
	const order = strOf(extra["Order By"]);
	const top = strOf(extra.Top || extra.Limit);
	const projs = strOf(extra.Projections);

	const detailBits = Object.entries(extra)
		.filter(([k]) => !k.startsWith("Estimated"))
		.map(([k, v]) => `${k}: ${strOf(v)}`);
	const detail = detailBits.length ? detailBits.join("\n") : undefined;

	if (op === "scan") {
		if (file) {
			const first = file.split(",")[0].trim();
			const jsName = jsFiles?.get(first);
			if (jsName) return { label: `${jsName} (JS)`, detail: `In-memory JS table: ${jsName}` };
			return { label: shortFile(first), detail };
		}
		if (tbl) return { label: tbl, detail };
		return { label: rawName.toLowerCase().replace(/_scan$/, ""), detail };
	}
	if (op === "filter") return { label: filters || "filter", detail };
	if (op === "join") {
		const jt = joinType ? joinType.toLowerCase() : "join";
		return { label: cond ? `${jt} · ${cond}` : jt, detail };
	}
	if (op === "agg") {
		const bits = [groups && `by ${groups}`, aggs].filter(Boolean);
		return { label: bits.join(" · ") || "aggregate", detail };
	}
	if (op === "sort") {
		const bits = [order, top && `top ${top}`].filter(Boolean);
		return { label: bits.join(" · ") || "sort", detail };
	}
	if (op === "limit") return { label: top ? `limit ${top}` : "limit", detail };
	if (op === "project") return { label: projs || rawName.toLowerCase(), detail };
	return { label: rawName.toLowerCase(), detail };
};

// Compress DuckDB's JSON profiling tree into a clean relational algebra DAG:
// drops RESULT_COLLECTOR & trivial pass-through PROJECTIONs, and splits pushed-down scan Filters
// into an explicit SCAN -> σ Filter edge so every predicate is visible in the wiring diagram.
export function compressDuckProfile(
	prof: any,
	query: string,
	opts?: { jsFiles?: Map<string, string>; outPath?: string },
): SqlPlan | undefined {
	const top = Array.isArray(prof?.operator) ? prof.operator[0] : prof?.children?.[0] ?? prof;
	if (!top || typeof top !== "object") return undefined;

	let seq = 0;
	let scannedSum = 0;
	const nextId = () => `n${++seq}`;

	const walk = (raw: any): SqlPlanNode | undefined => {
		if (!raw || typeof raw !== "object") return undefined;
		const name = String(raw.name || raw.operator_type || raw.operator_name || "OP");
		const upper = name.toUpperCase();
		const extra: Record<string, unknown> = (raw.extra_info && typeof raw.extra_info === "object" ? raw.extra_info : {}) as Record<string, unknown>;
		const rawKids = Array.isArray(raw.children) ? raw.children : [];
		const kids = rawKids.map(walk).filter((x: SqlPlanNode | undefined): x is SqlPlanNode => !!x);

		if (typeof raw.bytes_scanned === "number" && raw.bytes_scanned > 0) {
			scannedSum += raw.bytes_scanned;
		}

		let rows = typeof raw.intermediate_rows === "number" ? raw.intermediate_rows : typeof raw.operator_cardinality === "number" ? raw.operator_cardinality : undefined;
		const bytes = typeof raw.intermediate_size_bytes === "number" ? raw.intermediate_size_bytes : undefined;
		const ms = typeof raw.timing === "number" ? Math.round(raw.timing * 100000) / 100 : typeof raw.operator_timing === "number" ? Math.round(raw.operator_timing * 100000) / 100 : undefined;

		if (upper === "RESULT_COLLECTOR" || upper === "EXPLAIN_ANALYZE" || upper === "QUERY_ROOT") {
			return kids[0];
		}

		// COPY_TO_FILE wraps an export query: render it as a clean sink node (prefer child's row count over DuckDB's 1-row summary)
		if (upper === "COPY_TO_FILE" || upper === "PHYSICAL_COPY_TO_FILE") {
			const outLbl = opts?.outPath ? shortFile(opts.outPath) : "file";
			const outRows = kids[0]?.rows ?? rows;
			return {
				id: nextId(),
				op: "limit",
				sym: "↓",
				label: `write ${outLbl}`,
				detail: opts?.outPath ? `COPY TO ${opts.outPath}` : undefined,
				rows: outRows,
				bytes,
				ms,
				children: kids,
			};
		}

		const { op, sym } = classifyOp(name);

		// DuckDB UNION is a zero-copy passthrough pipeline whose own operator_cardinality stays 0;
		// infer its true output row count from the sum of its branch inputs so downstream wires stay accurate.
		if (op === "union" && (rows === undefined || rows === 0) && kids.length > 0 && kids.some((k: SqlPlanNode) => (k.rows ?? 0) > 0)) {
			rows = kids.reduce((s: number, k: SqlPlanNode) => s + (k.rows ?? 0), 0);
		}

		// Drop redundant pass-through projections that only rename #0/#1 without computing expressions
		if (op === "project" && upper === "PROJECTION" && kids.length === 1) {
			const proj = strOf(extra.Projections);
			if (!proj || /^[#\w.,\s]+$/.test(proj)) {
				const child = kids[0];
				if (rows !== undefined && child.rows === undefined) child.rows = rows;
				return child;
			}
		}

		const { label, detail } = labelFor(op, name, extra, opts?.jsFiles);

		// Split pushed-down scan filter into SCAN -> σ Filter so predicates visibly narrow the wire
		const pushedFilter = op === "scan" ? strOf(extra.Filters) : "";
		if (op === "scan" && pushedFilter) {
			const scanNode: SqlPlanNode = {
				id: nextId(),
				op: "scan",
				sym: "R",
				label,
				detail,
				rows: typeof extra["Estimated Cardinality"] === "string" ? Number(extra["Estimated Cardinality"]) || rows : rows,
				bytes,
				ms: ms ? Math.round(ms * 50) / 100 : ms,
				children: kids,
			};
			return {
				id: nextId(),
				op: "filter",
				sym: "σ",
				label: pushedFilter,
				detail: `Pushed filter on ${label}: ${pushedFilter}`,
				rows,
				bytes,
				ms: ms ? Math.round(ms * 50) / 100 : ms,
				children: [scanNode],
			};
		}

		return { id: nextId(), op, sym, label, detail, rows, bytes, ms, children: kids };
	};

	const root = walk(top);
	if (!root) return undefined;
	const totalMs = typeof prof?.latency === "number" ? Math.round(prof.latency * 100000) / 100 : undefined;
	const ioRead = typeof prof?.io?.total_bytes_read === "number" ? prof.io.total_bytes_read : 0;
	const bytesScanned = Math.max(scannedSum, ioRead) || undefined;
	return { engine: "duckdb", source: "profile", query, totalMs, bytesScanned, outPath: opts?.outPath, root };
}

const safeIdent = (name: string) => {
	const clean = name.replace(/[^a-zA-Z0-9_]/g, "");
	if (!clean || /^[0-9]/.test(clean)) throw new Error(`Invalid SQL identifier: ${name}`);
	return clean;
};

const attachStmt = (alias: string, rawPath: string, defaultDb: string) => {
	const a = safeIdent(alias);
	const resolved = rawPath === "log" ? defaultDb : expandHome(rawPath);
	const esc = resolved.replace(/'/g, "''");
	const kind = /\.(sqlite|sqlite3|db)$/i.test(resolved) ? "TYPE SQLITE, READ_ONLY" : "READ_ONLY";
	return `ATTACH '${esc}' AS ${a} (${kind});`;
};

const copyFormatFor = (outPath: string) => {
	if (/\.parquet$/i.test(outPath)) return "FORMAT PARQUET, COMPRESSION ZSTD";
	if (/\.jsonl$|\.ndjson$/i.test(outPath)) return "FORMAT JSON";
	if (/\.json$/i.test(outPath)) return "FORMAT JSON, ARRAY true";
	if (/\.csv$/i.test(outPath)) return "FORMAT CSV, HEADER true";
	return "FORMAT PARQUET, COMPRESSION ZSTD";
};

// Push LIMIT cap+1 into DuckDB for unbounded single SELECT/WITH queries so large tables never serialize 100k+ rows to stdout.
const boundQuery = (qClean: string, cap: number) => {
	if (qClean.includes(";")) return qClean;
	if (!/^(select|with)\b/i.test(qClean)) return qClean;
	if (/\blimit\s+\d+\s*(offset\s+\d+)?$/i.test(qClean)) return qClean;
	return `SELECT * FROM (${qClean}) _q LIMIT ${cap + 1}`;
};

export const sqlTool = ({
	defaultDb,
	recordPlan,
}: {
	defaultDb: string;
	recordPlan?: (nestedCallId: string, plan: SqlPlan) => void;
}) =>
	defineTool({
		name: "sql",
		subject: (args: any, outcome?: any) => {
			const out: Record<string, string | number | string[]> = {};
			if (args?.db) out.db = String(args.db).slice(0, 80);
			if (args?.out) out.path = String(args.out).slice(0, 120);
			if (args?.tables && typeof args.tables === "object") out.tables = Object.keys(args.tables).slice(0, 8);
			const q = typeof args?.query === "string" ? args.query.replace(/\s+/g, " ").trim() : "";
			if (q) out.query = q.slice(0, 120);
			const rows = outcome?.structuredOutput?.rowCount;
			if (typeof rows === "number") out.rows = rows;
			return out;
		},
		description:
			"Run SQL natively via DuckDB (reads Parquet, JSON/JSONL, CSV, read-only SQLite/DuckDB databases, and in-memory JS arrays via tables) and emit its real relational-algebra execution wiring plan with row counts, bytes scanned, and per-operator timings. Use db: 'log' for ~/.log/log.sqlite, attach: { alias: path } for multi-DB joins, tables: { name: jsArray } to SQL-join in-memory JS/classifier results, and out: '/path/out.parquet' to materialize large results directly to disk with zero LLM context cost.",
		parameters: obj({
			query: str({ description: "SQL query to execute (SELECT / WITH / DESCRIBE / SUMMARIZE, or semicolon-separated TEMP VIEW + SELECT)." }),
			db: opt(str({ description: "Optional SQLite/DuckDB database path, or 'log' for ~/.log/log.sqlite (attached read-only as default schema)." })),
			attach: opt(map(str(), { description: "Optional map of { alias: path | 'log' } to attach multiple SQLite/DuckDB databases read-only for cross-DB joins." })),
			tables: opt(map(arr(unknown()), { description: "Optional map of { tableName: jsRowArray } injected as DuckDB TEMP VIEWs so SQL can join in-memory JS/classifier outputs against files or DBs." })),
			out: opt(str({ description: "Optional output file path (.parquet, .jsonl, .json, .csv): streams results straight to disk inside DuckDB with 0 rows returned to JS/LLM." })),
			limit: opt(num({ description: "The user rows to return to the script when out is omitted (default 200, max 2000). Pushed into DuckDB to prevent unbounded serialization." })),
		}),
		structuredOutputSchema: {
			type: "object",
			properties: {
				engine: { type: "string" },
				rowCount: { type: "number" },
				totalRows: { type: "number" },
				truncated: { type: "boolean" },
				columns: { type: "array", items: { type: "string" } },
				durationMs: { type: "number" },
				bytesScanned: { type: "number" },
				out: { type: "string" },
				outBytes: { type: "number" },
				rows: { type: "array" },
			},
		},
		callers: ["tools"],
		replay: "safe",
		execute: async ({ query, db, attach, tables, out, limit }, api) => {
			const cap = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit ?? conf("codemode.sqlDefaultLimit"))));
			const dir = mkdtempSync(join(tmpdir(), "log-sql-"));
			const profPath = join(dir, "profile.json");
			const jsFiles = new Map<string, string>();
			const t0 = Date.now();
			try {
				const setup: string[] = [];
				if (db) {
					setup.push(attachStmt("logdb", db, defaultDb));
					setup.push("USE logdb;");
				}
				if (attach) {
					for (const [alias, rawPath] of Object.entries(attach)) {
						setup.push(attachStmt(alias, rawPath, defaultDb));
					}
				}
				if (tables) {
					for (const [name, rows] of Object.entries(tables)) {
						const ident = safeIdent(name);
						const fpath = join(dir, `js_${ident}.json`);
						writeFileSync(fpath, JSON.stringify(rows));
						jsFiles.set(fpath, ident);
						const esc = fpath.replace(/'/g, "''");
						setup.push(`CREATE TEMP VIEW ${ident} AS SELECT * FROM read_json_auto('${esc}');`);
					}
				}
				// Enable profiling AFTER setup/ATTACH/TEMP VIEW creation so the profile captures only the user's query DAG
				setup.push("SET enable_profiling = 'json';");
				setup.push(`SET profiling_output = '${profPath.replace(/'/g, "''")}';`);

				const qClean = query.trim().replace(/;+\s*$/, "");
				const outPath = out ? expandHome(out) : undefined;
				let execSql: string;
				if (outPath) {
					const escOut = outPath.replace(/'/g, "''");
					execSql = `COPY (${qClean}) TO '${escOut}' (${copyFormatFor(outPath)});`;
				} else {
					execSql = `${boundQuery(qClean, cap)};`;
				}
				const fullSql = [...setup, execSql].join("\n");

				const { stdout } = await execFileAsync(DUCKDB_BIN, ["-json", "-c", fullSql], {
					timeout: 30_000,
					maxBuffer: 32 * 1024 * 1024,
				});
				const durationMs = Date.now() - t0;

				let plan: SqlPlan | undefined;
				try {
					const profRaw = JSON.parse(readFileSync(profPath, "utf8"));
					plan = compressDuckProfile(profRaw, qClean, { jsFiles, outPath });
				} catch {}
				if (!plan) plan = parseSqlToPlan(qClean, "duckdb");

				const cid = (api as any)?.callId;
				if (plan && typeof cid === "string" && cid.includes("/") && recordPlan) {
					recordPlan(cid, plan);
				}

				if (outPath) {
					let outBytes = 0;
					try {
						outBytes = statSync(outPath).size;
					} catch {}
					const writtenRows = plan?.root?.rows ?? 0;
					const structuredOutput = {
						engine: "duckdb",
						rowCount: writtenRows,
						totalRows: writtenRows,
						truncated: false,
						columns: [] as string[],
						durationMs,
						bytesScanned: plan?.bytesScanned ?? 0,
						out: outPath,
						outBytes,
						rows: [] as any[],
					};
					return {
						content: [{ type: "text", text: JSON.stringify(structuredOutput) }],
						structuredOutput,
					};
				}

				let allRows: any[] = [];
				const trimmed = stdout.trim();
				if (trimmed) {
					try {
						const parsed = JSON.parse(trimmed);
						allRows = Array.isArray(parsed) ? parsed : [parsed];
					} catch {
						const idx = trimmed.lastIndexOf("\n[");
						const tail = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
						try {
							const parsed = JSON.parse(tail);
							allRows = Array.isArray(parsed) ? parsed : [parsed];
						} catch {}
					}
				}

				const truncated = allRows.length > cap;
				const rows: any[] = allRows.slice(0, cap);
				const columns = rows[0] && typeof rows[0] === "object" ? Object.keys(rows[0]) : [];
				const structuredOutput = {
					engine: "duckdb",
					rowCount: rows.length,
					totalRows: truncated ? cap : rows.length,
					truncated,
					columns,
					durationMs,
					bytesScanned: plan?.bytesScanned ?? 0,
					rows,
				};
				return {
					content: [{ type: "text", text: JSON.stringify(structuredOutput) }],
					structuredOutput,
				};
			} finally {
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {}
			}
		},
	});
