// ---- the user's notes ----
// In a markdown artifact, everything above the first line that is exactly `## Agent notes` (trimmed) is the user's notes (their words
// on top, AI writing below). A `---` line is only a section break and means nothing here. droppedNotes(before, after, guard): what a new version took from the notes, or undefined when it
// took nothing that flags (no heading before, only additions, edits below the heading, or changes back to the user's own text).
//   - A line diff's hunk that deletes notes lines and inserts others pairs them in order (non-blank lines only): each
//     pair is a change, before → after. The deleted lines left over are removals. An inserted line that was below the
//     heading before moved up; it pairs with nothing.
//   - A removed line whose text still occurs anywhere in the new version, notes or below the heading, isn't removed
//     (extended, or moved), and a change whose old text still occurs isn't a change (extended in place).
//   - Every line above the heading is guarded, whatever wrote it, except guard.moved (notesGuard): AI lines a version not
//     written by the user moved up from below the heading, and that no user-written version has in its notes.
//   - guard.max: the trimmed lines the user had in their notes. A change to one of them doesn't flag (a change back to their
//     wording).
// Returns { lines: [{ at (1-based in before), text }] (removals), changes: [{ at, before, after, alone }], diff (short
// unified diff), block (the removed lines, blanks included, for a restore) }.
const AGENT_HEADING = "## Agent notes";
const isBoundary = (l) => l.trim() === AGENT_HEADING;
export const notesOf = (source) => {
	const lines = String(source ?? "").split("\n");
	const rule = lines.findIndex(isBoundary);
	return rule < 0 ? undefined : lines.slice(0, rule);
};
// A version the user wrote: the view's save, or (before writers were recorded) an HTTP save labelled by the view.
const isUser = (v) => v.writer?.kind === "max" || (!v.writer && v.by === "http" && v.message === "edited by the user");
const trimmed = (lines) => (lines ?? []).map((l) => l.trim()).filter(Boolean);
const belowOf = (source) => {
	const lines = String(source ?? "").split("\n");
	return lines.slice(lines.findIndex(isBoundary) + 1 || lines.length);
};
// What guards the notes, from the versions before n: max, the trimmed lines the user wrote in their notes; moved, the lines a
// version not written by the user moved up from below the heading (above it there, below it in the version before), less
// max's. Only those are unguarded: text any writer added above the heading stays guarded.
export const notesGuard = (versions, n = Infinity) => {
	const vs = versions.filter((v) => v.n < n);
	const max = new Set(vs.filter(isUser).flatMap((v) => trimmed(notesOf(v.source))));
	const moved = new Set();
	vs.forEach((v, k) => {
		const p = vs[k - 1];
		if (!p || isUser(v)) return;
		const [was, below] = [new Set(trimmed(notesOf(p.source))), new Set(trimmed(belowOf(p.source)))];
		for (const l of trimmed(notesOf(v.source))) if (!was.has(l) && below.has(l) && !max.has(l)) moved.add(l);
	});
	return { max, moved };
};
// Two lines that differ only in /media/ paths (a diagram redrawn to aaf-flow-2.svg, -3, ...).
const MEDIA = /\/media\/[^\s)"'\]>]+/g;
export const mediaSwap = (x, y) => x !== y && x.search(MEDIA) >= 0 && x.replace(MEDIA, "\0") === y.replace(MEDIA, "\0");

export const droppedNotes = (before, after, { max = new Set(), moved = new Set() } = {}) => {
	const a = notesOf(before);
	if (!a?.some((l) => l.trim())) return undefined;
	const b = notesOf(after) ?? String(after ?? "").split("\n"); // the heading itself gone: all of it is (old) notes ground
	const bText = String(after ?? ""); // the whole new version: a line moved below the heading is still there
	const his = (l) => max.has(l.trim());
	const guarded = (l) => !moved.has(l.trim());
	const wasBelow = new Set(trimmed(belowOf(before))); // an inserted line from here moved up: no change's new text
	// LCS over the non-blank lines (a blank line matched far away would split a hunk; notes are short, and capped so a
	// huge one can't stall a commit).
	const ai = a.flatMap((l, i) => (l.trim() ? [i] : [])).slice(0, 2000);
	const bi = b.flatMap((l, j) => (l.trim() ? [j] : [])).slice(0, 2000);
	const [A, B] = [ai.map((i) => a[i]), bi.map((j) => b[j])];
	const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
	for (let x = A.length - 1; x >= 0; x--) for (let y = B.length - 1; y >= 0; y--) L[x][y] = A[x] === B[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
	const edits = []; // hunks: { del: [[index in a, index in b where it would sit]], ins: [index in b] }
	for (let x = 0, y = 0, h; x < A.length || y < B.length; ) {
		if (x < A.length && y < B.length && A[x] === B[y]) {
			x++, y++, (h = undefined);
			continue;
		}
		if (!h) edits.push((h = { del: [], ins: [] }));
		if (y < B.length && (x >= A.length || L[x][y + 1] >= L[x + 1][y])) h.ins.push(bi[y++]);
		else h.del.push([ai[x++], bi[y] ?? b.length]);
	}
	const gone = [];
	const changes = [];
	for (const h of edits) {
		const ins = h.ins.filter((j) => !wasBelow.has(b[j].trim()));
		// alone: the hunk is one line for one line, so a restore can put it back in place.
		const alone = h.del.length === 1 && ins.length === 1;
		h.del.forEach(([i, j], k) => {
			if (k >= ins.length) return gone.push([i, j]);
			const after = b[ins[k]];
			if (mediaSwap(a[i], after)) return; // only a /media file path changed (a redrawn image): not a change of words
			if (guarded(a[i]) && !bText.includes(a[i].trim()) && !his(after)) changes.push({ at: i + 1, to: ins[k] + 1, before: a[i], after, alone });
		});
	}
	const kept = (l) => !l.trim() || !guarded(l) || bText.includes(l.trim()); // not a removal of the user's notes
	const lines = gone.filter(([i]) => !kept(a[i])).map(([i]) => ({ at: i + 1, text: a[i] }));
	if (!lines.length && !changes.length) return undefined;
	// Blank lines between two removed lines go with them (the diff matched them to blanks elsewhere), so a run of
	// removed paragraphs is one hunk and a restore keeps its paragraphs apart.
	const removed = new Set(gone.map(([i]) => i));
	for (let i = 0; i < a.length; i++) {
		if (removed.has(i) || a[i].trim()) continue;
		let p = i - 1;
		let q = i + 1;
		while (p >= 0 && !a[p].trim()) p--;
		while (q < a.length && !a[q].trim()) q++;
		if (removed.has(p) && removed.has(q) && a[p].trim() && a[q].trim()) gone.push([i, gone.find(([x]) => x > i)?.[1] ?? 0]);
	}
	gone.sort((x, y) => x[0] - y[0]);
	// Hunks of consecutive removed lines.
	const hunks = [];
	for (const [i, j] of gone) {
		const h = hunks.at(-1);
		if (h && h.i + h.n === i) h.n++;
		else hunks.push({ i, j, n: 1 });
	}
	const shown = hunks.filter((h) => a.slice(h.i, h.i + h.n).some((l) => !kept(l)));
	const parts = [
		...shown.map((h) => ({ at: h.i, text: [`@@ -${h.i + 1},${h.n} +${h.j},0 @@`, ...a.slice(h.i, h.i + h.n).map((l) => `-${l}`)] })),
		...changes.map((c) => ({ at: c.at - 1, text: [`@@ -${c.at},1 +${c.to},1 @@`, `-${c.before}`, `+${c.after}`] })),
	].sort((x, y) => x.at - y.at);
	const out = ["--- notes before", "+++ notes after", ...parts.flatMap((p) => p.text)];
	const diff = out.length > 42 ? [...out.slice(0, 40), `… ${out.length - 40} more lines`].join("\n") : out.join("\n");
	const block = shown.flatMap((h) => a.slice(h.i, h.i + h.n));
	while (block.length && !block.at(-1).trim()) block.pop();
	while (block.length && !block[0].trim()) block.shift();
	return { lines, changes: changes.map(({ to: _, ...c }) => c), diff, block };
};
// The newest source with the user's notes put back: a changed line that was changed alone (one line for one line) and is
// still in the newest notes goes back to its old text in place; removed lines, and other changed lines' old text (the
// new lines stay, as nothing is deleted on a guess), go on top, skipping lines already in the notes, with a blank
// line between them and what follows (keeps the heading on its own). When the newest has no
// `## Agent notes` left, one goes back under them, so the notes stay guarded.
export const restoreNotes = (newest, block, changes = []) => {
	const all = String(newest).split("\n");
	const rule = all.findIndex(isBoundary);
	const put = [...block];
	for (const c of changes) {
		const k = c.alone ? all.findIndex((l, x) => (rule < 0 || x < rule) && l === c.after) : -1;
		if (k >= 0) all[k] = c.before;
		else put.push(...(put.length ? [""] : []), c.before);
	}
	newest = all.join("\n");
	const notes = notesOf(newest);
	const have = (notes ?? []).join("\n");
	put.splice(0, put.length, ...put.filter((l) => !l.trim() || !have.includes(l.trim())));
	if (!put.some((l) => l.trim())) return newest;
	return `${put.join("\n")}\n\n${notes ? "" : `${AGENT_HEADING}\n\n`}${newest.replace(/^\n+/, "")}`;
};
