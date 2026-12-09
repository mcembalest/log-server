// A message between threads carries checks, not claims (docs/threads.md): each ref names something the receiver could
// look at itself, and it is checked when sent, so the receiver reads "✓ commit 249751f in ~/Code/log" instead of taking
// the sender's word. Kinds: commit:<hash>[@<repo dir>], entry:<log.sqlite id>, todo:<id>, path:<file>.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";

const expand = (p) => String(p).replace(/^~(?=\/|$)/, homedir());
const REPOS = ["~/Code/log", "~/Artifacts", "~/Ref"];

const commitIn = (hash, dirs) => {
	for (const d of dirs) {
		try {
			execFileSync("git", ["-C", expand(d), "cat-file", "-e", `${hash}^{commit}`], { stdio: "ignore", timeout: 3000 });
			return d;
		} catch {}
	}
};

// refs: strings; todoIds: ids on the user's list (open or done); db: log.sqlite path.
export const checkRefs = (refs, { todoIds = new Set(), db } = {}) =>
	(Array.isArray(refs) ? refs : []).slice(0, 12).map((raw) => {
		const s = String(raw).trim();
		const [kind, ...rest] = s.split(":");
		const v = rest.join(":").trim();
		if (kind === "commit") {
			const [hash, repo] = v.split("@");
			if (!/^[0-9a-f]{6,40}$/i.test(hash)) return { ref: s, ok: false, why: "not a commit hash" };
			const where = commitIn(hash, repo ? [repo] : REPOS);
			return where ? { ref: s, ok: true, why: `in ${where}` } : { ref: s, ok: false, why: `not in ${repo ?? REPOS.join(", ")}` };
		}
		if (kind === "entry") {
			const id = Number(v);
			if (!Number.isInteger(id) || !db) return { ref: s, ok: false, why: "not an entry id" };
			try {
				const h = new Database(db, { readonly: true });
				const row = h.query("select json_extract(record,'$.kind') k from entries where id = ?").get(id);
				h.close();
				return row ? { ref: s, ok: true, why: row.k } : { ref: s, ok: false, why: "no such entry" };
			} catch (e) {
				return { ref: s, ok: false, why: `unreadable (${e?.message ?? e})` };
			}
		}
		if (kind === "todo") return todoIds.has(v) ? { ref: s, ok: true, why: "on the list" } : { ref: s, ok: false, why: "not on the list" };
		if (kind === "path") return existsSync(expand(v)) ? { ref: s, ok: true, why: "exists" } : { ref: s, ok: false, why: "missing" };
		return { ref: s, ok: false, why: "unknown kind (commit:, entry:, todo:, path:)" };
	});

export const refsLine = (checked) => (checked.length ? `\nChecks: ${checked.map((c) => `${c.ok ? "✓" : "✗"} ${c.ref} (${c.why})`).join(" · ")}` : "");
