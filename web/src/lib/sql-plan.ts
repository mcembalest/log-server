// Shared pure-TypeScript SQL clause -> relational-algebra AST parser (zero Node/DOM deps).
// Used by both server (`harness/sql.ts`) and browser (`web/src/lib/bash-subcircuit.ts`, `python-subcircuit.ts`,
// `js-dataflow-runtime.ts`, `SqlWiring.tsx`) so embedded SQL inside Python, Bash, or JS unpacks into full SqlPlan DAGs.

export type SqlOpKind = "scan" | "filter" | "join" | "agg" | "project" | "sort" | "limit" | "union" | "op";

export type SqlPlanNode = {
	id: string;
	op: SqlOpKind;
	sym: string;
	label: string;
	detail?: string;
	rows?: number;
	bytes?: number;
	ms?: number;
	children: SqlPlanNode[];
};

export type SqlPlan = {
	engine: "duckdb" | "sqlite";
	source: "profile" | "ast";
	query: string;
	totalMs?: number;
	bytesScanned?: number;
	outPath?: string;
	root: SqlPlanNode;
};

const shortFile = (p: string) => {
	const clean = p.replace(/^['"]|['"]$/g, "");
	const parts = clean.split("/");
	return parts.length > 2 ? parts.slice(-2).join("/") : clean;
};

const stripComments = (sql: string) =>
	sql
		.replace(/--[^\n]*/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\s+/g, " ")
		.trim();

/**
 * Build a same-length masked copy of `sql` where single/double-quoted string contents and
 * nested parenthesized groups (depth >= 1) are replaced by spaces. Matching clause keywords
 * against `masked` guarantees keywords inside strings, CTEs, subqueries, or `EXTRACT(EPOCH FROM ts)`
 * / `OVER (ORDER BY ...)` never corrupt top-level clause boundaries.
 */
function maskSqlSubtrees(sql: string): string {
	const chars = sql.split("");
	let depth = 0;
	let quote = "";
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (quote) {
			if (ch === "\\" && i + 1 < chars.length) {
				chars[i] = " ";
				chars[i + 1] = " ";
				i++;
				continue;
			}
			if (ch === quote) {
				// Handle SQL doubled-quote escape ''
				if (chars[i + 1] === quote) {
					chars[i] = " ";
					chars[i + 1] = " ";
					i++;
					continue;
				}
				quote = "";
			}
			chars[i] = " ";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			chars[i] = " ";
			continue;
		}
		if (ch === "(") {
			depth++;
			chars[i] = " ";
			continue;
		}
		if (ch === ")") {
			if (depth > 0) depth--;
			chars[i] = " ";
			continue;
		}
		if (depth > 0) chars[i] = " ";
	}
	return chars.join("");
}

/** Match a top-level clause between `startRe` and the next top-level clause boundary on `masked`, slicing `orig`. */
function extractTopClause(orig: string, masked: string, startRe: RegExp, stopRe: RegExp): string | undefined {
	const m = startRe.exec(masked);
	if (!m) return undefined;
	const bodyStart = m.index + m[0].length;
	const tailMasked = masked.slice(bodyStart);
	const stop = stopRe.exec(tailMasked);
	const bodyEnd = stop ? bodyStart + stop.index : orig.length;
	const slice = orig.slice(bodyStart, bodyEnd).trim();
	return slice || undefined;
}

/** Parse a single SELECT / WITH query body into a relational-algebra operator tree. */
function parseSelectTree(cleaned: string, nid: () => string): SqlPlanNode {
	// Handle top-level UNION / UNION ALL / INTERSECT / EXCEPT outside parentheses
	const setParts = splitTopLevelSetOp(cleaned);
	if (setParts.length > 1) {
		const children = setParts.map((p) => parseSelectTree(p.sql, nid));
		const opName = setParts[1].op.toUpperCase();
		return { id: nid(), op: "union", sym: "∪", label: opName, detail: opName, children };
	}

	// Collect CTE alias names (including optional column list: WITH a(x, y) AS (...), b AS (...))
	const cteNames = new Set<string>();
	for (const m of cleaned.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s*([a-zA-Z_]\w*)(?:\s*\([^)]*\))?\s+as\s*\(/gi)) {
		cteNames.add(m[1].toLowerCase());
	}

	const masked = maskSqlSubtrees(cleaned);

	// Locate the main outer SELECT (after any WITH ... AS (...) prelude)
	const outerSelM = /\bselect\b/i.exec(masked);
	const mainStart = outerSelM ? outerSelM.index : 0;
	const mainOrig = cleaned.slice(mainStart);
	const mainMasked = masked.slice(mainStart);

	// Extract FROM/JOIN targets from top-level main query first, then fall back to inner CTEs if main only scans CTE aliases.
	const extractScansAndJoins = (origPart: string, maskedPart: string) => {
		const fromList: Array<{ raw: string; detail: string }> = [];
		const joinList: Array<{ jt: string; raw: string; cond: string; detail: string }> = [];
		const fromClause = extractTopClause(
			origPart,
			maskedPart,
			/\bfrom\s+/i,
			/\b(?:where|group\s+by|having|order\s+by|limit|offset|union|intersect|except)\b|;/i,
		);
		if (fromClause) {
			const fm = maskSqlSubtrees(fromClause);
			// First base table before any JOIN
			const firstJoinM = /\b(?:(?:left|right|inner|outer|full|cross|natural)\s+)*(?:outer\s+)?join\b/i.exec(fm);
			const basePart = firstJoinM ? fromClause.slice(0, firstJoinM.index).trim() : fromClause;
			// Comma-separated base tables at top level
			const baseMask = maskSqlSubtrees(basePart);
			let start = 0;
			const baseChunks: string[] = [];
			for (let i = 0; i <= baseMask.length; i++) {
				if (i === baseMask.length || baseMask[i] === ",") {
					const chunk = basePart.slice(start, i).trim();
					if (chunk) baseChunks.push(chunk);
					start = i + 1;
				}
			}
			for (const chunk of baseChunks) {
				const tm = /^([\w."'\/~-]+(?:\([^)]*\))?)/.exec(chunk);
				if (tm && !/^\($/.test(tm[1])) {
					fromList.push({ raw: tm[1].replace(/^['"]|['"]$/g, ""), detail: `FROM ${chunk}` });
				}
			}
			// Explicit JOIN clauses
			const joinRe = /\b((?:(?:left|right|inner|outer|full|cross|natural)\s+)*(?:outer\s+)?join)\s+/gi;
			const jMatches = [...fm.matchAll(joinRe)];
			for (let i = 0; i < jMatches.length; i++) {
				const jm = jMatches[i];
				const startPos = jm.index! + jm[0].length;
				const endPos = i + 1 < jMatches.length ? jMatches[i + 1].index! : fromClause.length;
				const segOrig = fromClause.slice(startPos, endPos).trim();
				const segMask = fm.slice(startPos, endPos).trim();
				const tblM = /^([\w."'\/~-]+(?:\([^)]*\))?)/.exec(segOrig);
				if (!tblM) continue;
				const onM = /\bon\s+/i.exec(segMask);
				const cond = onM ? segOrig.slice(onM.index + onM[0].length).trim() : "";
				joinList.push({
					jt: jm[1].toLowerCase().replace(/\s+/g, " ").trim(),
					raw: tblM[1].replace(/^['"]|['"]$/g, ""),
					cond,
					detail: `${jm[1].trim()} ${segOrig}`,
				});
			}
		}
		return { fromList, joinList };
	};

	const mainFrom = extractScansAndJoins(mainOrig, mainMasked);
	const scans: SqlPlanNode[] = [];
	const seen = new Set<string>();
	const addScan = (raw: string, detail: string) => {
		if (!raw || cteNames.has(raw.toLowerCase())) return;
		const lbl = shortFile(raw);
		if (!seen.has(lbl)) {
			seen.add(lbl);
			scans.push({ id: nid(), op: "scan", sym: "R", label: lbl, detail, children: [] });
		}
	};

	for (const f of mainFrom.fromList) addScan(f.raw, f.detail);

	// If main query only scans CTEs or a derived subquery, collect base table scans inside CTE/subquery bodies
	// (ignoring EXTRACT(... FROM ...), SUBSTRING(... FROM ...), TRIM(... FROM ...)).
	if (scans.length === 0) {
		const safeClean = cleaned
			.replace(/\b(?:extract|substring|trim|overlay)\s*\([^)]*\)/gi, " ")
			.replace(/'(?:''|\\.|[^'\\])*'/g, "''");
		for (const m of safeClean.matchAll(/\bfrom\s+([\w."'\/~-]+(?:\([^)]*\))?)/gi)) {
			addScan(m[1].replace(/^['"]|['"]$/g, ""), m[0].trim());
		}
	}
	if (!scans.length) scans.push({ id: nid(), op: "scan", sym: "R", label: "input", children: [] });

	let cur: SqlPlanNode = scans[0];
	for (let i = 1; i < scans.length; i++) {
		cur = { id: nid(), op: "join", sym: "⋈", label: "join", children: [cur, scans[i]] };
	}
	for (const jm of mainFrom.joinList) {
		if (cteNames.has(jm.raw.toLowerCase())) continue;
		const tbl = shortFile(jm.raw);
		const right: SqlPlanNode = { id: nid(), op: "scan", sym: "R", label: tbl, detail: jm.detail, children: [] };
		cur = {
			id: nid(),
			op: "join",
			sym: "⋈",
			label: jm.cond ? `${jm.jt.replace(/\s*join$/, "") || "inner"} · ${jm.cond}` : jm.jt,
			detail: jm.detail,
			children: [cur, right],
		};
	}

	const whereBody = extractTopClause(
		mainOrig,
		mainMasked,
		/\bwhere\s+/i,
		/\b(?:group\s+by|having|order\s+by|limit|offset|union|intersect|except)\b|;/i,
	);
	if (whereBody) {
		cur = { id: nid(), op: "filter", sym: "σ", label: whereBody, detail: `WHERE ${whereBody}`, children: [cur] };
	}

	const groupBody = extractTopClause(
		mainOrig,
		mainMasked,
		/\bgroup\s+by\s+/i,
		/\b(?:having|order\s+by|limit|offset|union|intersect|except)\b|;/i,
	);
	const selBody = extractTopClause(
		mainOrig,
		mainMasked,
		/\bselect\s+(?:distinct\s+)?/i,
		/\b(?:from|where|group\s+by|having|order\s+by|limit|offset|union|intersect|except)\b|;/i,
	);
	const hasAgg = selBody && /\b(count|sum|avg|min|max|string_agg|array_agg|json_group_array|group_concat)\s*\(/i.test(selBody);
	if (groupBody || hasAgg) {
		const gTxt = groupBody ? `by ${groupBody}` : "aggregate";
		cur = { id: nid(), op: "agg", sym: "γ", label: gTxt, detail: selBody ? `SELECT ${selBody}` : gTxt, children: [cur] };
	}

	const havingBody = extractTopClause(
		mainOrig,
		mainMasked,
		/\bhaving\s+/i,
		/\b(?:order\s+by|limit|offset|union|intersect|except)\b|;/i,
	);
	if (havingBody) {
		cur = { id: nid(), op: "filter", sym: "σ", label: `HAVING ${havingBody}`, detail: `HAVING ${havingBody}`, children: [cur] };
	}

	const orderBody = extractTopClause(mainOrig, mainMasked, /\border\s+by\s+/i, /\b(?:limit|offset|union|intersect|except)\b|;/i);
	const limitM = /\blimit\s+(\d+)/i.exec(mainMasked);
	const limitVal = limitM ? mainOrig.slice(limitM.index, limitM.index + limitM[0].length).match(/\d+/)?.[0] : undefined;
	if (orderBody || limitVal) {
		const bits = [orderBody, limitVal && `top ${limitVal}`].filter(Boolean);
		cur = { id: nid(), op: orderBody ? "sort" : "limit", sym: "τ", label: bits.join(" · "), detail: bits.join(" · "), children: [cur] };
	}

	if (selBody && !/^[\s*]+$/.test(selBody)) {
		if (selBody.length <= 120) {
			cur = { id: nid(), op: "project", sym: "π", label: selBody, detail: `SELECT ${selBody}`, children: [cur] };
		}
	}

	return cur;
}

function splitTopLevelSetOp(sql: string): Array<{ op: string; sql: string }> {
	const out: Array<{ op: string; sql: string }> = [];
	let depth = 0;
	let quote = "";
	let start = 0;
	let lastOp = "";
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		if (quote) {
			if (ch === "\\" && i + 1 < sql.length) {
				i++;
				continue;
			}
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")" && depth > 0) depth--;
		else if (depth === 0 && (i === 0 || /\s/.test(sql[i - 1]))) {
			const m = /^(union\s+all|union|intersect|except)(?=\s)/i.exec(sql.slice(i));
			if (m) {
				const part = sql.slice(start, i).trim();
				if (part) out.push({ op: lastOp, sql: part });
				lastOp = m[1].replace(/\s+/g, " ");
				i += m[0].length;
				start = i;
			}
		}
	}
	const tail = sql.slice(start).trim();
	if (tail) out.push({ op: lastOp, sql: tail });
	return out;
}

/**
 * Parse a SQL query string (`SELECT`, `WITH`, `INSERT`, `UPDATE`, `DELETE`, `EXPLAIN`) into a relational-algebra SqlPlan.
 * Returns undefined if the string is not a recognizable SQL statement.
 */
export function parseSqlToPlan(sql: string, engine: "duckdb" | "sqlite" = "sqlite"): SqlPlan | undefined {
	const cleaned = stripComments(sql).replace(/;+\s*$/, "").trim();
	if (!cleaned) return undefined;

	let seq = 0;
	const nid = () => `a${++seq}`;

	// EXPLAIN [QUERY PLAN] <inner>
	const expM = /^explain(?:\s+analyze)?(?:\s+query\s+plan)?\s+([\s\S]+)$/i.exec(cleaned);
	if (expM) {
		const inner = parseSqlToPlan(expM[1], engine);
		if (!inner) return undefined;
		return {
			engine,
			source: "ast",
			query: cleaned,
			root: { id: nid(), op: "op", sym: "?", label: "EXPLAIN", detail: cleaned, children: [inner.root] },
		};
	}

	// COPY (<query>) TO '<path>' ... (DuckDB export)
	const copyM = /^copy\s*\(([\s\S]+)\)\s+to\s+(['"][^'"]+['"]|\S+)/i.exec(cleaned);
	if (copyM) {
		const inner = parseSqlToPlan(copyM[1], engine);
		if (inner) {
			const dst = shortFile(copyM[2]);
			return {
				engine,
				source: "ast",
				query: cleaned,
				outPath: copyM[2].replace(/^['"]|['"]$/g, ""),
				root: { id: nid(), op: "op", sym: "↓", label: `COPY → ${dst}`, detail: cleaned, children: [inner.root] },
			};
		}
	}

	// SELECT / WITH
	if (/^(select|with)\b/i.test(cleaned)) {
		return { engine, source: "ast", query: cleaned, root: parseSelectTree(cleaned, nid) };
	}

	// INSERT [OR ...] INTO <table> ... [SELECT ...]
	const insM = /^insert(?:\s+or\s+\w+)?\s+into\s+([\w."'\/~-]+)([\s\S]*)$/i.exec(cleaned);
	if (insM) {
		const tbl = shortFile(insM[1]);
		const selIdx = insM[2].search(/\b(select|with)\b/i);
		const child: SqlPlanNode =
			selIdx >= 0
				? parseSelectTree(insM[2].slice(selIdx), nid)
				: { id: nid(), op: "scan", sym: "R", label: "VALUES", detail: insM[2].trim().slice(0, 80), children: [] };
		return {
			engine,
			source: "ast",
			query: cleaned,
			root: { id: nid(), op: "op", sym: "↓", label: `INSERT ${tbl}`, detail: cleaned, children: [child] },
		};
	}

	// UPDATE [OR ...] <table> SET <set> [WHERE <cond>]
	const updM = /^update(?:\s+or\s+\w+)?\s+([\w."'\/~-]+)\s+set\s+([\s\S]+)$/i.exec(cleaned);
	if (updM) {
		const tbl = shortFile(updM[1]);
		let cur: SqlPlanNode = { id: nid(), op: "scan", sym: "R", label: tbl, detail: `UPDATE ${tbl}`, children: [] };
		const whereM = /\bwhere\s+(.+?)(?=;|$)/i.exec(updM[2]);
		if (whereM) {
			cur = { id: nid(), op: "filter", sym: "σ", label: whereM[1].trim(), detail: `WHERE ${whereM[1].trim()}`, children: [cur] };
		}
		const setPart = updM[2].replace(/\bwhere\s+[\s\S]*$/i, "").trim();
		return {
			engine,
			source: "ast",
			query: cleaned,
			root: { id: nid(), op: "op", sym: "✎", label: `UPDATE ${tbl}`, detail: `SET ${setPart}`, children: [cur] },
		};
	}

	// DELETE FROM <table> [WHERE <cond>]
	const delM = /^delete\s+from\s+([\w."'\/~-]+)([\s\S]*)$/i.exec(cleaned);
	if (delM) {
		const tbl = shortFile(delM[1]);
		let cur: SqlPlanNode = { id: nid(), op: "scan", sym: "R", label: tbl, detail: `FROM ${tbl}`, children: [] };
		const whereM = /\bwhere\s+(.+?)(?=;|$)/i.exec(delM[2]);
		if (whereM) {
			cur = { id: nid(), op: "filter", sym: "σ", label: whereM[1].trim(), detail: `WHERE ${whereM[1].trim()}`, children: [cur] };
		}
		return {
			engine,
			source: "ast",
			query: cleaned,
			root: { id: nid(), op: "op", sym: "✕", label: `DELETE ${tbl}`, detail: cleaned, children: [cur] },
		};
	}

	// Fallback: string containing a SELECT / WITH clause after PRAGMA/ATTACH setup statements
	const embeddedSel = cleaned.match(/\b((?:with(?:\s+recursive)?\s+\w+\s+as\s*\([\s\S]+?\)\s*)?select\s+[\s\S]+)$/i);
	if (embeddedSel && /\bfrom\b/i.test(embeddedSel[1])) {
		return { engine, source: "ast", query: embeddedSel[1].trim(), root: parseSelectTree(embeddedSel[1].trim(), nid) };
	}

	return undefined;
}

const SQL_START_RE = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:select|with(?:\s+recursive)?|insert(?:\s+or\s+\w+)?\s+into|update(?:\s+or\s+\w+)?\s+\w+\s+set|delete\s+from|explain(?:\s+analyze)?(?:\s+query\s+plan)?|copy\s*\()/i;

/** Returns true if a string literal looks like an actual SQL statement (not casual prose). */
export function looksLikeSql(s: string): boolean {
	const t = s.trim();
	if (t.length < 10) return false;
	if (!SQL_START_RE.test(t)) return false;
	if (/^\s*select\b/i.test(t) && !/\b(from|where|union|values|pragma|\(\))\b/i.test(t) && !/\bselect\s+[\w.*()'"]+$/i.test(t)) {
		return false;
	}
	return true;
}

/** Extract all string literals (triple-quoted Python, single/double quotes, JS template literals) from a snippet. */
export function extractStringLiterals(src: string): string[] {
	const spans: Array<{ text: string; start: number; end: number }> = [];
	for (let i = 0; i < src.length; ) {
		const ch = src[i];
		if (ch === "'" || ch === '"' || ch === "`") {
			const tri = src.slice(i, i + 3);
			if (tri === '"""' || tri === "'''") {
				const end = src.indexOf(tri, i + 3);
				if (end >= 0) {
					spans.push({ text: src.slice(i + 3, end), start: i, end: end + 3 });
					i = end + 3;
					continue;
				}
			}
			const q = ch;
			let j = i + 1;
			let buf = "";
			while (j < src.length) {
				const c = src[j];
				if (c === "\\" && j + 1 < src.length) {
					const nxt = src[j + 1];
					if (nxt === "\n") {
						j += 2;
						continue;
					}
					buf += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt === "r" ? "\r" : nxt;
					j += 2;
					continue;
				}
				if (c === q) break;
				buf += c;
				j++;
			}
			if (j < src.length && src[j] === q) {
				spans.push({ text: buf, start: i, end: j + 1 });
				i = j + 1;
				continue;
			}
		}
		i++;
	}
	// Merge adjacent string literals separated only by whitespace (Python implicit concat) or `+`
	const out: string[] = [];
	for (let i = 0; i < spans.length; ) {
		let text = spans[i].text;
		let end = spans[i].end;
		let k = i + 1;
		while (k < spans.length) {
			const between = src.slice(end, spans[k].start);
			// Allow whitespace, Python string prefixes (f/r/u/b), or a single `+`
			if (/^(?:\s*(?:[+]\s*)?(?:[fFrRbBuU]{1,2})?\s*)$/.test(between)) {
				text += spans[k].text;
				end = spans[k].end;
				k++;
			} else {
				break;
			}
		}
		out.push(text);
		if (k > i + 1) {
			// Also keep individual spans in case two separate args happened to be whitespace-adjacent
			for (let m = i; m < k; m++) out.push(spans[m].text);
		}
		i = k;
	}
	return out;
}

/** Extract the first valid SqlPlan embedded in any code expression (Python, JS, or Bash). */
export function extractFirstSqlPlan(
	expr: string,
	defaultEngine: "duckdb" | "sqlite" = "sqlite",
	varSql?: Map<string, string>,
): SqlPlan | undefined {
	const engine: "duckdb" | "sqlite" = /\bduckdb\b/i.test(expr) ? "duckdb" : /\bsqlite/i.test(expr) ? "sqlite" : defaultEngine;
	// 1. Check direct string literals inside the expression
	for (const lit of extractStringLiterals(expr)) {
		if (!looksLikeSql(lit)) continue;
		const plan = parseSqlToPlan(lit, engine);
		if (plan) return plan;
	}
	// 2. Check variable reference passed to execute(q) / sql(query) / read_sql(sql, con)
	if (varSql && varSql.size > 0) {
		const callM = /\b(?:execute|executemany|executescript|sql|query|prepare|read_sql(?:_query)?)\s*\(\s*([A-Za-z_]\w*)/i.exec(expr);
		if (callM) {
			const bound = varSql.get(callM[1]);
			if (bound && looksLikeSql(bound)) {
				const plan = parseSqlToPlan(bound, engine);
				if (plan) return plan;
			}
		}
	}
	// 3. Truncated JSON fallback (e.g. runtime call.args cut off mid-"query" string with `...`)
	const truncQuery = /"query"\s*:\s*"([\s\S]+)$/.exec(expr);
	if (truncQuery) {
		const recovered = truncQuery[1]
			.replace(/\.\.\.\s*$/, "")
			.replace(/\\n/g, "\n")
			.replace(/\\t/g, "\t")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
		if (looksLikeSql(recovered)) {
			const plan = parseSqlToPlan(recovered, engine);
			if (plan) return plan;
		}
	}
	return undefined;
}
