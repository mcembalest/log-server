// One thread's path through meaning, computed off the server's event loop (a worker thread of ./semantic.mjs).
// Turns: what came in (the user, third-person notes) and what the thread said, in order (as ~/Workers/explorer/semantic/turns.mjs).
// Each is embedded once by nomic-embed-text v1.5 on the local llama-server and kept in
// $LOG_HOME/semantic.sqlite, a cache that can be rebuilt. Then, in the thread's top 6 principal directions (where the
// test with Math 69711 found its structure): nested regions, each region's turns split by spherical k-means inside
// their parent only, so the partition nests by construction; and for each region its own chart, the top two principal
// directions of its turns (an atlas: zooming in re-reads the axes; Math 18:06). Results in ~/Workers/explorer/semantic/README.md.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

const { dbPath, storePath, thread, port, compute } = workerData;
const KINDS = "('log.user','log.third','pi.assistant')";
const P = 6, TOP_K = 5, K = 3, MIN = 30, DEPTH = 4;

function turns() {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const rows = db.prepare(`select id, record from entries where conversation_id = ? and json_extract(record,'$.kind') in ${KINDS} order by id`).all(thread);
	db.close();
	const out = [];
	let last = 0;
	for (const r of rows) {
		const e = JSON.parse(r.record);
		let text = "", at = e.data?.at;
		const who = e.kind === "log.user" ? "max" : e.kind === "log.third" ? "note" : "thread";
		if (e.kind === "pi.assistant") {
			const m = e.model?.[0] ?? e.data?.message ?? {};
			text = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
			at ??= m.timestamp;
		} else text = e.data?.text ?? "";
		text = String(text).trim();
		if (text.length < 12 || text === "·") continue;
		at = typeof at === "number" ? at : at ? Date.parse(at) : last;
		last = at || last;
		out.push({ id: Number(r.id), who, at: last, text });
	}
	return out;
}

const ask = (type) => new Promise((ok) => { parentPort.once("message", ok); parentPort.postMessage({ type }); });

// nomic's context is 2048 tokens: a text too long for it is halved until it fits (as embed-local.mjs).
async function embed(text) {
	for (let n = Math.min(text.length, 5000); ; n = Math.floor(n / 2)) {
		const r = await (await fetch(`http://127.0.0.1:${port}/v1/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: ["clustering: " + text.slice(0, n)] }) })).json();
		if (r.data) { const e = r.data[0].embedding, s = Math.hypot(...e); return Float32Array.from(e, (x) => x / s); }
		if (n < 200) throw new Error(JSON.stringify(r).slice(0, 200));
	}
}

const T = turns();
const store = new DatabaseSync(storePath);
store.exec("create table if not exists vec (entry integer primary key, thread integer not null, v blob not null); create index if not exists vec_thread on vec(thread)");
const have = new Map(store.prepare("select entry, v from vec where thread = ?").all(thread).map((r) => [Number(r.entry), new Float32Array(r.v.buffer, r.v.byteOffset, r.v.byteLength / 4)]));
const missing = T.filter((t) => !have.has(t.id));
if (missing.length) {
	await ask("server");
	const put = store.prepare("insert or replace into vec (entry, thread, v) values (?, ?, ?)");
	let done = 0;
	for (const t of missing) {
		const v = await embed(t.text);
		put.run(t.id, thread, new Uint8Array(v.buffer));
		have.set(t.id, v);
		if (++done % 25 === 0) parentPort.postMessage({ type: "progress", done, total: missing.length });
	}
}
store.close();
if (!compute) { parentPort.postMessage({ type: "result", data: { embedded: missing.length } }); process.exit(0); }

// ---- compute ----
const N = T.length, D0 = 768;
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = (a) => { const n = Math.sqrt(dot(a, a)) || 1; return a.map((x) => x / n); };
let seed = 11;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const raw = T.map((t) => have.get(t.id));
const mean = new Float64Array(D0);
for (const v of raw) for (let j = 0; j < D0; j++) mean[j] += v[j] / N;
const C0 = raw.map((v) => { const c = new Float64Array(D0); let s = 0; for (let j = 0; j < D0; j++) { c[j] = v[j] - mean[j]; s += c[j] * c[j]; } s = Math.sqrt(s) || 1; for (let j = 0; j < D0; j++) c[j] /= s; return c; });
// Top principal directions by power iteration, deflated.
function pcs(rows, k, d) {
	const out = [];
	for (let q = 0; q < k; q++) {
		let v = unit(Array.from({ length: d }, () => rnd() - 0.5));
		for (let it = 0; it < 40; it++) {
			const w = new Float64Array(d);
			for (const x of rows) { const s = dot(x, v); for (let j = 0; j < d; j++) w[j] += s * x[j]; }
			for (const p of out) { const c = dot(w, p); for (let j = 0; j < d; j++) w[j] -= c * p[j]; }
			v = unit([...w]);
		}
		out.push(v);
	}
	return out;
}
// Who is speaking shapes an embedding as much as what about (the user's short asks against the thread's long answers): on
// main the first direction split the two. Each speaker's own mean is taken out, so the axes are topics.
const speakerMean = (rows) => {
	const m = {}, n = {};
	T.forEach((t, i) => { const a = (m[t.who] ??= new Float64Array(D0)); for (let j = 0; j < D0; j++) a[j] += rows[i][j]; n[t.who] = (n[t.who] ?? 0) + 1; });
	for (const k in m) for (let j = 0; j < D0; j++) m[k][j] /= n[k];
	return m;
};
const sm = speakerMean(C0);
for (const [i, t] of T.entries()) { const c = C0[i], a = sm[t.who]; let s = 0; for (let j = 0; j < D0; j++) { c[j] -= a[j]; s += c[j] * c[j]; } s = Math.sqrt(s) || 1; for (let j = 0; j < D0; j++) c[j] /= s; }
const B = pcs(C0, P, D0);
const X = C0.map((x) => unit(B.map((b) => dot(x, b))));

function kmeans(mem, k) {
	const C = [X[mem[Math.floor(rnd() * mem.length)]]];
	while (C.length < k) {
		const w = mem.map((n) => Math.min(...C.map((c) => 1 - dot(X[n], c))));
		let t = rnd() * w.reduce((a, b) => a + b, 0), i = 0;
		while ((t -= w[i]) > 0 && i < mem.length - 1) i++;
		C.push(X[mem[i]]);
	}
	let lab = [];
	for (let it = 0; it < 40; it++) {
		lab = mem.map((n) => { let b = 0, bs = -2; C.forEach((c, i) => { const s = dot(X[n], c); if (s > bs) { bs = s; b = i; } }); return b; });
		for (let i = 0; i < k; i++) { const m = mem.filter((_, q) => lab[q] === i); if (m.length) C[i] = unit(X[0].map((_, j) => m.reduce((s, n) => s + X[n][j], 0))); }
	}
	return C.map((_, i) => mem.filter((_, q) => lab[q] === i)).filter((m) => m.length).sort((a, b) => b.length - a.length);
}

// Labels: the words most over-represented in a region's turns, against the whole thread.
const STOP = new Set("that this with from have will what when then they them their there were been which would about into only also your just more than each like does dont it's isn't here it’s don’t isn’t can't won't should could still because these those other some most every after before over under while where being doing done make made want need says said said, them. much very well back first last next same both such please look gives give thing things right sure okay yes good mean know think going really".split(" "));
const words = T.map((t) => new Set(t.text.toLowerCase().match(/[a-z][a-z'’-]{3,}/g) ?? []));
const df = new Map();
for (const w of words) for (const x of w) df.set(x, (df.get(x) ?? 0) + 1);
const label = (mem) => {
	const tf = new Map();
	for (const n of mem) for (const x of words[n]) tf.set(x, (tf.get(x) ?? 0) + 1);
	return [...tf].filter(([x, f]) => f >= Math.max(3, mem.length * 0.04) && !STOP.has(x) && !/['’]/.test(x) && !/^https?$/.test(x) && df.get(x) < N * 0.5)
		.map(([x, f]) => [x, (f / mem.length) * Math.log(N / df.get(x))]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([x]) => x).join(" · ");
};

// Each region's chart: its turns, centred on their mean, on their own top two principal directions.
const chart = (mem) => {
	const m = X[0].map((_, j) => mem.reduce((s, n) => s + X[n][j], 0) / mem.length);
	const rows = mem.map((n) => X[n].map((x, j) => x - m[j]));
	const [e1, e2] = pcs(rows, 2, P);
	const xy = rows.map((r) => [dot(r, e1), dot(r, e2)]);
	const s = Math.max(1e-9, ...xy.flat().map(Math.abs));
	return xy.flatMap(([x, y]) => [Math.round((x / s) * 1000) / 1000, Math.round((y / s) * 1000) / 1000]);
};

const regions = [];
const grow = (mem, id, parent, depth) => {
	regions.push({ id, parent, depth, label: depth ? label(mem) : "", mem, xy: chart(mem) });
	if (depth >= DEPTH || mem.length < 2 * MIN) return;
	const kids = kmeans(mem, depth ? K : TOP_K).filter((m) => m.length >= MIN / 2);
	if (kids.length < 2) return;
	kids.forEach((m, i) => grow(m, `${id}.${i}`, id, depth + 1));
};
grow(T.map((_, i) => i), "r", null, 0);

parentPort.postMessage({
	type: "result",
	data: {
		thread, embedded: missing.length,
		turns: T.map((t) => ({ id: t.id, at: t.at, who: t.who, head: t.text.replace(/\s+/g, " ").slice(0, 140) })),
		regions,
		last: T.at(-1)?.id ?? 0,
	},
});
