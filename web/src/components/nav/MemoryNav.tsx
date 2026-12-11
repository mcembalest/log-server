// Memory in the nav shell. Its own pieces stay: the in-mind / known boundary as the first group ("In mind": the
// prompt, the pinned topics and the compaction text, with the pin budget), then "Known" by topic folder, Pin /
// Unpin on each topic, Correct the context (its own view, with Back) and Recent changes at the bottom. A topic (a row of
// log.sqlite's memory table) opens beside Memory's owner thread (#doc, components/nav/Doc, MemoryTopic).
import { useState } from "react";
import Markdown from "react-markdown";
import {
  Code2,
  FileText,
  History,
  MessageSquareQuote,
  Pin,
} from "lucide-react";
import { toast } from "sonner";
import { viewerMarkdown } from "@/App";
import type { MarkdownSetup } from "@/components/FileViewer";
import {
  Changes,
  GROUPS,
  HistoryView,
  HOW,
  k,
  memoryFile,
  type MemoryData,
  type Part,
  PinButton,
  PromptView,
  sizeOf,
  SummaryView,
  useMemory,
} from "@/components/MemoryModal";
import { Skeleton } from "@/components/ui/skeleton";
import { openModal } from "@/lib/modals";
import { cn } from "@/lib/utils";
import { OWNER } from "@/components/nav/flag";
import {
  ago,
  Fade,
  PeekCard,
  PeekTrigger,
  useHead,
} from "@/components/nav/Peek";
import {
  matches,
  NavGroup,
  NavRow,
  NavShell,
  NoHits,
  useSort,
} from "@/components/nav/Shell";

const SORTS = { recent: "Recent", name: "Name" };
type Order = (a: Part, b: Part) => number;
// Recent: the last change first (a part with no file time keeps its place); Name: A–Z.
const ORDERS: Record<keyof typeof SORTS, Order> = {
  recent: (a, b) => (b.mtime ?? 0) - (a.mtime ?? 0),
  name: (a, b) => a.label.localeCompare(b.label),
};

const VIEWS = new Set(["summary", "history", "prompt"]);
const iconOf = (p: Part) =>
  p.id === "summary" ? (
    <MessageSquareQuote />
  ) : p.id === "history" ? (
    <History />
  ) : p.id === "prompt" ? (
    <Code2 />
  ) : (
    <FileText />
  );
const metaOf = (p: Part) =>
  [HOW[p.how], sizeOf(p), p.desc].filter(Boolean).join(" · ");
const lastChange = (data: MemoryData, path: string) =>
  data.commits.find((c) => c.files.includes(path));
const who = (by?: string) =>
  by === "max"
    ? "User"
    : by === "import"
      ? "the import"
      : by && /^\d+$/.test(by)
        ? `thread ${by}`
        : by;

export function MemoryNav({
  md,
  send,
  onClose,
}: {
  md: MarkdownSetup;
  send: (text: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [data, load] = useMemory();
  const [view, setView] = useState<Part>();
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useSort<keyof typeof SORTS>(
    "memory",
    SORTS,
    "recent",
  );
  const order = ORDERS[sort];
  const onPin = async (path: string, pinned: boolean) => {
    setBusy(true);
    const r = await fetch("/api/memory/pin", {
      method: "POST",
      body: JSON.stringify({ path, pinned }),
      headers: { "content-type": "application/json" },
    }).catch(() => undefined);
    if (!r?.ok)
      toast.error(pinned ? "Not pinned" : "Not unpinned", {
        description: r ? await r.text() : "Can't reach log.",
      });
    await load();
    setBusy(false);
  };
  const open = (p: Part) =>
    VIEWS.has(p.id)
      ? setView(p)
      : p.path &&
        openModal({ kind: "file", path: p.path, owner: OWNER.memory });
  const row = (
    p: Part,
    opts: { note?: string; pinned?: boolean; path?: boolean } = {},
  ) => (
    <NavRow
      key={p.id}
      icon={iconOf(p)}
      title={p.label}
      meta={
        opts.note ? (
          <span className="text-amber-700 dark:text-amber-400">
            {opts.note}
          </span>
        ) : opts.path ? (
          (p.path ?? metaOf(p))
        ) : (
          metaOf(p)
        )
      }
      onOpen={() => open(p)}
      wrap={
        memoryFile(p) && data
          ? (r) => (
              <PeekTrigger
                title={p.label}
                peek={() => <MemoryPeek part={p} data={data} />}
                onOpen={() => open(p)}
              >
                {r}
              </PeekTrigger>
            )
          : undefined
      }
      action={
        memoryFile(p) && p.path ? (
          <PinButton
            path={p.path}
            pinned={!!opts.pinned}
            busy={busy}
            onPin={onPin}
          />
        ) : (
          <span className="size-8 shrink-0" />
        )
      }
      data-part={p.id}
    />
  );
  const body =
    view?.id === "summary" ? (
      <SummaryView md={md} send={send} />
    ) : view?.id === "history" ? (
      <HistoryView part={view} />
    ) : view?.id === "prompt" ? (
      <PromptView part={view} />
    ) : data === undefined ? (
      <Skeleton className="m-4 h-64 rounded-2xl bg-muted/60" />
    ) : data === null ? (
      <div className="p-4 text-note text-muted-foreground">
        Memory isn't readable right now.
      </div>
    ) : q.trim() ? (
      <Hits q={q} data={data} row={row} order={order} />
    ) : (
      <Groups data={data} row={row} order={order} />
    );
  return (
    <NavShell
      organ="memory"
      title={view?.label}
      back={view ? () => setView(undefined) : undefined}
      sub={view ? undefined : "What the Log knows, and what it has in mind"}
      lesson="memory"
      q={q}
      setQ={setQ}
      placeholder="Search memory topics"
      sorts={view ? undefined : SORTS}
      sort={sort}
      setSort={setSort}
      onClose={onClose}
    >
      {body}
    </NavShell>
  );
}

type RowFn = (
  p: Part,
  opts?: { note?: string; pinned?: boolean; path?: boolean },
) => React.ReactNode;

function Groups({
  data,
  row,
  order,
}: {
  data: MemoryData;
  row: RowFn;
  order: Order;
}) {
  const skipped = new Map(
    data.pinBudget.skipped.map((s) => [`memory:${s.path}`, s.reason]),
  );
  const files = data.onDisk.filter(
    (p) => memoryFile(p) && !skipped.has(p.path!),
  );
  const other = data.onDisk.filter((p) => !memoryFile(p));
  const pinnedNotLoaded = data.onDisk.filter(
    (p) => memoryFile(p) && skipped.has(p.path!),
  );
  const missing = data.pinBudget.skipped.filter((s) => s.reason === "missing");
  const { used, cap } = data.pinBudget;
  const inMind = data.inMind.length + pinnedNotLoaded.length + missing.length;
  return (
    <div className="flex flex-col gap-2 p-2 @3xl/nav:px-5 @3xl/nav:py-4">
      {/* The boundary stays drawn: In mind is the brand-tinted first group, the one that steers every reply. */}
      <div
        className="rounded-xl border border-brand/30 bg-brand/[0.04] p-1 dark:bg-brand/[0.07]"
        data-region="in-mind"
      >
        <NavGroup
          id="memory:in-mind"
          title="In mind"
          count={inMind}
          right={`${k(used)} of ${k(cap)} tokens pinned`}
        >
          {data.inMind.map((p) => row(p, { pinned: p.pinned }))}
          {pinnedNotLoaded.map((p) =>
            row(
              { ...p, how: "on demand" },
              { note: "pinned, not loaded: over the pin budget", pinned: true },
            ),
          )}
          {missing.map((s) => (
            <NavRow
              key={s.path}
              icon={<Pin />}
              title={s.path}
              meta={
                <span className="text-amber-700 dark:text-amber-400">
                  pinned, but missing
                </span>
              }
              onOpen={() => {}}
              action={<span className="size-8 shrink-0" />}
            />
          ))}
        </NavGroup>
      </div>
      <div className="flex flex-col gap-1" data-region="known">
        <div className="px-2 pt-2 text-meta font-medium tracking-wide text-muted-foreground uppercase">
          Known
        </div>
        <div
          className="grid items-start gap-x-6 @3xl/nav:grid-cols-2 @6xl/nav:grid-cols-3"
          data-known-grid
        >
          {GROUPS.map(([key, label]) => {
            const g = files.filter((f) => f.group === key).sort(order);
            if (!g.length) return null;
            return (
              <NavGroup
                key={key}
                id={`memory:${key}`}
                title={label}
                count={g.length}
              >
                {g.map((p) => row(p))}
              </NavGroup>
            );
          })}
          {other.length > 0 && (
            <NavGroup
              id="memory:work"
              title="history and work"
              count={other.length}
            >
              {other.map((p) => row(p))}
            </NavGroup>
          )}
        </div>
      </div>
      <div className="pt-3">
        <Changes
          commits={data.commits}
          onOpen={(path) =>
            openModal({ kind: "file", path, owner: OWNER.memory })
          }
        />
      </div>
    </div>
  );
}

function Hits({
  q,
  data,
  row,
  order,
}: {
  q: string;
  data: MemoryData;
  row: RowFn;
  order: Order;
}) {
  const all = [...data.inMind, ...data.onDisk];
  const pinned = new Set(data.inMind.filter((p) => p.pinned).map((p) => p.id));
  const hits = all
    .filter((p) =>
      matches(q, `${p.label} ${p.path ?? ""} ${p.desc ?? ""} ${p.group ?? ""}`),
    )
    .sort(order);
  if (!hits.length) return <NoHits q={q} />;
  return (
    <div className="flex flex-col p-2" data-nav-hits>
      {hits.map((p) => row(p, { path: true, pinned: pinned.has(p.id) }))}
    </div>
  );
}

// A topic's preview: its first lines, small, and its last change.
function MemoryPeek({ part, data }: { part: Part; data: MemoryData }) {
  const head = useHead(
    part.path
      ? `/api/memory/topic?raw=1&topic=${encodeURIComponent(part.path.replace(/^memory:/, ""))}`
      : undefined,
    1500,
  );
  const c = part.path ? lastChange(data, part.path) : undefined;
  return (
    <PeekCard
      icon={<FileText className="size-4" />}
      title={part.label}
      meta={[
        HOW[part.how],
        sizeOf(part),
        part.mtime && `changed ${ago(part.mtime)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      box={
        head === undefined ? (
          <div className="p-3 text-xs text-muted-foreground">Loading…</div>
        ) : head === null ? (
          <div className="p-3 text-xs text-muted-foreground">No preview.</div>
        ) : (
          <>
            <div
              className={cn(
                "pointer-events-none p-3 text-xs leading-snug select-none",
                viewerMarkdown.className,
                "[&_h1]:text-sm [&_h1]:font-semibold [&_h2]:text-xs [&_h2]:font-semibold [&_p]:my-1",
              )}
            >
              <Markdown
                components={viewerMarkdown.components}
                remarkPlugins={viewerMarkdown.plugins}
              >
                {head.replace(/^---\n[\s\S]*?\n---\n/, "")}
              </Markdown>
            </div>
            <Fade />
          </>
        )
      }
      foot={
        <p
          className="line-clamp-2 text-xs text-muted-foreground"
          data-nav-preview-commit
        >
          {c ? (
            <>
              <span className="font-medium text-foreground/80">
                Last change {ago(c.at)}:
              </span>{" "}
              {c.subject}
            </>
          ) : part.mtime ? (
            `Last written ${ago(part.mtime)}${part.by ? ` by ${who(part.by)}` : ""}.`
          ) : (
            "No recent change."
          )}
        </p>
      }
    />
  );
}
