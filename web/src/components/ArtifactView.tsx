// An open artifact, the Claude desktop pattern: its own thread on the left (the main chat's messages and composer,
// talking to the artifact's conversation) and the artifact on the right: Preview | Code, the version switcher,
// copy and full screen. On a phone, tabs: Thread | Artifact. Loaded on demand by ArtifactHost (ArtifactCard.tsx).
// A room opens the same way: its thread on the left and its members on the right. Above either, the home path.
import { ChatArea, Dress, PlainToggle, Region, useWear } from "@/components/Clothes"
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, ChevronLeft, ChevronRight, Copy, Ellipsis, ExternalLink, Folder, Maximize2, Minimize2, RefreshCw, Search, Share2, X } from "lucide-react";
import { Modal } from "@/components/Modal";
import { FindBar, type FindMarks } from "@/components/FindBar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { createPortal } from "react-dom";
import Markdown from "react-markdown";
import { toast } from "sonner";
import {
  Composer,
  currentStep,
  draftKey,
  InfoHost,
  type Message,
  NewMessagePill,
  Offline,
  readDraft,
  Replies,
  Sender,
  StepLine,
  Transcript,
  useConnected,
  useMobile,
  useTranscript,
  viewerMarkdown,
  UpdatePill,
} from "@/App";
import {
  closeAll,
  type ArtifactMeta,
  homePath,
  isRoom,
  membersOf,
  openArtifact,
  RoomTree,
  typeIcon,
  useArtifacts,
} from "@/components/ArtifactCard";
import { Code } from "@/components/FileViewer";
import { dirname, fileUrl, resolveFrom } from "@/lib/files";
import { Badge } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { downloadUrl, prepareUrl } from "@/lib/download";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { RawBar, RawLog, useRaw } from "@/components/RawView";
import { useView } from "@/lib/view";
import { cn } from "@/lib/utils";
import { markRoom } from "@/lib/use";
import { postOnce } from "@/lib/send";
import { usd } from "@/lib/cost";
import { CostPill } from "@/components/CostPill";
import { costIn, useThreadCosts } from "@/lib/threadCost";
import { embedFetch } from "@/lib/embed";
import { DocNotes, useDocNotes } from "@/components/DocNotes";

const EXT: Record<string, string> = {
  react: "tsx",
  html: "html",
  svg: "svg",
  markdown: "md",
};
const fileName = (a: ArtifactMeta) =>
  a.path?.split("/").pop() ??
  `artifact.${a.type === "code" ? (a.language ?? "txt") : EXT[a.type]}`;

// A wide modal (components/Modal) at #artifact/<id>: the home path as its title, the file it writes to under it, the
// artifact's or the room's lesson. Esc in the composer leaves the composer; the full-screen preview takes Esc first.
// pin: something held above the thread's chat (a todo opened in its owner's thread); the thread side opens first.
export default function ArtifactView({ id, onClose, pin }: { id: number; onClose: () => void; pin?: ReactNode }) {
  const { thread, list, rooms } = useArtifacts();
  const item = list.find((i) => i.id === id);
  const room = isRoom(rooms, id) ? rooms.find((r) => r.id === id) : undefined;
  if (room) markRoom(id); // usage events record it as room/<id> (lib/use.ts)
  const artifact = thread.artifact;
  const title = artifact?.title ?? item?.title ?? room?.title ?? "Artifact";
  // Its exact cost, this week and lifetime (one figure when they agree): its thread, plus everything homed in it for a room.
  // The pill before the dollars marks the week, as its preview does (UI.md §Rules 7).
  const costs = useThreadCosts();
  const life = costIn(id, costs.life, list, rooms);
  // The two totals come from separately cached reads, so the week can briefly run ahead of lifetime; never show that.
  const week = Math.min(costIn(id, costs.week, list, rooms), life);
  const spent = life > 0 && (
    <span className="flex shrink-0 items-center gap-1.5 tabular-nums" data-artifact-cost>
      <CostPill cost={week} />
      {usd(week) === usd(life) ? usd(life) : `${usd(week)} this week · ${usd(life)} lifetime`}
    </span>
  );
  // A file-backed artifact: where each version is written.
  const sub = !artifact?.path ? spent || undefined : (
    <span className="flex items-center gap-1.5" data-artifact-path title={artifact.path}>
      {/* Truncated from the left, so the file name stays (rtl for the ellipsis, bdi keeps the path's order). */}
      <span className="min-w-0 truncate text-left [direction:rtl]">
        <bdi>{artifact.path.replace(/^\/Users\/[^/]+/, "~")}</bdi>
      </span>
      {spent && <span>·</span>}
      {spent}
      {artifact.readOnly && (
        <Badge variant="secondary" className="font-normal" data-artifact-readonly>
          read-only
        </Badge>
      )}
    </span>
  );
  return (
    <Modal
      wide
      title={<Breadcrumb id={id} title={title} room={!!room} />}
      sub={sub}
      lesson="artifacts"
      onClose={onClose}
      data-modal="artifact"
      data-artifact-modal
    >
      <ArtifactBody id={id} pin={pin} />
    </Modal>
  );
}

function ArtifactBody({ id, pin }: { id: number; pin?: ReactNode }) {
  const { thread, rooms } = useArtifacts();
  const mobile = useMobile();
  const room = isRoom(rooms, id);
  const artifact = thread.artifact;
  // Kept (lib/view), so a reload after an update returns to the same side.
  const [kept, setKept] = useView<"thread" | "artifact">(`artifact.${id}.tab`, "artifact");
  const [pinTab, setPinTab] = useState<"thread" | "artifact">("thread");
  const [tab, setTab] = pin ? [pinTab, setPinTab] : [kept, setKept];

  if (thread.missing)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="m-auto text-sm text-muted-foreground">
          No such artifact.
        </div>
      </div>
    );

  const threadPane = <Thread key={id} id={id} room={!!room} pin={pin} />;
  const panel = room ? (
    <RoomPanel id={id} />
  ) : artifact ? (
    <Panel artifact={artifact} />
  ) : (
    <div className="m-auto text-sm text-muted-foreground">Loading…</div>
  );
  if (mobile)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as typeof tab)}
          className="min-h-0 flex-1 gap-0"
        >
          <TabsList className="mx-auto my-1.5">
            <TabsTrigger value="thread">Thread</TabsTrigger>
            <TabsTrigger value="artifact">{room ? "Room" : "Artifact"}</TabsTrigger>
          </TabsList>
          {/* Both stay mounted, so the thread keeps its place and the frame its state. */}
          <TabsContent
            value="thread"
            forceMount
            className="min-h-0 flex-1 data-[state=inactive]:hidden"
          >
            {threadPane}
          </TabsContent>
          <TabsContent
            value="artifact"
            forceMount
            className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
          >
            {panel}
          </TabsContent>
        </Tabs>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[min(34rem,38%)] min-w-80 flex-col border-r">
          {threadPane}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">{panel}</div>
      </div>
    </div>
  );
}

// ---- The thread ----
// The main chat's transcript and composer (useTranscript, Transcript, Composer), talking to this artifact's
// conversation: its own Reply and Info (Replies), queue, "New message" pill, Show earlier, and draft (draftKey).

// The home path, then the open thing: each room a step you can click back to; the main chat closes the modal.
function Breadcrumb({ id, title, room }: { id: number; title: string; room: boolean }) {
  const { rooms, list } = useArtifacts();
  const path = homePath(rooms, list, id);
  return (
    <nav className="flex min-w-0 items-center gap-1" aria-label="Where it lives" data-breadcrumb>
      {path.map((r, i) => (
        // On a narrow screen the steps between the main chat and the nearest room fold into "…".
        <Fragment key={r.id}>
          {i === 1 && path.length > 2 && (
            <span className="flex shrink-0 items-center gap-1 sm:hidden">
              <button
                onClick={() => openArtifact(path[path.length - 1].id)}
                title={path.slice(1).map((x) => x.title).join(" › ")}
                aria-label={`Up to ${path[path.length - 1].title}`}
                className="text-muted-foreground hover:text-foreground"
              >
                …
              </button>
              <ChevronRight className="size-3.5 text-muted-foreground/60" />
            </span>
          )}
          <span className={cn("flex min-w-0 items-center gap-1", i > 0 && i < path.length - 1 && "max-sm:hidden", r.home == null ? "shrink-0" : "shrink")}>
          <button
            onClick={() => (r.home == null ? closeAll() : openArtifact(r.id))}
            className={cn(
              "max-w-[9rem] min-w-0 truncate text-muted-foreground transition-colors hover:text-foreground",
              r.home == null ? "shrink-0" : "shrink",
            )}
            data-breadcrumb-room={r.id}
            data-use={r.home == null ? "Main chat" : "Open room"}
          >
            {r.home == null ? "Main chat" : r.title}
          </button>
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />
          </span>
        </Fragment>
      ))}
      {room && <Folder className="size-3.5 shrink-0 text-muted-foreground" />}
      <span className="min-w-0 shrink truncate">{title}</span>
    </nav>
  );
}

// A room's contents, exactly as in the Artifacts list (RoomTree): tiles, foldable sub-rooms, the ⋯ menu everywhere.
function RoomPanel({ id }: { id: number }) {
  const { rooms, list } = useArtifacts();
  const n = membersOf(list, rooms, id).length;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-room-panel>
      <div className="flex items-center gap-1.5 border-b px-3 py-2 text-xs text-muted-foreground">
        <Folder className="size-3.5" />
        {n} {n === 1 ? "item" : "items"}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <RoomTree room={id} empty="Nothing here yet. Ask the room's thread to make something, or move something in." />
      </div>
    </div>
  );
}

function Thread({ id, room, pin }: { id: number; room?: boolean; pin?: ReactNode }) {
  const { thread } = useArtifacts()
  const mobile = useMobile()
  const { messages, live, queue } = thread
  const t = useTranscript({ messages, live, queue })
  const rawOn = useRaw()
  const wear = useWear(id)
  const connected = useConnected()
  const input = useRef<HTMLTextAreaElement>(null)
  const draft = draftKey(id)
  const [replying, setReplying] = useState<Message | undefined>(() => readDraft(draft).replyTo)
  const cancelReply = useCallback(() => setReplying(undefined), [])
  const [info, setInfo] = useState<{ id: number; steps?: boolean }>()
  const replies = useMemo(
    () => ({
      reply: (m: Message) => {
        setReplying(m)
        input.current?.focus()
      },
      info: (id: number, steps?: boolean) => setInfo({ id, steps }),
      jump: t.jump,
    }),
    [t.jump],
  )
  const post = useCallback(
    (what: string, body?: object) =>
      // Send and steer ride over one flaky try, as the main chat's do (the nonce keeps a retry from doubling).
      what === "send" || what === "steer"
        ? postOnce(`/api/artifacts/${id}/${what}`, body ?? {})
        : fetch(`/api/artifacts/${id}/${what}`, {
            method: "POST",
            ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
          }),
    [id],
  )
  const onSend = useCallback(
    (text: string, replyTo?: number, images?: string[]) => post("send", { text, replyTo, images }),
    [post],
  )
  const onRetry = useCallback(() => void post("retry"), [post])
  const onStop = useCallback(() => void post("stop"), [post])
  const onSteer = useCallback((item: string) => void post("steer", { id: item }), [post])
  // A live block (a Qcard) in this thread sends its answer here, not to the main chat.
  const sendHere = useCallback((text: string, via: "card") => post("send", { text, via }), [post])
  return (
    <Replies.Provider value={replies}>
      <Sender.Provider value={sendHere}>
        <Dress wear={wear} className="flex h-full min-h-0 flex-col" attrs={{ "data-artifact-thread": "" }}>
          <RawBar before={<PlainToggle />} context={`/api/artifacts/${id}/context`} />
          {rawOn && <RawLog base={`/api/artifacts/${id}/raw`} />}
          {!rawOn && pin}
          {!rawOn && <Region where="top" />}
          <ChatArea>
          <div
            ref={t.main}
            onScroll={t.onScroll}
            className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]", rawOn && "hidden")}
          >
            <div ref={t.content} className="flex flex-col gap-2 px-3 py-4">
              {!t.turns.length && !live.busy && !queue.length && (
                <div className="py-8 text-center text-sm text-muted-foreground">
                  {room
                    ? "Talk to this room; its thread knows what it holds."
                    : "Ask for a change; each one is a new version."}
                </div>
              )}
              <Transcript t={t} live={live} queue={queue} retry={onRetry} onSteer={onSteer} />
            </div>
          </div>
          </ChatArea>
          <div
            className={cn(
              "relative px-3 pb-3",
              mobile && "pb-[max(env(safe-area-inset-bottom),0.75rem)]",
            )}
          >
            <NewMessagePill t={t} />
            {/* What the thread is doing now and whether log is reachable, as the main chat's header shows; hidden when idle and connected. */}
            <Offline connected={connected} inline />
            <UpdatePill inline />
            <StepLine busy={live.busy} step={live.busy ? currentStep(messages) : undefined} className="mb-2" />
            {!rawOn && <Region where="bottom" className="px-0 pb-2" />}
            <Composer
              input={input}
              busy={live.busy}
              replying={replying}
              onCancelReply={cancelReply}
              onSend={onSend}
              onStop={onStop}
              draft={draft}
            />
          </div>
        </Dress>
        <InfoHost target={info} turns={t.turns} onClose={() => setInfo(undefined)} />
      </Sender.Provider>
    </Replies.Provider>
  );
}

// ---- The artifact ----

type Version = { n: number; source: string; message?: string; at?: number };
const sources = new Map<string, Promise<Version>>();
const frames = new Map<string, Promise<string | null>>();
const sourceOf = (id: number, n: number) => {
  const key = `${id}:${n}`;
  if (!sources.has(key))
    sources.set(
      key,
      fetch(`/api/artifacts/${id}?version=${n}`).then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(String(r.status))),
      ),
    );
  return sources.get(key)!;
};
// The frame's srcdoc, with this view's origin for our bundle; null for markdown and code (rendered here).
const frameOf = (id: number, n: number) => {
  const key = `${id}:${n}`;
  if (!frames.has(key))
    frames.set(
      key,
      embedFetch(`/api/artifacts/${id}/frame?version=${n}`).then(async (r) =>
        r.status === 204
          ? null
          : r.ok
            ? (await r.text())
                .split("__ARTIFACT_ORIGIN__")
                .join(location.origin)
            : Promise.reject(new Error(String(r.status))),
      ),
    );
  return frames.get(key)!;
};

// "Sync live version" (sharing.mjs): only on an artifact that has a share. A tap republishes its newest version to the
// share's fixed URL; nothing is published otherwise.
type Share = { url: string; live: { version: number; at: number } | null; pendingCount?: number };
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
function SyncLive({ id, version }: { id: number; version: number }) {
  const [share, setShare] = useState<Share>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  // Refetch when a new version lands or the Share modal changes the share, so a share made in an open view shows here.
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(`/api/share/${id}`)
        .then((r) => (r.ok ? r.json() : undefined))
        .then((s) => live && setShare(s))
        .catch(() => {});
    load();
    const on = (e: Event) => (e as CustomEvent).detail === id && load();
    window.addEventListener("log:share", on);
    return () => {
      live = false;
      window.removeEventListener("log:share", on);
    };
  }, [id, version]);
  if (!share) return null;
  const sync = async () => {
    setBusy(true);
    const r = await fetch(`/api/share/${id}/sync`, { method: "POST", headers: { "x-log-secret": "1" } }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) return void toast.error("Couldn't sync", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    setShare(await r.json());
    setDone(true);
    setTimeout(() => setDone(false), 2500);
  };
  const behind = !share.live || share.live.version < version;
  return (
    <div className="flex min-w-0 basis-full items-center justify-end gap-1.5 sm:ml-auto sm:basis-auto" data-artifact-sync>
      <a
        href={share.url}
        target="_blank"
        rel="noreferrer"
        className={cn("min-w-0 truncate text-xs tabular-nums text-muted-foreground underline-offset-2 hover:underline", behind && "text-foreground")}
        title={
          share.live
            ? `Open ${share.url} · the artifact is at v${version}${behind ? ", not yet pushed" : ""}`
            : `Open ${share.url} · not published yet · the artifact is at v${version}`
        }
      >
        {done
          ? "Synced"
          : share.live
            ? `${share.url.replace(/^https?:\/\//, "")} · v${share.live.version} · ${clock(share.live.at)}`
            : `${share.url.replace(/^https?:\/\//, "")} · not live yet`}
        <ExternalLink className="ml-0.5 inline size-3 align-[-1px]" />
      </a>
      {/* At phone width the button says "Sync" so the row fits. */}
      <Button variant={behind ? "default" : "outline"} size="sm" className="shrink-0" disabled={busy} onClick={sync} title={`Push v${version} to ${share.url}`}>
        <RefreshCw className={cn(busy && "animate-spin")} />
        {busy ? "Syncing…" : <>Sync<span className="max-sm:hidden"> live version</span>{share.pendingCount ? ` · ${share.pendingCount}` : ""}<span className="max-sm:hidden">{share.pendingCount ? ` note${share.pendingCount === 1 ? "" : "s"}` : ""}</span></>}
      </Button>
    </div>
  );
}

// The Share button and its modal (sharing.mjs): make a private web page of the artifact, say who may open it, and push
// the newest version to it. POST /api/share/<id> {emails} creates the share if there is none, sets the emails, then syncs.
const EMAIL_RE = /^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()"]+$/;
type Preview = { on: boolean; title: string; description: string; image: string };
type KeyRec = { label: string; hash: string; made: number; revoked?: number };
type ShareRec = { url: string; project?: string; emails: string[]; live: { version: number; at: number } | null; preview?: Preview; keys?: KeyRec[]; comments?: "own" | "all" };
const NO_PREVIEW: Preview = { on: false, title: "", description: "", image: "" };
// The share's link preview (POST /api/share/<id>/preview): off by default. On, / carries only
// the title, description and card (public, so iMessage, Slack and X can show them) and the page moves to /read/ behind
// the same emails. The switch, and Save, re-publish the live version.
function LinkPreview({ id, rec, title, onSaved }: { id: number; rec: ShareRec; title: string; onSaved: (r: ShareRec) => void }) {
  const [pv, setPv] = useState<Preview>(rec.preview ?? NO_PREVIEW);
  const [busy, setBusy] = useState(false);
  const saved = rec.preview ?? NO_PREVIEW;
  const post = async (next: Preview) => {
    setBusy(true);
    const r = await fetch(`/api/share/${id}/preview`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify(next),
    }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setPv(saved);
      return void toast.error("Couldn't change the link preview", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    }
    const done: ShareRec = await r.json();
    setPv(done.preview ?? NO_PREVIEW);
    onSaved(done);
    toast.success(next.on ? "Link preview on" : "Link preview off");
  };
  const dirty = pv.title !== saved.title || pv.description !== saved.description || pv.image !== saved.image;
  const imageOk = !pv.image || /^\/media\/[^/?#\s]+$/.test(pv.image.trim());
  return (
    <div className="flex flex-col gap-1.5 border-t pt-3" data-share-preview data-dirty={dirty || undefined}>
      <label className="flex items-center justify-between gap-2 text-sm">
        <span>Link preview</span>
        <Switch checked={pv.on} disabled={busy} onCheckedChange={(on) => (setPv({ ...pv, on }), post({ ...pv, on }))} aria-label="Link preview" />
      </label>
      <span className="text-xs text-muted-foreground">Makes the title and image public.</span>
      {pv.on && (
        <>
          <Input value={pv.title} onChange={(e) => setPv({ ...pv, title: e.target.value })} placeholder={title} aria-label="Preview title" maxLength={200} disabled={busy} />
          <Input value={pv.description} onChange={(e) => setPv({ ...pv, description: e.target.value })} placeholder="Description (optional, one line)" aria-label="Preview description" maxLength={300} disabled={busy} />
          <Input value={pv.image} onChange={(e) => setPv({ ...pv, image: e.target.value })} placeholder="Image: the default card, or /media/…" aria-label="Preview image" disabled={busy} />
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={busy || !dirty || !imageOk} onClick={() => post(pv)}>
              {busy && <RefreshCw className="animate-spin" />}
              Save preview
            </Button>
            <a href={`${rec.url}/og.png`} target="_blank" rel="noreferrer" className="text-xs text-muted-foreground underline underline-offset-2">
              Card
            </a>
          </div>
        </>
      )}
      {busy && <span className="text-xs text-muted-foreground">Publishing…</span>}
    </div>
  );
}
// Who sees whose notes on the page (POST /api/share/<id>/comments): each reader sees
// only their own notes (the default) or everyone's, with names. Takes effect within a minute, without a re-publish.
function ReadersSee({ id, rec, onSaved }: { id: number; rec: ShareRec; onSaved: (r: ShareRec) => void }) {
  const [busy, setBusy] = useState(false);
  const mode = rec.comments === "all" ? "all" : "own";
  const set = async (next: "own" | "all") => {
    if (next === mode) return;
    setBusy(true);
    const r = await fetch(`/api/share/${id}/comments`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ mode: next }),
    }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok)
      return void toast.error("Couldn't change who sees comments", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    onSaved(await r.json());
    toast.success(next === "all" ? "Readers see all comments" : "Readers see only their own comments");
  };
  const opt = (m: "own" | "all", label: string) => (
    <Button size="sm" variant={mode === m ? "default" : "outline"} disabled={busy} aria-pressed={mode === m} onClick={() => set(m)} className="flex-1" data-share-comments-option={m}>
      {label}
    </Button>
  );
  return (
    <div className="flex flex-col gap-1.5 border-t pt-3" data-share-comments>
      <span className="text-sm">Readers see</span>
      <div className="flex gap-2" role="group" aria-label="Readers see">
        {opt("own", "Only their own comments")}
        {opt("all", "All comments")}
      </div>
      <span className="text-xs text-muted-foreground">All comments shows every note, with names, to anyone who can open this share.</span>
    </div>
  );
}
// Every note on the share, for the user whatever readers see (GET /api/share/<id>/notes): who, the block it's on (a tap closes the modal and scrolls the document there), the text, when, and Resolve /
// Reopen (POST /api/share/<id>/notes/<noteId>). A resolved note is hidden from other readers on the share.
type ShareNote = { id: string; block: { index: number; text: string }; text: string; at: number; who: string; resolved: { at: number; by: string } | null };
const BLOCKS = "p,h1,h2,h3,h4,li,tr,img,pre,blockquote";
// The document's block a note was left on, found by its text as the share page finds it.
function jumpTo(block: ShareNote["block"]) {
  const doc = document.querySelector("[data-artifact-doc]");
  if (!doc) return;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const want = norm(block.text).slice(0, 60);
  const el = [...doc.querySelectorAll<HTMLElement>(BLOCKS)].find((b) => norm(b.tagName === "IMG" ? (b as HTMLImageElement).alt : b.textContent ?? "").slice(0, 60) === want);
  if (!el) return void toast("That part is no longer in the document", { description: block.text.slice(0, 80) });
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.animate([{ backgroundColor: "color-mix(in oklab, var(--primary) 18%, transparent)" }, { backgroundColor: "transparent" }], { duration: 1800 });
}
function Comments({ id, onJump }: { id: number; onJump: (b: ShareNote["block"]) => void }) {
  const [notes, setNotes] = useState<ShareNote[] | null>();
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    let live = true;
    fetch(`/api/share/${id}/notes`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((n: ShareNote[] | null) => live && setNotes(n));
    return () => void (live = false);
  }, [id]);
  const set = async (n: ShareNote, resolved: boolean) => {
    setBusy(n.id);
    const r = await fetch(`/api/share/${id}/notes/${n.id}`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ resolved }),
    }).catch(() => undefined);
    setBusy(undefined);
    if (!r?.ok) return void toast.error(resolved ? "Couldn't resolve the note" : "Couldn't reopen the note", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    setNotes((ns) => ns?.map((x) => (x.id === n.id ? { ...x, resolved: resolved ? { at: Date.now(), by: "you" } : null } : x)));
  };
  // No native confirm (UI.md rule 8): the toast asks, its button does it.
  const remove = (n: ShareNote) => void toast("Remove this note for good?", { action: { label: "Remove", onClick: () => void removeNow(n) } });
  const removeNow = async (n: ShareNote) => {
    setBusy(n.id);
    const r = await fetch(`/api/share/${id}/notes/${n.id}`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ remove: true }),
    }).catch(() => undefined);
    setBusy(undefined);
    if (!r?.ok) return void toast.error("Couldn't remove the note", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    setNotes((ns) => ns?.filter((x) => x.id !== n.id));
  };
  const open = notes?.filter((n) => !n.resolved).length ?? 0;
  return (
    <div className="flex flex-col gap-1.5 border-t pt-3" data-share-notes>
      <span className="text-sm">
        Comments{notes?.length ? <span className="text-muted-foreground tabular-nums">{` · ${open} open of ${notes.length}`}</span> : null}
      </span>
      <span className="text-xs text-muted-foreground">Every note on the share. You see them all, whatever readers see; a resolved note is hidden from other readers.</span>
      {notes === undefined ? (
        <span className="text-xs text-muted-foreground">Loading…</span>
      ) : notes === null ? (
        <span className="text-xs text-destructive">Couldn't read the notes.</span>
      ) : !notes.length ? (
        <span className="text-xs text-muted-foreground">No notes yet.</span>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {notes.map((n) => (
            <li key={n.id} className={cn("flex flex-col gap-0.5 text-sm", n.resolved && "opacity-55")} data-share-note>
              <span className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  <span className="font-medium text-foreground">{n.who}</span> · {when(n.at)}
                  {n.resolved ? " · resolved" : ""}
                </span>
                <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-xs" disabled={busy === n.id} onClick={() => set(n, !n.resolved)}>
                  {n.resolved ? "Reopen" : "Resolve"}
                </Button>
                <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-xs" disabled={busy === n.id} onClick={() => remove(n)}>
                  Remove
                </Button>
              </span>
              <button type="button" className="truncate text-left text-xs text-muted-foreground italic underline-offset-2 hover:underline" onClick={() => onJump(n.block)} title="Show it in the document">
                on “{n.block.text.slice(0, 90)}”
              </button>
              <span className="break-words whitespace-pre-wrap">{n.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
// Key links (POST /api/share/<id>/keys): a labelled link per reader that skips the emailed
// code, each revocable; notes left through one carry its label. Log keeps only the key's hash, so a link can be copied
// only in this page session, after it was made (madeLinks); after that, make a new one.
const madeLinks = new Map<string, string>(); // "<artifact id>:<hash>" -> the link
const when = (at: number) => new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
function KeyLinks({ id, rec, onSaved }: { id: number; rec: ShareRec; onSaved: (r: ShareRec) => void }) {
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [, bump] = useState(0);
  const err = async (title: string, r?: Response) =>
    void toast.error(title, { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
  const make = async () => {
    const l = label.replace(/\s+/g, " ").trim();
    if (!l) return;
    setBusy(true);
    const r = await fetch(`/api/share/${id}/keys`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ label: l }),
    }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) return err("Couldn't make the link", r);
    const { key: _k, link, ...next }: ShareRec & { key: string; link: string } = await r.json();
    const made = next.keys?.at(-1);
    if (made) madeLinks.set(`${id}:${made.hash}`, link);
    setLabel("");
    onSaved(next);
    navigator.clipboard?.writeText(link).then(
      () => toast.success("Link made and copied", { description: l }),
      () => toast.success("Link made", { description: l }),
    );
  };
  const revoke = async (k: KeyRec) => {
    setBusy(true);
    const r = await fetch(`/api/share/${id}/keys/${k.hash}`, { method: "DELETE", headers: { "x-log-secret": "1" } }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) return err("Couldn't revoke the link", r);
    madeLinks.delete(`${id}:${k.hash}`);
    onSaved(await r.json());
    toast.success("Link revoked", { description: k.label });
  };
  const copy = (link: string) =>
    navigator.clipboard?.writeText(link).then(
      () => (toast.success("Copied"), bump((n) => n + 1)),
      () => toast.error("Couldn't copy"),
    );
  const keys = (rec.keys ?? []).filter((k) => !k.revoked);
  return (
    <div className="flex flex-col gap-1.5 border-t pt-3" data-share-keys>
      <span className="text-sm">Links</span>
      <span className="text-xs text-muted-foreground">Each opens the page without the emailed code. Notes left through one carry its label.</span>
      {keys.length > 0 && (
        <ul className="flex flex-col gap-1">
          {keys.map((k) => {
            const link = madeLinks.get(`${id}:${k.hash}`);
            return (
              <li key={k.hash} className="flex items-center justify-between gap-2 rounded-md bg-muted py-0.5 pr-0.5 pl-2 text-sm" data-share-key>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{k.label}</span>
                  <span className="truncate text-xs text-muted-foreground tabular-nums">
                    {link ? `made ${when(k.made)} · ${link.replace(/^https?:\/\//, "")}` : `made ${when(k.made)}, copy unavailable, make a new one`}
                  </span>
                </span>
                <span className="flex shrink-0 items-center">
                  {link && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => copy(link)} aria-label={`Copy the link for ${k.label}`}>
                      <Copy />
                      Copy
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => revoke(k)} aria-label={`Revoke the link for ${k.label}`}>
                    Revoke
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex items-center gap-2">
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            make();
          }}
          placeholder="Label, e.g. Mukund"
          aria-label="New link label"
          maxLength={60}
          disabled={busy || !rec.live}
        />
        <Button size="sm" variant="outline" disabled={busy || !label.trim() || !rec.live} onClick={make}>
          {busy && <RefreshCw className="animate-spin" />}
          New link
        </Button>
      </div>
      {!rec.live && <span className="text-xs text-muted-foreground">Publish the share first, then make links.</span>}
    </div>
  );
}
type NameCheck = { ok: boolean; valid: boolean; host: string | null; reason: string };
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,56}[a-z0-9])?$/;
// The default share name: a slug of the title (the same as sharing.mjs's).
const slugOf = (title: string) =>
  title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 58).replace(/^-+|-+$/g, "");
// The name field: "<name>.pages.dev" with a live (debounced) availability line from GET /api/share/<id>/name.
function NameField({ id, value, onChange, disabled, current }: { id: number; value: string; onChange: (v: string) => void; disabled?: boolean; current?: string }) {
  const [check, setCheck] = useState<NameCheck | null>(null);
  useEffect(() => {
    setCheck(null);
    if (!value || value === current) return;
    if (!NAME_RE.test(value)) return setCheck({ ok: false, valid: false, host: null, reason: "a-z, 0-9 and -, up to 58, none at either end" });
    let live = true;
    const t = setTimeout(() => {
      fetch(`/api/share/${id}/name?n=${encodeURIComponent(value)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((c: NameCheck | null) => live && setCheck(c));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [id, value, current]);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1 text-sm">
        <Input value={value} onChange={(e) => onChange(e.target.value.toLowerCase())} aria-label="URL name" disabled={disabled} data-share-name />
        <span className="text-muted-foreground">.pages.dev</span>
      </div>
      <span className={`text-xs ${check && !check.valid ? "text-destructive" : "text-muted-foreground"}`} data-share-name-check>
        {!value || value === current
          ? " "
          : !check
            ? "Checking…"
            : check.valid
              ? check.ok
                ? `free: ${check.host}`
                : check.host
                  ? `taken, would become ${check.host}`
                  : check.reason
              : check.reason}
      </span>
    </div>
  );
}
function ShareButton({ artifact }: { artifact: ArtifactMeta }) {
  const [open, setOpen] = useState(false);
  const [rec, setRec] = useState<ShareRec | null>();
  const [emails, setEmails] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(() => slugOf(artifact.title));
  const [editing, setEditing] = useState(false); // an existing share's URL name field
  useEffect(() => void (rec && window.dispatchEvent(new CustomEvent("log:share", { detail: artifact.id }))), [rec, artifact.id]);
  // Loaded at mount (for the dot) and again when the modal opens; the record may be null (no share) or have live: null.
  useEffect(() => {
    let live = true;
    fetch(`/api/share/${artifact.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((s: ShareRec | null) => {
        if (!live) return;
        setRec(s);
        if (open) {
          setEmails(s?.emails ?? []);
          setText("");
          setEditing(false);
          setName(s?.project ?? slugOf(artifact.title));
        }
      });
    return () => void (live = false);
  }, [open, artifact.id]);
  // The typed address counts as added when saved without pressing Enter.
  const withTyped = (): string[] | undefined => {
    const t = text.trim().toLowerCase();
    if (!t) return emails;
    if (!EMAIL_RE.test(t)) return void toast.error("That isn't an email address", { description: t });
    return [...new Set([...emails, t])].sort();
  };
  const add = () => {
    const next = withTyped();
    if (!next) return;
    setEmails(next);
    setText("");
  };
  const save = async () => {
    const list = withTyped();
    if (!list) return;
    if (!list.length) return void toast.error("Add at least one email");
    setEmails(list);
    setText("");
    setBusy(true);
    const r = await fetch(`/api/share/${artifact.id}`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ emails: list, ...(!rec && name && { name }) }),
    }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok)
      return void toast.error(rec ? "Couldn't save the share" : "Couldn't create the share", {
        description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log.",
      });
    const next: ShareRec = await r.json();
    setRec(next);
    setEmails(next.emails);
    toast.success(rec ? "Saved" : "Shared");
  };
  // Rename (POST /api/share/<id>/rename): a new address; the old one redirects, so links already sent keep working.
  const rename = async () => {
    setBusy(true);
    const r = await fetch(`/api/share/${artifact.id}/rename`, {
      method: "POST",
      headers: { "x-log-secret": "1", "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }).catch(() => undefined);
    setBusy(false);
    if (!r?.ok)
      return void toast.error("Couldn't change the URL", { description: r ? ((await r.json().catch(() => ({}))).error ?? r.statusText) : "Can't reach log." });
    const next: ShareRec = await r.json();
    setRec(next);
    setName(next.project ?? name);
    setEditing(false);
    toast.success("URL changed", { description: next.url.replace(/^https?:\/\//, "") });
  };
  const changed = !rec || [...emails].sort().join() !== [...rec.emails].sort().join() || !!text.trim();
  const behind = !!rec && (!rec.live || rec.live.version < artifact.version);
  return (
    <>
      <Button variant="ghost" size="icon" title="Share" aria-label="Share" onClick={() => setOpen(true)} data-artifact-share className="relative">
        <Share2 />
        {rec && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary" data-share-dot />}
      </Button>
      {open && (
        <Modal compact title="Share" onClose={() => setOpen(false)} data-share-dialog>
          <div className="flex flex-col gap-3 p-4">
            {rec === undefined ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : (
              <>
                {rec ? (
                  <div className="flex flex-col gap-0.5 text-sm">
                    <div className="flex items-center justify-between gap-2" data-share-url>
                      <span className="min-w-0 truncate">
                        <span className="text-xs text-muted-foreground">URL </span>
                        <a href={rec.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                          {rec.url.replace(/^https?:\/\//, "")}
                          <ExternalLink className="ml-0.5 inline size-3 align-[-1px]" />
                        </a>
                      </span>
                      {!editing && (
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => (setName(rec.project ?? ""), setEditing(true))}>
                          Edit
                        </Button>
                      )}
                    </div>
                    {editing && (
                      <div className="flex flex-col gap-1.5 py-1">
                        <NameField id={artifact.id} value={name} onChange={setName} disabled={busy} current={rec.project} />
                        <div className="flex gap-2">
                          <Button size="sm" onClick={rename} disabled={busy || !NAME_RE.test(name) || name === rec.project}>
                            {busy && <RefreshCw className="animate-spin" />}
                            Save
                          </Button>
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {rec.live ? `Live: v${rec.live.version}, ${clock(rec.live.at)}` : "Not live yet"}
                      {behind && rec.live ? ` · the artifact is at v${artifact.version}` : ""}
                    </span>
                  </div>
                ) : (
                  <>
                    <p className="text-sm text-muted-foreground">A private web page of this artifact. Only the people below can open it, after an emailed one-time code.</p>
                    <NameField id={artifact.id} value={name} onChange={setName} disabled={busy} />
                  </>
                )}
                <ul className="flex flex-col gap-1" data-share-emails>
                  {emails.map((e) => (
                    <li key={e} className="flex items-center justify-between gap-2 rounded-md bg-muted py-0.5 pr-0.5 pl-2 text-sm">
                      <span className="truncate">{e}</span>
                      <Button variant="ghost" size="icon-sm" aria-label={`Remove ${e}`} disabled={busy} onClick={() => setEmails(emails.filter((x) => x !== e))}>
                        <X />
                      </Button>
                    </li>
                  ))}
                </ul>
                <Input
                  type="email"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    add();
                  }}
                  placeholder="name@example.com"
                  aria-label="Email address"
                  disabled={busy}
                />
                <Button onClick={save} disabled={busy || (rec ? !changed && !behind : (!emails.length && !text.trim()) || (!!name && !NAME_RE.test(name)))}>
                  {busy && <RefreshCw className="animate-spin" />}
                  {rec ? "Save" : "Share"}
                </Button>
                {rec && <LinkPreview key={rec.url} id={artifact.id} rec={rec} title={artifact.title} onSaved={setRec} />}
                {rec && <ReadersSee id={artifact.id} rec={rec} onSaved={setRec} />}
                {rec && <Comments id={artifact.id} onJump={(b) => (setOpen(false), setTimeout(() => jumpTo(b), 150))} />}
                {rec && <KeyLinks id={artifact.id} rec={rec} onSaved={setRec} />}
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

// Download PDF: the newest version printed on demand by log (GET /api/artifacts/<id>/pdf, pdf.mjs), so no copy has to
// be kept in sync; "My notes only" stops at the ## Agent notes heading (the user's part, for colleagues). The share sheet on phones, a
// download elsewhere; never navigates log away (lib/download). Opening the menu fetches both ahead for the share sheet.
// The PDF's url and file name for the full version or "my notes only", and the prefetch the menu does on open.
function pdfOf(artifact: ArtifactMeta) {
  const name = (short: boolean) => `${artifact.title.replace(/[/\\:*?"<>|]+/g, "-").trim() || "artifact"}${short ? " (short)" : ""}.pdf`;
  const url = (short: boolean) => `/api/artifacts/${artifact.id}/pdf?v=${artifact.version}${short ? "&short=1" : ""}`;
  return {
    get: (short: boolean) => downloadUrl(url(short), name(short)),
    prefetch: () => [false, true].forEach((s) => prepareUrl(url(s), name(s))),
  };
}

// Copy and Download PDF in one ⋯ menu, the default (Copy was shown 37 times in a week and tapped 0).
function MoreMenu({ artifact, source }: { artifact: ArtifactMeta; source?: string }) {
  const pdf = pdfOf(artifact);
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(source ?? "").then(() => {
      setCopied(true);
      toast.success("Copied");
      setTimeout(() => setCopied(false), 1200);
    });
  return (
    <DropdownMenu onOpenChange={(open) => open && artifact.type === "markdown" && pdf.prefetch()}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="More" data-artifact-more>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto">
        {source !== undefined && (
          <DropdownMenuItem onSelect={copy}>
            {copied && <Check />}Copy source
          </DropdownMenuItem>
        )}
        {artifact.type === "markdown" && (
          <>
            {source !== undefined && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => pdf.get(false)}>Download PDF</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => pdf.get(true)}>Download PDF, my notes only</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Panel({ artifact }: { artifact: ArtifactMeta }) {
  const mobile = useMobile();
  const [mode, setMode] = useState<"preview" | "code">("preview");
  // The newest version, unless the user went back to an older one; a new version brings them to it.
  const [picked, setPicked] = useState<number>();
  useEffect(() => setPicked(undefined), [artifact.version]);
  const n = Math.min(picked ?? artifact.version, artifact.version);
  const [version, setVersion] = useState<Version>();
  const [frame, setFrame] = useState<string | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    setError(undefined);
    sourceOf(artifact.id, n).then(
      (v) => live && setVersion(v),
      (e) => live && setError(`Couldn't load v${n}: ${e.message}`),
    );
    frameOf(artifact.id, n).then(
      (f) => live && setFrame(f),
      () => live && setFrame(null),
    );
    return () => {
      live = false;
    };
  }, [artifact.id, n]);
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setFull(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [full]);
  const meta = artifact.versions.find((v) => v.n === n);
  const Icon = typeIcon(artifact.type);
  const current = version?.n === n ? version : undefined;
  const inView = artifact.type === "markdown" || artifact.type === "code";
  // Readers' notes on the share, under the blocks they were left on (components/DocNotes.tsx).
  const [docEl, setDocEl] = useState<HTMLDivElement | null>(null);
  const docNotes = useDocNotes(artifact.id, artifact.type === "markdown");
  // A file-backed markdown artifact's images load from its folder; a site-root path ("/x.png") from the nearest public/.
  const filePath = artifact.path;
  const mdComponents = useMemo(
    () =>
      filePath
        ? {
            ...viewerMarkdown.components,
            img: ({ node, src, ...props }: React.ComponentProps<"img"> & { node?: unknown }) => {
              void node;
              if (typeof src === "string" && /^[^:/?#~][^:?#]*\.(tsx|html?)$/i.test(src))
                return <FileEmbed path={resolveFrom(filePath, decodeURI(src))} title={props.alt} />;
              return <FileImg {...props} file={filePath} src={typeof src === "string" ? src : undefined} />;
            },
          }
        : viewerMarkdown.components,
    [filePath],
  );
  // Edit mode: the user's draft of the newest version's source, and the version it was made from (a save over a newer
  // version is refused as a conflict, and the draft stays).
  const [draft, setDraft] = useState<{
    text: string;
    base: number;
    from: string;
  }>();
  const [saving, setSaving] = useState(false);
  const [finding, setFinding] = useState(false);
  const [marks, setMarks] = useState<FindMarks | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const dirty = !!draft && draft.text !== draft.from;
  const edit = async (on: boolean) => {
    if (!on) {
      const discard = () => {
        setFinding(false);
        setDraft(undefined);
      };
      if (dirty) return void toast("Discard your unsaved edits?", { action: { label: "Discard", onClick: discard } });
      return discard();
    }
    setPicked(undefined);
    const v = await sourceOf(artifact.id, artifact.version).catch(
      () => undefined,
    );
    if (!v) return void toast.error("Couldn't load the newest version");
    setDraft({ text: v.source, base: v.n, from: v.source });
  };
  const save = async () => {
    if (!draft || !dirty || saving) return;
    setSaving(true);
    const r = await fetch(`/api/artifacts/${artifact.id}`, {
      method: "POST",
      body: JSON.stringify({
        source: draft.text,
        base: draft.base,
        message: "edited by the user",
      }),
      headers: { "content-type": "application/json" },
    }).catch(() => undefined);
    setSaving(false);
    if (!r?.ok)
      return void toast.error(
        r?.status === 409
          ? "A newer version arrived while you were editing"
          : "Couldn't save",
        { description: r ? await r.text() : "Can't reach log." },
      );
    setFinding(false);
    setDraft(undefined);
  };
  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-background",
        full && "fixed inset-0 z-50",
      )}
      data-artifact-panel
      data-esc={full || undefined}
    >
      <div className="@container flex flex-wrap items-center gap-1 gap-y-1 border-b px-2 py-1">
        {/* On a narrow screen the row wraps: the modes on one line, version, copy and expand on the next, at the right. */}
        <div className="flex items-center gap-1" data-artifact-modes>
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={draft ? "edit" : "read"}
          onValueChange={(v) => v && edit(v === "edit")}
          data-artifact-mode
        >
          <ToggleGroupItem value="read">Read</ToggleGroupItem>
          <ToggleGroupItem
            value="edit"
            disabled={artifact.readOnly}
            title={
              artifact.readOnly
                ? "log can't write this file"
                : "Edit the source; Save makes a new version"
            }
          >
            Edit
          </ToggleGroupItem>
        </ToggleGroup>
        {draft ? (
          <Button
            size="sm"
            disabled={!dirty || saving}
            onClick={save}
            title="Save as a new version (⌘S)"
            data-artifact-save
            data-dirty={dirty || undefined}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        ) : (
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={mode}
            onValueChange={(v) => v && setMode(v as typeof mode)}
          >
            <ToggleGroupItem value="preview">Preview</ToggleGroupItem>
            <ToggleGroupItem value="code">Code</ToggleGroupItem>
          </ToggleGroup>
        )}
        </div>
        <div
          className="hidden min-w-0 flex-1 items-center justify-center gap-1.5 text-xs text-muted-foreground @4xl:flex"
          title={[meta?.message, meta?.who && `by ${meta.who}`].filter(Boolean).join(" · ")}
        >
          <Icon className="size-3.5 shrink-0" />
          {!mobile && (
            <span className="truncate">
              {meta?.message || artifact.type}
              {meta?.who && ` · ${meta.who}`}
            </span>
          )}
        </div>
        <SyncLive id={artifact.id} version={artifact.version} />
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto" data-artifact-tools>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={n <= 1}
          onClick={() => setPicked(n - 1)}
          aria-label="Previous version"
        >
          <ChevronLeft />
        </Button>
        <span
          className="text-xs whitespace-nowrap tabular-nums"
          data-artifact-version
        >
          v{n} / {artifact.version}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={n >= artifact.version}
          onClick={() =>
            setPicked(n + 1 >= artifact.version ? undefined : n + 1)
          }
          aria-label="Next version"
        >
          <ChevronRight />
        </Button>
        {draft && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setFinding(true)}
                aria-label="Find and replace"
                data-artifact-find
              >
                <Search />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Find and replace</TooltipContent>
          </Tooltip>
        )}
        <ShareButton artifact={artifact} />
        <MoreMenu artifact={artifact} source={current?.source} />
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => setFull((f) => !f)}
          title={full ? "Restore (Esc)" : "Full screen"}
          aria-label={full ? "Restore" : "Full screen"}
        >
          {full ? <Minimize2 /> : <Maximize2 />}
        </Button>
        </div>
      </div>
      {draft && finding && (
        <FindBar
          key="find"
          ta={editor}
          text={draft.text}
          setText={(text) => setDraft({ ...draft, text })}
          onClose={() => setFinding(false)}
          onMarks={setMarks}
        />
      )}
      <div className="relative min-h-0 flex-1 overflow-auto">
        {draft ? (
          <>
          {finding && marks && <FindLayer ta={editor} text={draft.text} marks={marks} />}
          <textarea
            ref={editor}
            autoFocus
            spellCheck={artifact.type === "markdown"}
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "f") {
                e.preventDefault();
                if (finding) {
                  const f = document.querySelector<HTMLInputElement>("[data-find-input]");
                  f?.focus();
                  f?.select();
                }
                setFinding(true);
              }
              if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                e.preventDefault();
                void save();
              }
            }}
            data-artifact-editor
            className={cn(
              "absolute inset-0 size-full resize-none p-4 font-mono text-sm leading-relaxed outline-none",
              finding && marks ? "bg-transparent" : "bg-background",
            )}
          />
          </>
        ) : error ? (
          <div className="p-4 text-sm text-destructive">{error}</div>
        ) : !current ? null : mode === "code" || artifact.type === "code" ? (
          <Code text={current.source} name={fileName(artifact)} />
        ) : inView ? (
          // The file viewer's document styling (not a chat bubble's).
          <div
            ref={setDocEl}
            data-artifact-doc
            className={cn(
              "mx-auto max-w-3xl px-5 py-5 text-chat leading-relaxed",
              viewerMarkdown.className,
              "[&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:font-semibold [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_hr]:my-4",
            )}
          >
            <Markdown
              components={mdComponents}
              remarkPlugins={viewerMarkdown.plugins} rehypePlugins={viewerMarkdown.rehype} remarkRehypeOptions={viewerMarkdown.remarkRehype}
            >
              {current.source.replace(/^---\n[\s\S]*?\n---\n/, "")}
            </Markdown>
            {artifact.type === "markdown" && <DocNotes doc={docEl} notes={docNotes.notes} set={docNotes.set} remove={docNotes.remove} source={current.source} />}
          </div>
        ) : frame ? (
          // No allow-same-origin: the artifact runs in an opaque origin, with no access to log, its cookies or storage.
          <iframe
            key={`${artifact.id}:${n}`}
            data-artifact-frame
            title={artifact.title}
            sandbox="allow-scripts"
            srcDoc={frame}
            className="absolute inset-0 size-full border-0 bg-background"
          />
        ) : null}
      </div>
    </div>
  );
}

// An image in a file-backed markdown artifact. A relative src resolves from the file's folder. A site-root src
// ("/meetings/x.png", as Astro, Vite and Next serve public/) tries public/ in each folder above the file, nearest first.
function FileImg({ file, src, ...props }: React.ComponentProps<"img"> & { file: string; src?: string }) {
  const tries = useMemo(() => {
    if (!src || /^([a-z][a-z0-9+.-]*:|\/\/|\/media\/|\/api\/)/i.test(src)) return [src];
    const s = decodeURI(src);
    if (!s.startsWith("/")) return [fileUrl(resolveFrom(file, s))];
    const out: string[] = [];
    for (let d = dirname(file); d !== "/"; d = dirname(d)) out.push(fileUrl(`${d}/public${s}`));
    return out.length ? out : [src];
  }, [file, src]);
  const [i, setI] = useState(0);
  useEffect(() => setI(0), [tries]);
  return (
    <img
      {...props}
      src={tries[Math.min(i, tries.length - 1)]}
      onError={() => setI((k) => (k + 1 < tries.length ? k + 1 : k))}
      className="max-w-full rounded-lg"
    />
  );
}

// A .tsx or .html file a memo embeds as an image (`![Log, mereotopologically](explorer/explorer.tsx)`, relative to the
// memo): a live frame, the same one react and html artifacts get (/api/artifacts/embed), with a full-screen button
// (full screen moves it to <body>, out of the modal, so the frame reloads).
function FileEmbed({ path, title }: { path: string; title?: string }) {
  const [frame, setFrame] = useState<string>();
  const [error, setError] = useState<string>();
  const [full, setFull] = useState(false);
  useEffect(() => {
    let live = true;
    embedFetch(`/api/artifacts/embed?path=${encodeURIComponent(path)}`)
      .then(async (r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status} ${await r.text()}`))))
      .then(
        (html) => live && setFrame(html.split("__ARTIFACT_ORIGIN__").join(location.origin)),
        (e) => live && setError(`${path}: ${e.message}`),
      );
    return () => {
      live = false;
    };
  }, [path]);
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setFull(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [full]);
  const box = (
    <span
      className={cn(
        "not-prose relative block overflow-hidden bg-background",
        // pointer-events-auto: a modal Dialog sets pointer-events none on <body>, and the portal lands there
        full ? "pointer-events-auto fixed inset-0 z-50" : "my-3 h-[clamp(340px,64vh,620px)] rounded-lg border",
      )}
      data-embed={path}
      data-esc={full || undefined}
    >
      {error ? (
        <span className="block p-3 text-sm text-destructive">{error}</span>
      ) : frame ? (
        // No allow-same-origin, as for an artifact: an opaque origin with no access to log.
        <iframe title={title || path} sandbox="allow-scripts" srcDoc={frame} className="absolute inset-0 size-full border-0" />
      ) : null}
      <Button
        variant="outline"
        size="icon-sm"
        onClick={() => setFull((f) => !f)}
        title={full ? "Restore (Esc)" : "Full screen"}
        aria-label={full ? "Restore" : "Full screen"}
        className="absolute top-2 left-2 bg-background/80 backdrop-blur"
        data-embed-full
      >
        {full ? <Minimize2 /> : <Maximize2 />}
      </Button>
    </span>
  );
  return full ? (
    <>
      <span className="my-3 block h-[clamp(340px,64vh,620px)]" />
      {createPortal(box, document.body)}
    </>
  ) : (
    box
  );
}

// The find highlight layer: a mirror of the editor textarea (same box, font and wrapping, transparent text) behind it,
// with every match in a <mark>. WebKit paints no selection in an unfocused textarea, so the current match needs this.
function FindLayer({ ta, text, marks }: { ta: RefObject<HTMLTextAreaElement | null>; text: string; marks: FindMarks }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = ta.current;
    if (!t) return;
    const sync = () => {
      if (box.current) box.current.style.width = `${t.clientWidth}px`;
      if (inner.current) inner.current.style.transform = `translateY(${-t.scrollTop}px)`;
    };
    sync();
    t.addEventListener("scroll", sync);
    const ro = new ResizeObserver(sync);
    ro.observe(t);
    return () => {
      t.removeEventListener("scroll", sync);
      ro.disconnect();
    };
  }, [ta, text, marks]);
  const parts: ReactNode[] = [];
  let at = 0;
  marks.starts.forEach((s, i) => {
    if (s < at) return;
    parts.push(text.slice(at, s));
    parts.push(
      <mark
        key={s}
        data-find-mark={i === marks.cur ? "current" : ""}
        className={cn("rounded-sm text-transparent", i === marks.cur ? "bg-orange-400/80" : "bg-yellow-300/40")}
      >
        {text.slice(s, s + marks.len)}
      </mark>,
    );
    at = s + marks.len;
  });
  parts.push(text.slice(at), "\n");
  return (
    <div ref={box} aria-hidden className="pointer-events-none absolute top-0 left-0 h-full overflow-hidden" data-find-layer>
      <div
        ref={inner}
        className="p-4 font-mono text-sm leading-relaxed break-words whitespace-pre-wrap text-transparent"
        style={{ overflowWrap: "break-word", tabSize: 8 }}
      >
        {parts}
      </div>
    </div>
  );
}
