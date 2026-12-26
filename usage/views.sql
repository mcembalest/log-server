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
      when 'log.third' then case
        when json_extract(record,'$.data.by') = 'mail' and json_extract(record,'$.byTaskId') is not null then null
        when json_extract(record,'$.data.by') like 'Rexcel%' or json_extract(record,'$.data.by') like 'Usage (flow)%' then 'machine'
        else 'talk' end end cause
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

-- jobs-cost: the window's job cost (Workers' day totals, a day being the window). Rows: jobs.
-- @name jobs-cost  @rows jobs
select round(sum(cost), 2) usd, count(*) jobs from jobs where at >= :from and at < :to;

-- cc: every Claude Code call in the window (workers, checkers, the user's own sessions), priced, with its job when it ran in one.
-- @name cc
select id, datetime(at/1000, 'unixepoch', 'localtime') at, model, job, cwd, round(cost, 4) cost from cc where at >= :from and at < :to order by at;

-- pi-jobs: non-Claude-Code worker jobs (Gemini Helium/Neon via pi) in the window, which write no Claude Code transcript
-- and so are absent from cc.
-- @name pi-jobs
select id job, datetime(coalesce(ended, started, at)/1000, 'unixepoch', 'localtime') at,
  coalesce(ended, started, at) at_ms, thread, model, account, brief, round(cost, 4) cost
from jobs where harness = 'pi' and cost > 0 and coalesce(ended, started, at) >= :from and coalesce(ended, started, at) < :to order by at_ms;

-- queries: models a thread's script called itself (llm_query, models.complete in codemode) in the window: each request's
-- span sits under a pi.tool phase and writes no entry, so telemetry is its record.
-- @name queries
select datetime(r.started_us/1000000, 'unixepoch', 'localtime') at,
  (select json_extract(s.attributes, '$."conversation.id"') from t.telemetry_spans s where s.trace_id = r.trace_id and s.name = 'pi.durable.submit' limit 1) thread,
  json_extract(r.attributes, '$.model') model, json_extract(p.attributes, '$."tool.name"') tool,
  json_extract(r.attributes, '$."usage.input"') + json_extract(r.attributes, '$."usage.cache_read"') + json_extract(r.attributes, '$."usage.cache_write"') read,
  json_extract(r.attributes, '$."usage.output"') wrote, json_extract(r.attributes, '$."cost.total"') cost
from t.telemetry_spans r join t.telemetry_spans p on p.id = r.parent_id
where r.name = 'pi.ai.request' and r.started_us >= :from * 1000 and r.started_us < :to * 1000
  and json_extract(p.attributes, '$."task.name"') = 'pi.tool' and json_extract(r.attributes, '$."cost.total"') > 0
order by cost desc;

-- unrecorded: per thread and whole day in the window, what costhistory counts (the charts) beyond the entries' calls:
-- compaction calls only pi-durable's ledger holds, cache-warming pings only telemetry holds, aborted calls. One row each,
-- dated at the day's start; can be negative where the entries hold more than telemetry saw.
-- @name unrecorded
with tu as (select thread, date(at) day, sum(cost) c from (select thread, at, cost from (@turns) union all select thread, at, cost from (@queries)) group by 1, 2),
ld as (select date(start/1000, 'unixepoch', 'localtime') day, start, thread, usd from ledger_day where start >= :from and start + 86400000 <= :to),
k as (select day, thread from ld union select day, thread from tu where day in (select day from ld))
select k.thread, k.day || ' 00:00:00' at, round(coalesce(ld.usd, 0) - coalesce(tu.c, 0), 4) cost
from k left join ld on ld.day = k.day and ld.thread is k.thread left join tu on tu.day = k.day and tu.thread is k.thread
where abs(coalesce(ld.usd, 0) - coalesce(tu.c, 0)) > 0.00005;

-- cost-items: everything that cost money in the window, one row each, costliest first: log's threads' model calls (kind
-- turn, e = entry id), models their scripts called (kind query), Claude Code calls (kind cc, with job when a worker made it),
-- non-Claude worker jobs (kind worker, e.g. Gemini Helium/Neon via pi), both counted when the call/job landed,
-- and per thread and whole day what only telemetry or pi-durable's ledger holds (kind unrecorded), so a day adds up to the
-- charts (costhistory) to the cent.
-- @name cost-items
select 'turn' kind, e, null job, thread, at, cost, cause why from (@turns)
union all select 'query', null, null, thread, at, cost, tool || ': ' || model from (@queries)
union all select 'cc', null, job, null, at, cost, coalesce(job, cwd) from (@cc)
union all select 'worker', null, job, thread, at, cost, coalesce(brief, model, job) from (@pi-jobs)
union all select 'unrecorded', null, null, thread, at, cost, 'ledger or telemetry only' from (@unrecorded) order by cost desc;

-- cost-today: the day's total cost, log's threads plus workers/Claude Code, by when each call happened. Rows: cost-items.
-- @name cost-today  @rows cost-items
select round(sum(cost), 2) usd, round(sum(case when kind not in ('cc', 'worker') then cost end), 2) threads,
  round(sum(case when kind in ('cc', 'worker') then cost end), 2) claude_code, count(*) items from (@cost-items);

-- cost-by-hour: the day's cost per New York hour, threads and workers/Claude Code, for the hour bars. Rows: cost-items.
-- @name cost-by-hour  @rows cost-items
select cast(substr(at, 12, 2) as integer) hour, round(sum(case when kind = 'turn' then cost end), 2) threads,
  round(sum(case when kind in ('cc', 'worker') then cost end), 2) claude_code, round(sum(cost), 2) usd from (@cost-items) where kind != 'unrecorded' group by hour order by hour;

-- cost-by-minute: the day's cost per New York minute (only minutes that cost), threads and workers/Claude Code, for the per-minute
-- drill under an hour bar: the client takes one hour's minutes. Rows: cost-items.
-- @name cost-by-minute  @rows cost-items
select cast(substr(at, 12, 2) as integer) hour, cast(substr(at, 15, 2) as integer) minute,
  round(sum(case when kind = 'turn' then cost end), 4) threads, round(sum(case when kind in ('cc', 'worker') then cost end), 4) claude_code,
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
  union all select 'c', at, cost from cc where at >= :from - 29 * 86400000 and at < :to
  union all select 'c', coalesce(ended, started, at) at, cost from jobs where harness = 'pi' and cost > 0 and coalesce(ended, started, at) >= :from - 29 * 86400000 and coalesce(ended, started, at) < :to)
group by day order by day;

-- cost-span: cost over :from–:to (a week bar, "Last 7 days": from = a day, to = the day after the last), threads and
-- workers/Claude Code. Rows: cost-items over the span.
-- @name cost-span  @rows cost-items
select round(sum(cost), 2) usd, round(sum(case when kind not in ('cc', 'worker') then cost end), 2) threads,
  round(sum(case when kind in ('cc', 'worker') then cost end), 2) claude_code, count(*) items from (@cost-items);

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
  and not (json_extract(record,'$.kind') = 'log.third' and json_extract(record,'$.data.by') = 'mail' and json_extract(record,'$.byTaskId') is not null)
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
  union all select 'c', at, cost from cc
  union all select 'c', coalesce(ended, started, at) at, cost from jobs where harness = 'pi' and cost > 0)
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

-- turn-shape: every log-thread model call in the window with what drove its cost: cause (as turns: max, talk, wake,
-- machine), whether its turn ended in '·' (dot), the hours since the thread's previous call (gap_h), and the part of its
-- cost spent on uncached prompt tokens (cache_write + uncached input, so implicit-caching providers like Google/OpenAI
-- count alongside Anthropic's cacheWrite; cold = after more than an hour of quiet). ?thread= keeps one thread.
-- @name turn-shape
with ev as (
  select id, conversation_id c, json_extract(record,'$.kind') kind,
    coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) at,
    json_extract(record,'$.model[0].usage.cost.total') cost,
    coalesce(json_extract(record,'$.model[0].usage.cost.cacheWrite'), 0) + coalesce(json_extract(record,'$.model[0].usage.cost.input'), 0) cw,
    case when json_extract(record,'$.kind') = 'pi.assistant' then
      (select group_concat(json_extract(v.value,'$.text'), '') from json_each(json_extract(record,'$.model[0].content')) v where json_extract(v.value,'$.type') = 'text') end txt,
    case when json_extract(record,'$.kind') = 'pi.assistant' then
      exists (select 1 from json_each(json_extract(record,'$.model[0].content')) v
        where json_extract(v.value,'$.type') = 'toolCall' and (
          json_extract(v.value,'$.name') in ('edit','write')
          or (json_extract(v.value,'$.name') = 'artifact' and json_extract(v.value,'$.arguments.action') in ('create','update','delete','tell','flag','room','move'))
          or (json_extract(v.value,'$.name') = 'todo' and (json_extract(v.value,'$.arguments.set') is not null or json_extract(v.value,'$.arguments.drop') is not null or json_extract(v.value,'$.arguments.items') is not null))
          or (json_extract(v.value,'$.name') = 'bash' and json_extract(v.value,'$.arguments.command') like '%git commit%')
          or (json_extract(v.value,'$.name') = 'codemode' and (
            json_extract(v.value,'$.arguments.code') like '%tools.edit(%'
            or json_extract(v.value,'$.arguments.code') like '%tools.write(%'
            or json_extract(v.value,'$.arguments.code') like '%git commit%'
            or json_extract(v.value,'$.arguments.code') like '%"tell"%'
            or json_extract(v.value,'$.arguments.code') like '%"update"%'
            or json_extract(v.value,'$.arguments.code') like '%"create"%'
            or json_extract(v.value,'$.arguments.code') like '%tools.memory(%write%'
            or json_extract(v.value,'$.arguments.code') like '%tools.todo(%set%'
          ))
        )) else 0 end did_work,
    case json_extract(record,'$.kind') when 'log.user' then 'max'
      when 'log.event' then case when json_extract(record,'$.data.text') like '[event · daily round]%' then 'wake' else 'machine' end
      when 'log.third' then case
        when json_extract(record,'$.data.by') = 'mail' and json_extract(record,'$.byTaskId') is not null then null
        when json_extract(record,'$.data.by') like 'Rexcel%' or json_extract(record,'$.data.by') like 'Usage (flow)%' then 'machine'
        else 'talk' end end cause
  from l.entries where json_extract(record,'$.kind') in ('pi.assistant','log.user','log.third','log.event') and id > 2700
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) >= :from - 7 * 86400000
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) < :to),
t as (select *, max(case when cause is not null then id end) over (partition by c order by id) trig from ev),
calls as (select t.*, lag(at) over (partition by c order by id) prev,
    last_value(txt) over (partition by c, trig order by id rows between unbounded preceding and unbounded following) last_txt
  from t where kind = 'pi.assistant' and cost is not null),
lastcall as (select c, trig, max(id) id, max(did_work) worked from calls group by c, trig)
select calls.id e, calls.c thread, datetime(calls.at/1000, 'unixepoch', 'localtime') at, round(calls.cost, 4) cost,
  coalesce(e2.cause, 'machine') cause,
  (select trim(txt) = '·' from calls x where x.id = (select id from lastcall l where l.c = calls.c and l.trig is calls.trig)) dot,
  round((calls.at - calls.prev) / 3.6e6, 2) gap_h, round(calls.cw, 4) cache_write,
  case when calls.at - calls.prev > 3600000 then round(calls.cw, 4) else 0 end cold,
  coalesce((select worked from lastcall l where l.c = calls.c and l.trig is calls.trig), 0) worked
from calls left join ev e2 on e2.id = calls.trig
where calls.at >= :from and calls.at < :to and (:thread is null or calls.c = :thread)
order by calls.id;

-- turn-shape-split: log-thread spend in the window and the shares the threads-design pilot is judged on (Log room,
-- From turns woken by another thread (talk), by job and event notes (machine), turns that ended in '·', and
-- cache rewrites after over an hour of quiet. One row for the pilot threads, one for the rest, one all.
-- Rows: turn-shape.
-- @name turn-shape-split  @rows turn-shape
with r as (select *, case when thread in (16670, 25243) then 'pilot' else 'other' end grp from (@turn-shape)),
g as (select grp, cost, cause, dot, cold from r union all select 'all', cost, cause, dot, cold from r)
select grp, count(*) calls, round(sum(cost), 2) usd,
  round(100 * sum(case when cause = 'talk' then cost else 0 end) / sum(cost)) talk_pct,
  round(100 * sum(case when cause = 'machine' then cost else 0 end) / sum(cost)) machine_pct,
  round(100 * sum(case when dot then cost else 0 end) / sum(cost)) dot_pct,
  round(100 * sum(cold) / sum(cost)) cold_pct, round(sum(cold), 2) cold_usd
from g group by grp order by grp;

-- subscriptions: fixed monthly costs beside metered spend (log_state "subscription": name, usd_month, since, entry of
-- The user's approval, why). usd_month null = price not yet confirmed.
-- @name subscriptions
select key id, json_extract(value,'$.name') name, json_extract(value,'$.usd_month') usd_month, json_extract(value,'$.since') since,
  json_extract(value,'$.entry') entry, json_extract(value,'$.why') why
from l.log_state where store = 'subscription' order by usd_month desc;

-- subscriptions-month: the confirmed fixed cost per month. Rows: subscriptions.
-- @name subscriptions-month  @rows subscriptions
select round(sum(usd_month), 2) usd_month, count(usd_month) priced, count(*) - count(usd_month) unpriced from (@subscriptions);

-- max-waits: every message the user sent in the window, by thread: how long until the thread's first model call after it
-- (start_s; a busy thread used to queue it until its turn ended;, 12-06 22:59, it goes in as a steer)
-- and until the first reply with text for him (answer_s; '·' doesn't count). ?thread= keeps one thread.
-- @name max-waits
with m as (select id, conversation_id c, json_extract(record,'$.data.at') at, substr(json_extract(record,'$.data.text'), 1, 80) text
  from l.entries where json_extract(record,'$.kind') = 'log.user' and json_extract(record,'$.data.at') >= :from
    and json_extract(record,'$.data.at') < :to and (:thread is null or conversation_id = :thread))
select m.id e, m.c thread, datetime(m.at/1000, 'unixepoch', 'localtime') at,
  round(((select json_extract(a.record,'$.model[0].timestamp') from l.entries a where a.conversation_id = m.c and a.id > m.id
    and json_extract(a.record,'$.kind') = 'pi.assistant' order by a.id limit 1) - m.at) / 1000.0, 1) start_s,
  round(((select json_extract(a.record,'$.model[0].timestamp') from l.entries a, json_each(json_extract(a.record,'$.model[0].content')) v
    where a.conversation_id = m.c and a.id > m.id and json_extract(a.record,'$.kind') = 'pi.assistant'
      and json_extract(v.value,'$.type') = 'text' and trim(json_extract(v.value,'$.text')) not in ('', '·') order by a.id limit 1) - m.at) / 1000.0, 1) answer_s,
  m.text
from m order by start_s desc;

-- max-wait: the user's waits in the window: messages, average and longest wait to a start and to an answer. Rows: max-waits.
-- @name max-wait  @rows max-waits
select count(*) messages, round(avg(start_s), 1) avg_start_s, max(start_s) max_start_s, round(avg(answer_s), 1) avg_answer_s, max(answer_s) max_answer_s
from (@max-waits);

-- empty-turns: model calls in the window in turns that ended in '·' (nothing for the user), per thread, and what they cost.
-- Rows: turn-shape.
-- @name empty-turns  @rows turn-shape
select thread, count(*) calls, round(sum(cost), 2) usd from (@turn-shape) where dot group by thread order by usd desc;

-- max-corrections: the user's messages in the window that repeat a correction ('still', 'i repeat', 'once again', 'i said',
-- 'told you'; bare 'again' left out, it mostly means 'back to'; relayed '[...' messages left out), by thread, newest first. Two in one thread on one subject: put the rule in its ledger.
-- @name max-corrections
select id e, conversation_id thread, datetime(json_extract(record,'$.data.at')/1000, 'unixepoch', 'localtime') at,
  substr(json_extract(record,'$.data.text'), 1, 200) text
from l.entries where json_extract(record,'$.kind') = 'log.user' and json_extract(record,'$.data.at') >= :from and json_extract(record,'$.data.at') < :to
  and (:thread is null or conversation_id = :thread)
  and (lower(json_extract(record,'$.data.text')) glob '*still *' or lower(json_extract(record,'$.data.text')) like '%i repeat%'
    or lower(json_extract(record,'$.data.text')) like '%i said%' or lower(json_extract(record,'$.data.text')) like '%once again%'
    or lower(json_extract(record,'$.data.text')) like '%told you%')
  and json_extract(record,'$.data.text') not like '[%'
order by id desc;

-- mail-age: every letter delivered in the window: thread, delivered at, who sent it, its kind, its age at delivery in hours,
-- the age the sweep allows it (harness/mail.ts sweepMail: only a box with an ask always wakes at 6 h, plus 15 min for the
-- 10-min sweep and the wake; an fyi or report may be held for the next natural wake, so null), sent_ms.
-- ?thread= keeps one thread.
-- @name mail-age
select e.id e, e.conversation_id thread, datetime(json_extract(e.record,'$.data.at')/1000, 'unixepoch', 'localtime') delivered,
  json_extract(l.value,'$.by') sender, coalesce(json_extract(l.value,'$.kind'), json_extract(l.value,'$.data.kind')) kind,
  round((json_extract(e.record,'$.data.at') - json_extract(l.value,'$.at')) / 3.6e6, 2) age_h,
  case when coalesce(json_extract(l.value,'$.kind'), json_extract(l.value,'$.data.kind')) = 'ask' then 6.25 end allowed_h,
  json_extract(l.value,'$.at') sent_ms
from l.entries e, json_each(json_extract(e.record,'$.data.letters')) l
where json_extract(e.record,'$.kind') = 'log.third' and json_extract(e.record,'$.data.by') = 'mail'
  and json_extract(e.record,'$.data.at') >= :from and json_extract(e.record,'$.data.at') < :to and (:thread is null or e.conversation_id = :thread)
order by age_h desc;

-- reactions: every reaction Usage fired (usage/reactions.ts): rule, thread, who was told, when, the measure then (value)
-- and 7 days later (after; null until due), so we learn which reactions work. Newest first.
-- @name reactions
select json_extract(value,'$.rule') rule, json_extract(value,'$.thread') thread, json_extract(value,'$.to') told,
  datetime(json_extract(value,'$.at')/1000, 'unixepoch', 'localtime') at, round(json_extract(value,'$.value'), 2) value,
  round(json_extract(value,'$.after'), 2) after, json_extract(value,'$.line') line
from l.log_state where store = 'reaction' order by json_extract(value,'$.at') desc;

-- laptop-calls: Claude Code on the user's laptops, as their OpenTelemetry export reports it (usage/otel.ts, log_state
-- "cc-otel"): each model call (api_request: model, cost, tokens, ms) and tool call (tool_result: tool, ms, ok), newest first.
-- @name laptop-calls
select datetime(json_extract(value,'$.at')/1000, 'unixepoch', 'localtime') at, json_extract(value,'$.host') host,
  json_extract(value,'$.ev') ev, json_extract(value,'$.model') model, json_extract(value,'$.tool') tool,
  round(json_extract(value,'$.cost'), 4) cost, round(json_extract(value,'$.ms') / 1000.0, 1) secs, json_extract(value,'$.ok') ok,
  json_extract(value,'$.session') session
from l.log_state where store = 'cc-otel' and json_extract(value,'$.at') >= :from and json_extract(value,'$.at') < :to
order by json_extract(value,'$.at') desc;

-- laptop-cost: per laptop in the window, Claude Code's cost, model calls and hours on the model and in tools. Rows: laptop-calls.
-- @name laptop-cost  @rows laptop-calls
select host, round(sum(cost), 2) usd, sum(ev = 'api_request') calls, round(sum(case when ev = 'api_request' then secs end) / 3600, 2) model_hours,
  round(sum(case when ev = 'tool_result' then secs end) / 3600, 2) tool_hours
from (@laptop-calls) group by host order by usd desc;

-- cache-busts: every model call in the window that missed a warm cache (under an hour since the thread's previous call):
-- prev context > 40k, uncached prompt > 20k, cacheRead < 60% of prev, and total prompt >= 50% of prev (matching
-- usage/overview.ts classifyCalls, so lean wakes after full turns, 0-token aborts, and small implicit-cache chunk misses
-- don't register as busts). after_compaction: a compaction came between (an expected rewrite). ?thread= keeps one.
-- @name cache-busts
with c as (select id, conversation_id thread, json_extract(record,'$.model[0].timestamp') at,
    coalesce(json_extract(record,'$.model[0].usage.cacheRead'), 0) rd,
    coalesce(json_extract(record,'$.model[0].usage.cacheWrite'), 0) + coalesce(json_extract(record,'$.model[0].usage.input'), 0) wr,
    coalesce(json_extract(record,'$.model[0].usage.cost.cacheWrite'), 0) + coalesce(json_extract(record,'$.model[0].usage.cost.input'), 0) cw
  from l.entries where json_extract(record,'$.kind') = 'pi.assistant' and id > 2700
    and json_extract(record,'$.model[0].timestamp') >= :from - 3600000 and json_extract(record,'$.model[0].timestamp') < :to
    and json_extract(record,'$.model[0].usage.cost.total') is not null and (:thread is null or conversation_id = :thread)),
p as (select *, lag(at) over w pat, lag(rd + wr) over w prev_cached, lag(id) over w pid from c window w as (partition by thread order by id))
select p.id e, p.thread, datetime(p.at/1000, 'unixepoch', 'localtime') at, round((p.at - p.pat) / 60000.0, 1) gap_min,
  p.prev_cached, p.rd cache_read, p.wr cache_write, round(p.cw, 4) usd,
  exists (select 1 from l.entries x where x.conversation_id = p.thread and x.id > p.pid and x.id < p.id and json_extract(x.record,'$.kind') = 'pi.compaction') after_compaction
from p where p.at >= :from and p.at - p.pat < 3600000 and p.prev_cached > 40000 and p.wr > 20000 and p.rd < 0.6 * p.prev_cached and (p.rd + p.wr) >= 0.5 * p.prev_cached
order by p.cw desc;

-- cache-bust-cost: per thread in the window, warm-cache busts (not after a compaction) and what rewriting cost, beside
-- the cold reloads after an idle hour (turn-shape cold). Rows: cache-busts.
-- @name cache-bust-cost  @rows cache-busts
select thread, count(*) busts, round(sum(usd), 2) usd from (@cache-busts) where not after_compaction group by thread order by usd desc;

-- wake-turns: every turn in the window that something other than the user started (wake = the daily round, machine = a job,
-- event or flow note, sweep = mail the 6-h sweep delivered on its own (before 0ba3ac3's marker: its oldest letter 6 h+ old
-- and no model call in the minute before, which matched 16 of 16 marked ones), talk = other mail or a tell), one row per turn: thread, cause, calls, cost, the context its first call
-- loaded (k tokens), what it produced (output tokens, tool calls) and whether it ended '·' (nothing for the user). The
-- before for running routine wakes context-free (MindRoom's history_limit: 0). ?thread= keeps one thread.
-- @name wake-turns
with ev0 as (
  select id, conversation_id c, json_extract(record,'$.kind') kind,
    coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) at,
    json_extract(record,'$.model[0].usage.cost.total') cost,
    coalesce(json_extract(record,'$.model[0].usage.cacheRead'), 0) + coalesce(json_extract(record,'$.model[0].usage.cacheWrite'), 0) + coalesce(json_extract(record,'$.model[0].usage.input'), 0) ctx,
    coalesce(json_extract(record,'$.model[0].usage.output'), 0) out,
    case when json_extract(record,'$.kind') = 'pi.assistant' then (select count(*) from json_each(json_extract(record,'$.model[0].content')) v where json_extract(v.value,'$.type') = 'toolCall') end tools,
    case when json_extract(record,'$.kind') = 'pi.assistant' then (select group_concat(json_extract(v.value,'$.text'), '') from json_each(json_extract(record,'$.model[0].content')) v where json_extract(v.value,'$.type') = 'text') end txt,
    case json_extract(record,'$.kind') when 'log.user' then 'max'
      when 'log.event' then case when json_extract(record,'$.data.text') like '[event · daily round]%' then 'wake' else 'machine' end
      when 'log.third' then case when json_extract(record,'$.data.by') like 'Rexcel%' or json_extract(record,'$.data.by') like 'Usage (%' then 'machine'
        when json_extract(record,'$.data.text') like '[mail · waited over %' then 'sweep'
        when json_extract(record,'$.data.by') = 'mail' then 'mail' else 'talk' end end cause0,
    (select min(json_extract(x.value,'$.at')) from json_each(json_extract(record,'$.data.letters')) x) oldest
  from l.entries where json_extract(record,'$.kind') in ('pi.assistant','log.user','log.third','log.event') and id > 2700
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) >= :from - 86400000
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) < :to
    and (:thread is null or conversation_id = :thread)),
ev as (select *, case when cause0 = 'mail' then
    case when at - oldest >= 21600000 and at - coalesce(max(case when kind = 'pi.assistant' then at end) over (partition by c order by id rows between unbounded preceding and 1 preceding), 0) > 60000
      then 'sweep' else 'talk' end else cause0 end cause from ev0),
t as (select *, max(case when cause is not null then id end) over (partition by c order by id) trig from ev),
calls as (select t.*, first_value(ctx) over w first_ctx, last_value(txt) over w last_txt
  from t where kind = 'pi.assistant' and cost is not null
  window w as (partition by c, trig order by id rows between unbounded preceding and unbounded following))
select calls.trig e, calls.c thread, e2.cause, datetime(min(calls.at)/1000, 'unixepoch', 'localtime') at, count(*) calls,
  round(sum(calls.cost), 3) usd, round(max(calls.first_ctx) / 1000.0) ctx_k, sum(calls.out) out_tokens, sum(calls.tools) tool_calls,
  trim(max(calls.last_txt)) = '·' dot
from calls join ev e2 on e2.id = calls.trig
where e2.cause in ('wake', 'machine', 'talk', 'sweep') and calls.at >= :from and calls.at < :to
group by calls.c, calls.trig order by usd desc;

-- wake-cost: per thread and cause in the window, the non-user turns: how many, their cost, the average context loaded
-- (k tokens) against the average output and tool calls, and how many ended '·'. Rows: wake-turns.
-- @name wake-cost  @rows wake-turns
select thread, cause, count(*) turns, round(sum(usd), 2) usd, round(avg(usd), 3) usd_per_turn, round(avg(ctx_k)) avg_ctx_k,
  round(avg(out_tokens)) avg_out, round(avg(tool_calls), 1) avg_tools, sum(dot) dot_turns
from (@wake-turns) group by thread, cause order by usd desc;

-- wake-cost-by-cause: the same, all threads together, one row per cause. Rows: wake-turns.
-- @name wake-cost-by-cause  @rows wake-turns
select cause, count(*) turns, round(sum(usd), 2) usd, round(avg(usd), 3) usd_per_turn, round(avg(ctx_k)) avg_ctx_k,
  round(avg(out_tokens)) avg_out, round(avg(tool_calls), 1) avg_tools, sum(dot) dot_turns, round(sum(case when dot then usd else 0 end), 2) dot_usd
from (@wake-turns) group by cause order by usd desc;

-- wake-cost-split: wake-cost-by-cause for the lean-wake pilot (88516a4: daily-round and job/event-note turns read no
-- transcript in 16670, 25243) against every other thread. Rows: wake-turns.
-- @name wake-cost-split  @rows wake-turns
select case when thread in (16670, 25243, 16685, 17437, 16694) then 'pilot' else 'control' end grp, cause, count(*) turns,
  round(sum(usd), 2) usd, round(avg(usd), 3) usd_per_turn, round(avg(ctx_k)) avg_ctx_k, round(avg(out_tokens)) avg_out,
  round(avg(tool_calls), 1) avg_tools, sum(dot) dot_turns
from (@wake-turns) group by grp, cause order by grp, usd desc;

-- lean-quality: each daily-round or job/event-note turn in the window with the user's corrections in the same thread within
-- the next 24 h (max-corrections' words), as the quality check on lean wakes. A turn with corrections > 0 is worth
-- reading. Rows: wake-turns.
-- @name lean-quality  @rows wake-turns
select w.e, w.thread, case when w.thread in (16670, 25243, 16685, 17437, 16694) then 'pilot' else 'control' end grp, w.cause, w.at, w.usd, w.dot,
  (select count(*) from l.entries m where m.conversation_id = w.thread and json_extract(m.record,'$.kind') = 'log.user'
    and m.id > w.e and json_extract(m.record,'$.data.at') < (strftime('%s', w.at, 'utc') * 1000 + 86400000)
    and json_extract(m.record,'$.data.text') not like '[%'
    and (lower(json_extract(m.record,'$.data.text')) glob '*still *' or lower(json_extract(m.record,'$.data.text')) like '%i repeat%'
      or lower(json_extract(m.record,'$.data.text')) like '%i said%' or lower(json_extract(m.record,'$.data.text')) like '%once again%'
      or lower(json_extract(m.record,'$.data.text')) like '%told you%' or lower(json_extract(m.record,'$.data.text')) like '%wrong%'
      or lower(json_extract(m.record,'$.data.text')) like '%redo%' or lower(json_extract(m.record,'$.data.text')) like '%undo%')) corrections
from (@wake-turns) w where w.cause in ('wake', 'machine', 'sweep') order by corrections desc, w.usd desc;

-- ap-laptop-calls: Claude Code on the work laptop (host ap) before its OTel export, from the copy of its session files
-- (~/.log/ap-claude, indexed apart; not in Log's totals): each model call, priced at published API prices (what AP's
-- plan actually bills may differ).
-- @name ap-laptop-calls
select datetime(at/1000, 'unixepoch', 'localtime') at, model, round(cost, 4) cost, session, cwd from apcc
where at >= :from and at < :to order by at desc;

-- ap-laptop-days: the same per New York day: calls, cost, and Opus's share of the cost. Rows: ap-laptop-calls.
-- @name ap-laptop-days  @rows ap-laptop-calls
select date(at/1000 - 18000, 'unixepoch') day, count(*) calls, round(sum(cost), 2) usd,
  round(100 * sum(case when model like '%opus%' then cost else 0 end) / sum(cost)) opus_pct
from apcc where at >= :from and at < :to group by day order by day;

-- laptops: the laptops' Claude Code in the window as one figure beside cost-today's total (not in it: the work laptop
-- is AP work on AP's key), with each host's share. Rows: laptop-calls.
-- @name laptops  @rows laptop-calls
select round(sum(cost), 2) usd, round(sum(case when host = 'ap' then cost else 0 end), 2) ap,
  round(sum(case when host = 'mbp' then cost else 0 end), 2) mbp, count(*) calls from (@laptop-calls) where ev = 'api_request';

-- job-calls: one job's Claude Code calls (:job): its record's sessions (usage.sessions), from its start to its end, 5 s
-- either side, as workers/jobs-usage.ts joinUsage counts them. Rows are cc calls.
-- @name job-calls
select datetime(c.at/1000, 'unixepoch', 'localtime') at, c.model, round(c.cost, 4) cost, c.id from cc c, jobs j
where j.id = :job and c.session in (select value from json_each(j.sessions))
  and c.at >= j.started - 5000 and c.at <= coalesce(j.ended, strftime('%s', 'now') * 1000) + 5000 order by c.at;

-- job-cost: one job's cost as the pills price it (Workers' Cost column). Rows: job-calls.
-- @name job-cost  @rows job-calls
select round(cost, 4) usd, (select count(*) from (@job-calls)) calls from jobs where id = :job;

-- moments: the big moments marked on the cost axis (log_state "moments", edited with usage/moments.ts), oldest first.
-- @name moments
select key date, json_extract(value,'$.title') title, json_extract(value,'$.kind') kind, json_extract(value,'$.note') note
from l.log_state where store = 'moments' order by key;

-- laptop-days: the laptops' Claude Code cost per day in the window, beside cost-by-day (not in it). Rows: laptop-calls.
-- @name laptop-days  @rows laptop-calls
select substr(at, 1, 10) day, round(sum(cost), 2) usd, sum(ev = 'api_request') calls from (@laptop-calls)
where ev = 'api_request' group by day order by day;

-- artifact-parts: the parts behind an artifact's or room's cost (/api/cost/items?explain=1): its thread, jobs naming
-- it, and (for a room) everything homed in it. Thread rows link straight to their thread.
-- @name artifact-parts
select kind, thread, job, title, todo, round(week, 4) week, round(usd, 4) lifetime, shared
from item_parts order by usd desc;

-- artifact-cost: an artifact's rolling 7-day and lifetime cost, matching /api/cost/items. Rows: artifact-parts.
-- @name artifact-cost  @rows artifact-parts
select round(sum(week), 2) week, round(sum(usd), 2) lifetime, count(*) parts from item_parts;

-- room-cost: a room's rolling 7-day and lifetime cost (thread, jobs, homed members), matching /api/cost/items.
-- Rows: artifact-parts.
-- @name room-cost  @rows artifact-parts
select round(sum(week), 2) week, round(sum(usd), 2) lifetime, count(*) parts from item_parts;

-- mid-turn-steers: inputs injected into an already-running turn (Pi Durable byTaskId mid-tool-round, mailHook flush,
-- or busy tell how='mail' steer), tracked separately from wakes so total interruptions (wakes + steers) are provable.
-- ?thread= keeps one thread.
-- @name mid-turn-steers
with ev as (
  select id, conversation_id c, json_extract(record,'$.kind') kind,
    coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) at,
    json_extract(record,'$.byTaskId') by_task,
    json_extract(record,'$.data.by') by_who,
    json_extract(record,'$.data.how') how_field,
    json_extract(record,'$.data.kind') msg_kind,
    coalesce(json_extract(record,'$.data.steer'), 0) steer_flag,
    json_extract(record,'$.data.text') txt,
    json_extract(record,'$.model[0].stopReason') stop_reason
  from l.entries where json_extract(record,'$.kind') in ('pi.assistant','pi.tool-result','log.user','log.third','log.event')
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) >= :from - 7 * 86400000
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) < :to),
ord as (
  select *,
    lag(kind) over (partition by c order by id) prev_kind,
    lag(stop_reason) over (partition by c order by id) prev_stop
  from ev)
select id e, c thread,
  datetime(at/1000, 'unixepoch', 'localtime') at,
  date(at/1000, 'unixepoch', 'localtime') day,
  case kind when 'log.user' then 'max'
    when 'log.event' then 'machine'
    when 'log.third' then case when by_who like 'Rexcel%' or by_who like 'Usage (flow)%' then 'machine' else 'talk' end end cause,
  case kind when 'log.user' then 'max-steer'
    when 'log.event' then 'event-steer'
    when 'log.third' then case
      when by_who = 'mail' then 'mail-hook'
      when txt like 'Copy:%' then 'copy'
      when how_field = 'steer' or steer_flag = 1 then 'tell-steer'
      when how_field = 'mail' and msg_kind = 'fyi' then 'tell-fyi'
      when how_field = 'mail' and msg_kind = 'ask' then 'tell-ask'
      when how_field = 'mail' and msg_kind = 'report' then 'tell-report'
      when how_field = 'mail' then 'tell-mail'
      when by_who = 'Something''s wrong' then 'external'
      else 'tell-other' end end source,
  coalesce(msg_kind, '') msg_kind,
  coalesce(by_who, case when kind = 'log.user' then 'User' else kind end) by_who,
  by_task
from ord
where kind in ('log.user','log.third','log.event')
  and at >= :from and at < :to
  and (:thread is null or c = :thread)
  and by_task is not null
  and (
    prev_kind = 'pi.tool-result'
    or (prev_kind = 'pi.assistant' and prev_stop = 'toolUse')
    or (kind = 'log.third' and (by_who = 'mail' or how_field in ('mail','steer') or steer_flag = 1))
  )
order by at, id;

-- traffic-turns: one row per completed wake/turn in the window with its true trigger cause (skipping mid-turn steers so
-- they do not split the owning wake; steers are tracked separately in mid-turn-steers), finer third-person source
-- (copy, mail-sweep, external, tell), first-call context tokens, cost, quiet ('·') flag, and quiet-waste flag ('·'
-- with no edits, commits, tells, memory or todo writes). ?thread= keeps one thread.
-- @name traffic-turns
with raw as (
  select id, conversation_id c, json_extract(record,'$.kind') kind,
    coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) at,
    json_extract(record,'$.byTaskId') by_task,
    json_extract(record,'$.data.by') by_who,
    json_extract(record,'$.data.how') how_field,
    coalesce(json_extract(record,'$.data.steer'), 0) steer_flag,
    json_extract(record,'$.data.text') data_txt,
    json_extract(record,'$.model[0].stopReason') stop_reason,
    json_extract(record,'$.model[0].usage.cost.total') cost,
    coalesce(json_extract(record,'$.model[0].usage.input'), 0)
      + coalesce(json_extract(record,'$.model[0].usage.cacheRead'), 0)
      + coalesce(json_extract(record,'$.model[0].usage.cacheWrite'), 0) ctx,
    case when json_extract(record,'$.kind') = 'pi.assistant' then
      (select group_concat(json_extract(v.value,'$.text'), '') from json_each(json_extract(record,'$.model[0].content')) v where json_extract(v.value,'$.type') = 'text') end txt,
    case when json_extract(record,'$.kind') = 'pi.assistant' then
      exists (select 1 from json_each(json_extract(record,'$.model[0].content')) v
        where json_extract(v.value,'$.type') = 'toolCall' and (
          json_extract(v.value,'$.name') in ('edit','write')
          or (json_extract(v.value,'$.name') = 'artifact' and json_extract(v.value,'$.arguments.action') in ('create','update','delete','tell','flag','room','move'))
          or (json_extract(v.value,'$.name') = 'todo' and (json_extract(v.value,'$.arguments.set') is not null or json_extract(v.value,'$.arguments.drop') is not null or json_extract(v.value,'$.arguments.items') is not null))
          or (json_extract(v.value,'$.name') = 'bash' and json_extract(v.value,'$.arguments.command') like '%git commit%')
          or (json_extract(v.value,'$.name') = 'codemode' and (
            json_extract(v.value,'$.arguments.code') like '%tools.edit(%'
            or json_extract(v.value,'$.arguments.code') like '%tools.write(%'
            or json_extract(v.value,'$.arguments.code') like '%git commit%'
            or json_extract(v.value,'$.arguments.code') like '%"tell"%'
            or json_extract(v.value,'$.arguments.code') like '%"update"%'
            or json_extract(v.value,'$.arguments.code') like '%"create"%'
            or json_extract(v.value,'$.arguments.code') like '%tools.memory(%write%'
            or json_extract(v.value,'$.arguments.code') like '%tools.todo(%set%'
          ))
        )) else 0 end did_work
  from l.entries where json_extract(record,'$.kind') in ('pi.assistant','pi.tool-result','log.user','log.third','log.event')
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) >= :from - 7 * 86400000
    and coalesce(json_extract(record,'$.model[0].timestamp'), json_extract(record,'$.data.at')) < :to),
ord as (
  select *,
    lag(kind) over (partition by c order by id) prev_kind,
    lag(stop_reason) over (partition by c order by id) prev_stop
  from raw),
ev as (
  select *,
    case when kind in ('log.user','log.third','log.event') and by_task is not null and (
      prev_kind = 'pi.tool-result'
      or (prev_kind = 'pi.assistant' and prev_stop = 'toolUse')
      or (kind = 'log.third' and (by_who = 'mail' or how_field in ('mail','steer') or steer_flag = 1))
    ) then 1 else 0 end is_steer,
    case
      when kind in ('log.user','log.third','log.event') and by_task is not null and (
        prev_kind = 'pi.tool-result'
        or (prev_kind = 'pi.assistant' and prev_stop = 'toolUse')
        or (kind = 'log.third' and (by_who = 'mail' or how_field in ('mail','steer') or steer_flag = 1))
      ) then null
      when kind = 'log.user' then 'max'
      when kind = 'log.event' then case when data_txt like '[event · daily round]%' then 'wake' else 'machine' end
      when kind = 'log.third' then case
        when by_who like 'Rexcel%' or by_who like 'Usage (flow)%' then 'machine'
        else 'talk' end end cause,
    case
      when kind in ('log.user','log.third','log.event') and by_task is not null and (
        prev_kind = 'pi.tool-result'
        or (prev_kind = 'pi.assistant' and prev_stop = 'toolUse')
        or (kind = 'log.third' and (by_who = 'mail' or how_field in ('mail','steer') or steer_flag = 1))
      ) then null
      when kind = 'log.user' then 'max'
      when kind = 'log.event' then case when data_txt like '[event · daily round]%' then 'wake' else 'machine' end
      when kind = 'log.third' then case
        when by_who like 'Rexcel%' or by_who like 'Usage (flow)%' then 'machine'
        when data_txt like 'Copy:%' then 'copy'
        when by_who = 'mail' then 'mail-sweep'
        when by_who = 'Something''s wrong' then 'external'
        else 'tell' end end source
  from ord),
t as (select *, max(case when cause is not null then id end) over (partition by c order by id) trig from ev),
calls as (select * from t where kind = 'pi.assistant' and cost is not null and at >= :from and at < :to),
turns as (
  select c, trig, min(id) first_id, max(id) last_id, min(at) at_ms, count(*) calls, sum(cost) usd, max(did_work) worked
  from calls group by c, trig)
select turns.trig e, turns.c thread,
  datetime(turns.at_ms/1000, 'unixepoch', 'localtime') at,
  date(turns.at_ms/1000, 'unixepoch', 'localtime') day,
  coalesce(e2.cause, 'machine') cause, coalesce(e2.source, 'machine') source,
  turns.calls, fc.ctx first_ctx, round(turns.usd, 4) usd,
  case when trim(coalesce(lc.txt, '')) = '·' then 1 else 0 end dot,
  turns.worked,
  case when trim(coalesce(lc.txt, '')) = '·' and turns.worked = 0 then 1 else 0 end quiet_waste
from turns left join ev e2 on e2.id = turns.trig left join calls fc on fc.id = turns.first_id left join calls lc on lc.id = turns.last_id
where (:thread is null or turns.c = :thread)
order by turns.at_ms;

-- bottleneck-balance: fleet-wide per-thread/organ concentration and attention load in the window: wake share,
-- third-person hub share, Copy: CC quiet waste, separate mid-turn steers (total, third-person, FYI, user) and total
-- interruptions (wakes + steers), quiet spend, average first-call context, and spend share. Rows: traffic-turns.
-- @name bottleneck-balance  @rows traffic-turns
with tt as (select * from (@traffic-turns)),
st as (
  select thread, count(*) mid_turn_steers,
    sum(cause = 'talk') third_steers,
    sum(source = 'tell-fyi' or msg_kind = 'fyi') fyi_steers,
    sum(cause = 'max') max_steers
  from (@mid-turn-steers) group by thread),
tot as (select count(*) all_turns, sum(cause = 'talk') all_third, sum(usd) all_usd from tt),
by_t as (
  select thread, count(*) turns, sum(cause = 'talk') third_turns,
    sum(source = 'copy') copy_turns,
    sum(case when source = 'copy' and dot = 1 then 1 else 0 end) copy_quiet,
    sum(case when source = 'copy' then usd else 0 end) copy_usd,
    sum(dot) quiet_turns,
    sum(case when dot = 1 then usd else 0 end) quiet_usd,
    sum(case when quiet_waste = 1 then usd else 0 end) quiet_waste_usd,
    round(avg(first_ctx)) avg_first_ctx,
    sum(usd) usd
  from tt group by thread),
threads as (select thread from by_t union select thread from st)
select th.thread,
  coalesce(b.turns, 0) turns,
  round(100.0 * coalesce(b.turns, 0) / nullif(tot.all_turns, 0), 1) wake_share_pct,
  coalesce(b.third_turns, 0) third_turns,
  round(100.0 * coalesce(b.third_turns, 0) / nullif(tot.all_third, 0), 1) third_share_pct,
  coalesce(st.mid_turn_steers, 0) mid_turn_steers,
  coalesce(st.third_steers, 0) third_steers,
  coalesce(st.fyi_steers, 0) fyi_steers,
  coalesce(st.max_steers, 0) max_steers,
  coalesce(b.turns, 0) + coalesce(st.mid_turn_steers, 0) total_interruptions,
  coalesce(b.copy_turns, 0) copy_turns,
  round(100.0 * coalesce(b.copy_quiet, 0) / nullif(b.copy_turns, 0), 0) copy_quiet_pct,
  round(coalesce(b.copy_usd, 0), 2) copy_usd,
  coalesce(b.quiet_turns, 0) quiet_turns,
  round(coalesce(b.quiet_usd, 0), 2) quiet_usd,
  round(coalesce(b.quiet_waste_usd, 0), 2) quiet_waste_usd,
  coalesce(b.avg_first_ctx, 0) avg_first_ctx,
  round(coalesce(b.usd, 0), 2) usd,
  round(100.0 * coalesce(b.usd, 0) / nullif(tot.all_usd, 0), 1) usd_share_pct
from threads th left join by_t b on b.thread = th.thread left join st on st.thread = th.thread, tot
order by third_turns desc, mid_turn_steers desc, usd desc;

-- bottleneck-history: daily fleet traffic and hub concentration trajectory in the window: total wakes/spend,
-- third-person share, separate mid-turn steers & total interruptions, Copy: CC wakes, quiet spend, and top third-person
-- hub each day. Rows: traffic-turns.
-- @name bottleneck-history  @rows traffic-turns
with tt as (select * from (@traffic-turns)),
st as (
  select day, count(*) mid_turn_steers,
    sum(cause = 'talk') third_steers,
    sum(source = 'tell-fyi' or msg_kind = 'fyi') fyi_steers
  from (@mid-turn-steers) group by day),
by_day_thread as (select day, thread, sum(cause = 'talk') third_turns from tt group by day, thread),
top_hub as (select day, thread, third_turns, row_number() over (partition by day order by third_turns desc, thread asc) rn
  from by_day_thread where third_turns > 0)
select tt.day, count(*) turns, round(sum(tt.usd), 2) usd,
  sum(tt.cause = 'talk') third_turns,
  round(sum(case when tt.cause = 'talk' then tt.usd else 0 end), 2) third_usd,
  round(100.0 * sum(tt.cause = 'talk') / nullif(count(*), 0), 1) third_share_pct,
  coalesce(st.mid_turn_steers, 0) mid_turn_steers,
  coalesce(st.third_steers, 0) third_steers,
  coalesce(st.fyi_steers, 0) fyi_steers,
  count(*) + coalesce(st.mid_turn_steers, 0) total_interruptions,
  sum(tt.source = 'copy') copy_turns,
  round(sum(case when tt.source = 'copy' then tt.usd else 0 end), 2) copy_usd,
  sum(tt.dot) quiet_turns,
  round(sum(case when tt.dot = 1 then tt.usd else 0 end), 2) quiet_usd,
  th.thread top_third_thread, coalesce(th.third_turns, 0) top_third_turns,
  round(100.0 * coalesce(th.third_turns, 0) / nullif(sum(tt.cause = 'talk'), 0), 1) top_third_share_pct
from tt left join top_hub th on th.day = tt.day and th.rn = 1 left join st on st.day = tt.day
group by tt.day order by tt.day;
