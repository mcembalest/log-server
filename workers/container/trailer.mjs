// The Job trailer's text: a commit message with "Job: <id>" added (jobs.mjs re-exports it). No imports, so the
// log-worker image (workers/container) runs this same file as its prepare-commit-msg hook:
//   node trailer.mjs JOBID MSGFILE [SOURCE [SHA]]   (rewrites MSGFILE in place; never fails)
import { readFileSync, writeFileSync } from "node:fs";

// A commit message with "Job: <id>" added, so that Job: and a Todo: trailer are its last two lines, Todo: last: a
// "Todo: …" line anywhere after the subject (an agent may write it before Co-Authored-By) moves to the end, and both go
// at the end of the trailer block (a new one if the last paragraph isn't one). comments: the message is for an editor
// (git's "#" lines, and a verbose diff after the scissors line, follow it). A message with a Job trailer already, or an
// empty one, is returned as it is.
export const withJobTrailer = (text, id, { comments = false } = {}) => {
	let lines = String(text).split("\n");
	let tail = [];
	if (comments) {
		const cut = lines.findIndex((l) => /^# -+ >8 -+$/.test(l));
		if (cut >= 0) [lines, tail] = [lines.slice(0, cut), lines.slice(cut)];
	}
	const content = (l) => l.trim() !== "" && !(comments && l.startsWith("#"));
	if (lines.some((l) => content(l) && /^Job:\s*\S/.test(l))) return text;
	const last = () => {
		let i = lines.length - 1;
		while (i >= 0 && !content(lines[i])) i--;
		return i;
	};
	if (last() < 0) return text;
	// The subject paragraph's end: a Todo: line before it is part of the message, not a trailer.
	let body = lines.findIndex(content);
	while (body < lines.length && lines[body].trim() !== "") body++;
	let todo;
	for (let k = lines.length - 1; k > body; k--) {
		if (!/^Todo:\s*\S+\s*$/.test(lines[k])) continue;
		todo = lines[k].trim();
		const blankAround = (lines[k - 1] ?? "").trim() === "" && (lines[k + 1] ?? "").trim() === "";
		lines.splice(k, blankAround ? 2 : 1); // a Todo: paragraph of its own goes with one of its blank lines
		break;
	}
	const i = last();
	const trailerLine = (l) => /^[A-Za-z0-9-]+:\s/.test(l);
	let s = i;
	while (s > 0 && lines[s - 1].trim() !== "") s--;
	const trailers = s > 0 && lines.slice(s, i + 1).every(trailerLine);
	lines.splice(i + 1, 0, ...(trailers ? [] : [""]), `Job: ${id}`, ...(todo ? [todo] : []));
	return [...lines, ...tail].join("\n");
};

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
	const [id, msgFile, source] = process.argv.slice(2);
	try {
		if (id && msgFile) {
			const text = readFileSync(msgFile, "utf8");
			const out = withJobTrailer(text, id, { comments: source !== "message" });
			if (out !== text) writeFileSync(msgFile, out);
		}
	} catch {}
}
