-- Log's numbers as views: the records behind every number are an effortless query.
-- Each number is a named query over log.sqlite, read-only, with its rows one query away; no stored copies, no schema change.
-- Every row that is an entry carries its id as `e`. Served as GET /api/q/<name>?day=&rows=1.
-- Run: node usage/view.mjs <name> [--rows] [--day YYYY-MM-DD]. Params :from and :to are ms (a New York day, today by default). log.sqlite is attached read-only;
-- `jobs` is a scratch table of the job records (~/.rexcel/jobs), which live outside log.sqlite.

-- turns: every model call in the window with its thread, cost and cause (what woke the turn:
-- max = the user's message, talk = another thread, wake = the daily round, machine = job notes, timers, flow notes).
-- @name turns
with ev as (
  select id, conversation_id c, json_extract(record,'$.kind') kind,
    coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) at,
    json_extract(record,'$.model[0].usage.cost.total') cost,
    case json_extract(record,'$.kind') when 'log.user' then 'max'
      when 'log.event' then case when json_extract(record,'$.data.text') like '[event · daily round]%' then 'wake' else 'machine' end
      when 'log.third' then case when json_extract(record,'$.data.by') like 'Rexcel%' or json_extract(record,'$.data.by') like 'Usage (flow)%' then 'machine' else 'talk' end end cause
  from l.entries where json_extract(record,'$.kind') in ('pi.assistant','log.user','log.third','log.event') and id > 2700),
t as (select *, max(case when cause is not null then id end) over (partition by c order by id) trig from ev)
select t.id e, t.c thread, datetime(t.at/1000, 'unixepoch', 'localtime') at, round(t.cost, 4) cost,
  coalesce(e2.cause, 'machine') cause, t.trig cause_entry
from t left join ev e2 on e2.id = t.trig
where t.kind = 'pi.assistant' and t.at >= :from and t.at < :to order by t.id;

-- thread-cost: the day's thread spend by cause. Rows: turns.
-- @name thread-cost  @rows turns
select cause, count(*) calls, round(sum(cost), 2) usd from (@turns) group by cause order by usd desc;

-- thread-cost-by-thread: the day's thread spend per thread. Rows: turns.
-- @name thread-cost-by-thread  @rows turns
select thread, count(*) calls, round(sum(cost), 2) usd from (@turns) group by thread order by usd desc;

-- jobs: every job set in the window, from its record.
-- @name jobs
select id job, datetime(at/1000, 'unixepoch', 'localtime') at, thread, todo, brief, model, outcome, round(cost, 2) cost
from jobs where at >= :from and at < :to order by at;

-- cc: every Claude Code call in the window (workers, checkers, the user's own sessions), priced, with its job when it ran in one.
-- @name cc
select id, datetime(at/1000, 'unixepoch', 'localtime') at, model, job, cwd, round(cost, 4) cost from cc where at >= :from and at < :to order by at;

-- unrecorded: per thread and whole day in the window, what costhistory counts (the charts) beyond the entries' calls:
-- compaction calls only pi-durable's ledger holds, cache-warming pings only telemetry holds, aborted calls. One row each,
-- dated at the day's start; can be negative where the entries hold more than telemetry saw.
-- @name unrecorded
with tu as (select thread, date(at) day, sum(cost) c from (@turns) group by 1, 2),
ld as (select date(start/1000, 'unixepoch', 'localtime') day, start, thread, usd from ledger_day where start >= :from and start + 86400000 <= :to),
k as (select day, thread from ld union select day, thread from tu where day in (select day from ld))
select k.thread, k.day || ' 00:00:00' at, round(coalesce(ld.usd, 0) - coalesce(tu.c, 0), 4) cost
from k left join ld on ld.day = k.day and ld.thread is k.thread left join tu on tu.day = k.day and tu.thread is k.thread
where abs(coalesce(ld.usd, 0) - coalesce(tu.c, 0)) > 0.00005;

-- cost-items: everything that cost money in the window, one row each, costliest first: log's threads' model calls (kind
-- turn, e = entry id), Claude Code calls (kind cc, with job when a worker made it), both counted when the call happened,
-- and per thread and whole day what only telemetry or pi-durable's ledger holds (kind unrecorded), so a day adds up to the
-- charts (costhistory) to the cent.
-- @name cost-items
select 'turn' kind, e, null job, thread, at, cost, cause why from (@turns)
union all select 'cc', null, job, null, at, cost, coalesce(job, cwd) from (@cc)
union all select 'unrecorded', null, null, thread, at, cost, 'ledger or telemetry only' from (@unrecorded) order by cost desc;

-- cost-today: the day's total cost, log's threads plus Claude Code, by when each call happened. Rows: cost-items.
-- @name cost-today  @rows cost-items
select round(sum(cost), 2) usd, round(sum(case when kind != 'cc' then cost end), 2) threads,
  round(sum(case when kind = 'cc' then cost end), 2) claude_code, count(*) items from (@cost-items);

-- cost-by-hour: the day's cost per New York hour, threads and Claude Code, for the hour bars. Rows: cost-items.
-- @name cost-by-hour  @rows cost-items
select cast(substr(at, 12, 2) as integer) hour, round(sum(case when kind = 'turn' then cost end), 2) threads,
  round(sum(case when kind = 'cc' then cost end), 2) claude_code, round(sum(cost), 2) usd from (@cost-items) where kind != 'unrecorded' group by hour order by hour;

-- cost-by-minute: the day's cost per New York minute (only minutes that cost), threads and Claude Code, for the per-minute
-- drill under an hour bar: the client takes one hour's minutes. Rows: cost-items.
-- @name cost-by-minute  @rows cost-items
select cast(substr(at, 12, 2) as integer) hour, cast(substr(at, 15, 2) as integer) minute,
  round(sum(case when kind = 'turn' then cost end), 4) threads, round(sum(case when kind = 'cc' then cost end), 4) claude_code,
  round(sum(cost), 4) usd from (@cost-items) where kind != 'unrecorded' group by hour, minute order by hour, minute;

-- max-messages: the user's own messages in the window, each with its thread, time, device and first words (usage, not cost:
-- what they use and when). Rows are entries, e = entry id.
-- @name max-messages
select id e, conversation_id thread, datetime(json_extract(record,'$.data.at')/1000, 'unixepoch', 'localtime') at,
  json_extract(record,'$.data.from') device, substr(json_extract(record,'$.data.text'), 1, 80) text
from l.entries where json_extract(record,'$.kind') = 'log.user' and id > 2700
  and json_extract(record,'$.data.at') >= :from and json_extract(record,'$.data.at') < :to order by id;

-- max-use: how the user used Log in the window: messages per thread, with the device they used most. Rows: max-messages.
-- @name max-use  @rows max-messages
select thread, count(*) messages, min(substr(at, 12, 5)) first, max(substr(at, 12, 5)) last,
  (select device from (@max-messages) m2 where m2.thread = m.thread group by device order by count(*) desc limit 1) device
from (@max-messages) m group by thread order by messages desc;

-- todos: every item in the main todo list as it stands now (the latest log.todos revision of the main chat's list; threads'
-- private lists never reach the Todos view), with the group it shows in, as web/src/lib/briefing.ts groups it (isMine,
-- parkedOf, groupTodos, simpleGroups): mine (Your move: open, not pending, and a gate not parked or who=max without gate or
-- someday; open parts count), parked (open gate, parked, not pending), someday (top-level, someday, no priority, not
-- active), log (Log's move: the other open top-level items, pending ones included), done (top-level, or a part whose parent
-- is gone), and folded (a part shown inside its parent's row, not counted). Rows are items; id = todo id. No day.
-- @name todos
with l as (select r.content from l.document_revisions r join l.documents d on d.id = r.document_id
  where d.kind in ('"log.todos"', 'log.todos') and d.owner_id = 1 order by r.seq desc limit 1),
i as (select json_extract(j.value,'$.id') id, json_extract(j.value,'$.status') status, json_extract(j.value,'$.parent') parent,
  json_extract(j.value,'$.gate') gate, coalesce(json_extract(j.value,'$.parked'), 0) parked, json_extract(j.value,'$.pending') pending,
  json_extract(j.value,'$.who') who, coalesce(json_extract(j.value,'$.someday'), 0) someday, coalesce(json_extract(j.value,'$.priority'), 0) priority,
  json_extract(j.value,'$.owner') owner, json_extract(j.value,'$.due') due, json_extract(j.value,'$.done') done, json_extract(j.value,'$.text') text
  from l, json_each(json_extract(l.content, '$.items')) j),
t as (select i.*, p.status pstatus, (p.id is not null and p.status != 'done') under_open from i left join i p on p.id = i.parent)
select id, status,
  case when status = 'done' then case when not under_open and coalesce(pstatus, '') != 'done' then 'done' else 'folded' end
    when pending is null and ((gate is not null and not parked) or (who = 'max' and gate is null and not someday)) then 'mine'
    when pending is null and gate is not null and parked then 'parked'
    when under_open then 'folded'
    when pending is null and someday and not priority and status != 'active' then 'someday'
    else 'log' end grp,
  owner, parent, gate, due, datetime(done/1000, 'unixepoch', 'localtime') done_at, substr(text, 1, 80) text
from t;

-- todo-counts (no surface wraps it: each Todos count sits over its own rows; kept for analysis): how many todos sit in each group of the Todos screen now (folded parts left out), and how many done ones
-- were done in the day. Rows: todos.
-- @name todo-counts  @rows todos
select grp, count(*) n from (@todos) where grp != 'folded' group by grp
union all select 'done in day', count(*) from (@todos) where grp = 'done' and done_at >= datetime(:from/1000, 'unixepoch', 'localtime') and done_at < datetime(:to/1000, 'unixepoch', 'localtime');

-- job-outcomes: jobs set in the day by how they ended (DONE, VERIFIED, FAILED, stopped, removed, replaced, …), with cost. Rows: jobs.
-- @name job-outcomes  @rows jobs
select outcome, count(*) n, round(sum(cost), 2) usd from (@jobs) group by outcome order by n desc;

-- cost-by-day: every day's cost from :from back 30 days, log's threads and Claude Code, by call time (the explorer's per-day
-- bars; the last 7 sum to "Last 7 days"). Each day's rows are cost-items for that day (cost-today with day=). Rows:
-- cost-items for the day asked.
-- @name cost-by-day  @rows cost-items
select date(at/1000, 'unixepoch', 'localtime') day, round(sum(case when k = 't' then cost end), 2) threads,
  round(sum(case when k = 'c' then cost end), 2) claude_code, round(sum(cost), 2) usd from (
  select 't' k, start at, usd cost from ledger_day where start >= :from - 29 * 86400000 and start < :to
  union all select 'c', at, cost from cc where at >= :from - 29 * 86400000 and at < :to)
group by day order by day;

-- cost-span: cost over :from–:to (a week bar, "Last 7 days": from = a day, to = the day after the last), threads and
-- Claude Code. Rows: cost-items over the span.
-- @name cost-span  @rows cost-items
select round(sum(cost), 2) usd, round(sum(case when kind != 'cc' then cost end), 2) threads,
  round(sum(case when kind = 'cc' then cost end), 2) claude_code, count(*) items from (@cost-items);

-- thread-turns: one thread's model calls in the window (:thread, :from–:to), with cost and cause. Rows are entries (e).
-- @name thread-turns
select * from (@turns) where thread = :thread;

-- thread-cost: one thread's model cost in the window (the explorer node sheet's week figure, with from = now − 7 days).
-- Rows: thread-turns.
-- @name thread-cost-window  @rows thread-turns
select round(sum(cost), 2) usd, count(*) calls from (@thread-turns);

-- thread-messages: the messages that started a turn in one thread in the window: the user's, other threads' tells, events and
-- job notes (the explorer's "woke"). Rows are entries (e).
-- @name thread-messages
select id e, datetime(json_extract(record,'$.data.at')/1000, 'unixepoch', 'localtime') at,
  case json_extract(record,'$.kind') when 'log.user' then 'User' when 'log.third' then coalesce(json_extract(record,'$.data.by'), 'tell') else 'event' end src,
  substr(json_extract(record,'$.data.text'), 1, 80) text
from l.entries where conversation_id = :thread and json_extract(record,'$.kind') in ('log.user', 'log.third', 'log.event')
  and json_extract(record,'$.data.at') >= :from and json_extract(record,'$.data.at') < :to order by id;

-- thread-message-count: how many messages woke one thread in the window (the node sheet's "N messages in this week").
-- Rows: thread-messages.
-- @name thread-message-count  @rows thread-messages
select count(*) messages from (@thread-messages);

-- todo-jobs: the jobs whose record names :todo or one of its parts (todos whose parent chain reaches it). Rows are jobs.
-- @name todo-jobs
with recursive parts(id) as (select :todo union select t.id from (@todos) t join parts p on t.parent = p.id)
select id job, datetime(at/1000, 'unixepoch', 'localtime') at, todo, brief, model, outcome, round(cost, 4) cost
from jobs where todo in (select id from parts) order by at;

-- todo-cost: a todo's cost, its jobs and its parts' jobs (the cost pill). Rows: todo-jobs.
-- @name todo-cost  @rows todo-jobs
select round(sum(cost), 2) usd, count(*) jobs from (@todo-jobs);

-- days: every day's cost since log began, threads and Claude Code (the cc table holds all of it only for this view), by call time
-- (Usage → Lifetime, summed). Rows: cost-items
-- for the day asked.
-- @name days  @rows cost-items
select date(at/1000, 'unixepoch', 'localtime') day, round(sum(case when k = 't' then cost end), 2) threads,
  round(sum(case when k = 'c' then cost end), 2) claude_code, round(sum(cost), 2) usd from (
  select 't' k, json_extract(record,'$.model[0].timestamp') at, json_extract(record,'$.model[0].usage.cost.total') cost from l.entries
  where json_extract(record,'$.kind') = 'pi.assistant'
  union all select 'c', at, cost from cc)
group by day order by day;

-- lifetime-parts: everything Lifetime adds up: each day's recorded cost (days: entries and Claude Code calls), then per
-- thread what costhistory counts that no entry holds: cache-warming pings (the keep-warm pinger, removed; telemetry spans)
-- and the rest, unrecorded (ledger only): compaction calls pi-durable's ledger counts, aborted calls, placed gaps.
-- @name lifetime-parts
select 'recorded' kind, day, null thread, usd from (@days)
union all select 'cache-warming pings', null, thread, round(warm, 2) from ledger where warm > 0.005
union all select 'unrecorded (ledger only)', null, l.thread, round(l.usd - l.warm - coalesce(e.c, 0), 2) from ledger l
  left join (select conversation_id t, sum(json_extract(record,'$.model[0].usage.cost.total')) c from l.entries
    where json_extract(record,'$.kind') = 'pi.assistant' group by 1) e on e.t = l.thread
  where abs(l.usd - l.warm - coalesce(e.c, 0)) > 0.005;

-- lifetime: Lifetime as the cost explorer shows it, log's threads (costhistory's count) plus Claude Code. Rows: lifetime-parts.
-- @name lifetime  @rows lifetime-parts
select round(sum(usd), 2) usd, round(sum(case when kind = 'recorded' then usd end), 2) recorded,
  round(sum(case when kind != 'recorded' then usd end), 2) unrecorded, min(day) first from (@lifetime-parts);

-- tool-waits: every tool call in the window that an agent waited on, longest first, with how long: log's threads (harness
-- pi: telemetry's pi.tool call spans; agy: log.harness.tool spans; thread from the turn's submit span; what = the bash
-- command or codemode script's first line, from the entry that made the call) and Claude Code (harness cc: tool_use to
-- tool_result, from its session files; job when a worker ran it; sub = a subagent's). Unanswered calls are left out.
-- ?thread= keeps one thread's calls (Claude Code's have none).
-- @name tool-waits
with sp as (select s.trace_id tr, s.started_us / 1000 at, (s.ended_us - s.started_us) / 1e6 secs,
    case s.name when 'log.harness.tool' then 'agy' else 'pi' end harness,
    json_extract(s.attributes, '$."tool.name"') tool, json_extract(s.attributes, '$."tool.call_id"') call, json_extract(s.attributes, '$.outcome') outcome
  from t.telemetry_spans s where s.started_us >= :from * 1000 and s.started_us < :to * 1000
    and (s.name = 'log.harness.tool' or (s.name = 'pi.durable.phase' and json_extract(s.attributes, '$."task.name"') = 'pi.tool' and json_extract(s.attributes, '$.phase') = 'call'))),
th as (select trace_id tr, json_extract(attributes, '$."conversation.id"') thread from t.telemetry_spans
  where name = 'pi.durable.submit' and trace_id in (select tr from sp)),
calls as (select json_extract(c.value, '$.id') call,
    substr(coalesce(json_extract(c.value, '$.arguments.command'), json_extract(c.value, '$.arguments.code'), json_extract(c.value, '$.arguments.action'), ''), 1, 120) what
  from l.entries e, json_each(json_extract(e.record, '$.model[0].content')) c
  where json_extract(e.record, '$.kind') = 'pi.assistant' and e.id > 2700 and json_extract(e.record, '$.model[0].timestamp') >= :from - 3600000
    and json_extract(e.record, '$.model[0].timestamp') < :to and json_extract(c.value, '$.type') = 'toolCall')
select * from (select sp.harness, th.thread, null job, datetime(sp.at/1000, 'unixepoch', 'localtime') at, sp.tool, round(sp.secs, 1) secs, sp.outcome, replace(calls.what, char(10), ' ⏎ ') what
from sp left join th using (tr) left join calls using (call)
union all select 'cc', null, job, datetime(at/1000, 'unixepoch', 'localtime'), name, round((ended - at) / 1000.0, 1), case when error then 'error' else 'done' end, replace(what, char(10), ' ⏎ ')
from cctool where ended is not null)
where :thread is null or thread = :thread
order by secs desc;

-- tool-time: hours agents spent waiting on tools in the window, by harness and tool, longest first, with the median-ish
-- shape (calls, average, longest). Rows: tool-waits.
-- @name tool-time  @rows tool-waits
select harness, tool, count(*) calls, round(sum(secs) / 3600, 2) hours, round(avg(secs), 1) avg_s, max(secs) max_s
from (@tool-waits) group by harness, tool order by hours desc;

-- wait-time: where log's threads' time went in the window, by thread: waiting on the model (pi.ai.request spans) and on
-- tools (tool-waits), in hours. Claude Code (workers and the user's sessions) is thread null: its model time from cc-call waits.
-- Rows: tool-waits.
-- @name wait-time  @rows tool-waits
with m as (select json_extract(sb.attributes, '$."conversation.id"') thread, sum(r.ended_us - r.started_us) / 3.6e9 h, count(*) n
  from t.telemetry_spans r join t.telemetry_spans sb on sb.trace_id = r.trace_id and sb.name = 'pi.durable.submit'
  where r.name = 'pi.ai.request' and r.started_us >= :from * 1000 and r.started_us < :to * 1000 group by 1),
w as (select thread, sum(secs) / 3600 h, count(*) n from (@tool-waits) group by thread)
select * from (select coalesce(m.thread, w.thread) thread, round(coalesce(m.h, 0), 2) model_hours, coalesce(m.n, 0) requests,
  round(coalesce(w.h, 0), 2) tool_hours, coalesce(w.n, 0) tool_calls
from m left join w on w.thread is m.thread
union all select null, (select round(sum(wait) / 3.6e6, 2) from cc where wait is not null and at >= :from and at < :to),
  (select count(*) from cc where wait is not null and at >= :from and at < :to), round(h, 2), n from w where thread is null)
where :thread is null or thread = :thread
order by model_hours + tool_hours desc;

-- model-waits: every model request log's threads waited on in the window (telemetry's pi.ai.request spans), longest
-- first: thread, at, secs, model, stop reason, cost. ?thread= keeps one thread's.
-- @name model-waits
select * from (select json_extract(sb.attributes, '$."conversation.id"') thread, datetime(r.started_us/1e6, 'unixepoch', 'localtime') at,
  round((r.ended_us - r.started_us) / 1e6, 1) secs, json_extract(r.attributes, '$.model') model, json_extract(r.attributes, '$.stop') stop,
  round(json_extract(r.attributes, '$."cost.total"'), 4) cost
  from t.telemetry_spans r join t.telemetry_spans sb on sb.trace_id = r.trace_id and sb.name = 'pi.durable.submit'
  where r.name = 'pi.ai.request' and r.started_us >= :from * 1000 and r.started_us < :to * 1000)
where :thread is null or thread = :thread order by secs desc;

-- cc-model-waits: every Claude Code model call in the window with its wait (from the user line or tool result it answers
-- to its last line; calls waiting over 30 min, or whose start the index missed, are left out), longest first: job (when
-- a worker made it), session, at, secs, model, cost.
-- @name cc-model-waits
select job, session, datetime(at/1000 - 18000, 'unixepoch') at, round(wait / 1000.0, 1) secs, model, round(cost, 4) cost
from cc where wait is not null and at >= :from and at < :to order by secs desc;

-- cc-model-hours: hours Claude Code (workers and the user's own sessions) waited on the model in the window. Rows: cc-model-waits.
-- @name cc-model-hours  @rows cc-model-waits
select round(sum(secs) / 3600, 2) hours, count(*) calls from (@cc-model-waits);

-- model-hours: hours waiting on the model in the window ("N h on the model"). Rows: model-waits.
-- @name model-hours  @rows model-waits
select round(sum(secs) / 3600, 2) hours, count(*) requests from (@model-waits);

-- tool-hours: hours waiting on tools in the window ("N h in tools"). Rows: tool-waits.
-- @name tool-hours  @rows tool-waits
select round(sum(secs) / 3600, 2) hours, count(*) calls from (@tool-waits);

-- job-spans: every job that ran in the window, start to end (the explorer's cels lane, opened: one bar per job).
-- A job with no end recorded (still running, or an old record) has ended and secs null. Rows are jobs.
-- @name job-spans
select id job, datetime(at/1000, 'unixepoch', 'localtime') at, datetime(ended/1000, 'unixepoch', 'localtime') ended,
  round((ended - at) / 1000.0) secs, todo, brief, model, outcome, round(cost, 2) cost
from jobs where at < :to and coalesce(ended, at) >= :from order by at;
