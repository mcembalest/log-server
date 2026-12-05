// Readers' notes on a shared artifact, in Log's own view of it, the artifact editor. Every note on the share (GET /api/share/<id>/notes, all of
// them, whatever readers see), in small grey text under the block it was left on, with the reader's name and Resolve /
// Reopen (POST /api/share/<id>/notes/<noteId>). A block is found by its text, as the share page finds it
// (share/feedback-ui.js paint), so a note follows its block across versions; a note whose block is gone goes in a short
// list at the end. The boxes under blocks are plain DOM put next to react-markdown's nodes and repainted whenever the
// notes or the source change; the list at the end is React.
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { toast } from "sonner";

export type DocNote = { id: string; block: { index: number; text: string }; text: string; at: number; who: string; resolved: { at: number; by: string } | null };

const SEL = "p,h1,h2,h3,h4,li,tr,img,pre,blockquote";
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const textOf = (b: Element) => norm(b.tagName === "IMG" ? ((b as HTMLImageElement).alt || b.getAttribute("src") || "image") : (b.textContent ?? ""));
// Where a block's notes go: under it; a table row's under its table, an image's under its paragraph; a list item's inside it.
const anchorOf = (b: Element) => (b.tagName === "TR" ? (b.closest("table") ?? b) : b.tagName === "IMG" && b.parentElement?.tagName === "P" ? b.parentElement : b);
// A block rewritten since the note was left: the block whose words overlap the note's block most (at least half of the
// note's block's words), so a note follows an edited paragraph instead of falling to the end. Same rule as the share page.
const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []);
function nearest(t: string, texts: string[]) {
  const w = words(t);
  let best = -1, score = 0;
  texts.forEach((x, i) => {
    const v = words(x);
    if (!v.size || !w.size) return;
    let both = 0;
    for (const k of w) if (v.has(k)) both++;
    const s = v.size < 3 ? 0 : both / w.size;
    if (s > score) (score = s), (best = i);
  });
  return score >= 0.5 ? best : -1;
}
const when = (at: number) => new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function useDocNotes(id: number, on: boolean) {
  const [notes, setNotes] = useState<DocNote[] | null>(null);
  const load = useCallback(() => {
    fetch(`/api/share/${id}/notes`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((n: DocNote[] | null) => setNotes(Array.isArray(n) ? n : null));
  }, [id]);
  useEffect(() => {
    if (!on) return void setNotes(null);
    load();
    const f = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", f);
    return () => document.removeEventListener("visibilitychange", f);
  }, [on, load]);
  const set = useCallback(async (n: DocNote, resolved: boolean) => {
    const r = await fetch(`/api/share/${id}/notes/${n.id}`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ resolved }),
    }).catch(() => undefined);
    if (!r?.ok) return void toast.error(resolved ? "Couldn't resolve the note" : "Couldn't reopen the note", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    setNotes((ns) => ns?.map((x) => (x.id === n.id ? { ...x, resolved: resolved ? { at: Date.now(), by: "you" } : null } : x)) ?? null);
  }, [id]);
  // No native confirm (UI.md rule 8): the toast asks, its button does it.
  const remove = useCallback((n: DocNote) => void toast("Remove this note for good?", { action: { label: "Remove", onClick: () => void removeNow(n) } }), [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const removeNow = useCallback(async (n: DocNote) => {
    const r = await fetch(`/api/share/${id}/notes/${n.id}`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ remove: true }),
    }).catch(() => undefined);
    if (!r?.ok) return void toast.error("Couldn't remove the note", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    setNotes((ns) => ns?.filter((x) => x.id !== n.id) ?? null);
  }, [id]);
  return { notes, set, remove };
}

// One note as a line: who, the text, when, and Resolve / Reopen.
function line(n: DocNote, set: (n: DocNote, resolved: boolean) => void, remove: (n: DocNote) => void) {
  const d = document.createElement("div");
  d.className = n.resolved ? "opacity-50" : "";
  d.dataset.docNote = n.id;
  const who = document.createElement("span");
  who.className = "font-medium";
  who.textContent = n.who;
  d.append(who, document.createTextNode(` ${n.text} `));
  const meta = document.createElement("span");
  meta.className = "whitespace-nowrap opacity-70";
  meta.textContent = `· ${when(n.at)}${n.resolved ? " · resolved" : ""} `;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "underline underline-offset-2 hover:text-foreground";
  b.textContent = n.resolved ? "Reopen" : "Resolve";
  b.onclick = () => ((b.disabled = true), set(n, !n.resolved));
  const x = document.createElement("button");
  x.type = "button";
  x.className = "ml-2 underline underline-offset-2 hover:text-foreground";
  x.textContent = "Remove";
  x.onclick = () => remove(n);
  d.append(meta, b, x);
  return d;
}

// Paints the notes under their blocks in doc; answers the notes whose block is gone.
export function DocNotes({ doc, notes, set, remove, source }: { doc: HTMLElement | null; notes: DocNote[] | null; set: (n: DocNote, resolved: boolean) => void; remove: (n: DocNote) => void; source: string }) {
  const [rest, setRest] = useState<DocNote[]>([]);
  useLayoutEffect(() => {
    if (!doc) return;
    const clear = () => doc.querySelectorAll("[data-doc-notes]").forEach((e) => e.remove());
    clear();
    if (!notes?.length) return void setRest([]);
    const bs = [...doc.querySelectorAll(SEL)].filter((b) => !b.closest("[data-doc-notes],[data-doc-notes-rest]"));
    const texts = bs.map((b) => textOf(b).slice(0, 200));
    const groups = new Map<Element, { b: Element; list: DocNote[] }>();
    const gone: DocNote[] = [];
    for (const n of [...notes].sort((a, b) => a.at - b.at)) {
      const t = n.block.text;
      let hit = -1;
      for (let i = 0; i < bs.length; i++) if (texts[i] === t && (hit < 0 || i === n.block.index)) hit = i;
      if (hit < 0 && t) hit = texts.findIndex((x) => x.slice(0, 60) === t.slice(0, 60));
      if (hit < 0 && t) hit = nearest(t, texts);
      if (hit < 0) {
        gone.push(n);
        continue;
      }
      const a = anchorOf(bs[hit]);
      const g = groups.get(a) ?? { b: bs[hit], list: [] };
      g.list.push(n);
      groups.set(a, g);
    }
    for (const [a, g] of groups) {
      const box = document.createElement("div");
      box.dataset.docNotes = "";
      box.className = "not-prose mt-1 mb-3 flex flex-col gap-0.5 font-sans text-xs leading-snug text-muted-foreground";
      for (const n of g.list) box.append(line(n, set, remove));
      if (g.b.tagName === "LI") g.b.append(box);
      else a.insertAdjacentElement("afterend", box);
    }
    setRest(gone);
    return clear;
  }, [doc, notes, set, remove, source]);
  if (!rest.length) return null;
  return (
    <div data-doc-notes-rest className="not-prose mt-10 flex flex-col gap-1 border-t pt-3 font-sans text-xs text-muted-foreground">
      <span>Notes on parts no longer here</span>
      {rest.map((n) => (
        <div key={n.id} className={n.resolved ? "opacity-50" : ""}>
          <span className="font-medium">{n.who}</span> {n.text} <span className="opacity-70">(on “{n.block.text.slice(0, 60)}”) · {when(n.at)}{n.resolved ? " · resolved" : ""}</span>{" "}
          <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => set(n, !n.resolved)}>
            {n.resolved ? "Reopen" : "Resolve"}
          </button>{" "}
          <button type="button" className="ml-1 underline underline-offset-2 hover:text-foreground" onClick={() => remove(n)}>
            Remove
          </button>
        </div>
      ))}
    </div>
  );
}
