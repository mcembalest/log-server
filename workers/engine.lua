-- Rexcel engine: names cels by position and runs the sheet's program, the macros file.
--
-- A cel's address is its path in the sheet's split tree. The dot is the whole sheet, and
-- each split adds one digit further from the dot: a side-by-side split an x digit on the
-- left (left 0, right 1), a stacked split a y digit on the right (bottom 0, top 1). So
-- splitting 0.1 side by side gives 00.1 | 10.1, and the lower-left cel is "0.0".
-- Addresses are kept as block labels; Rex is the only store.
--
-- A formula is a line in rex.args.macros, and it is the cel's job:
--   ADDR = command     typed into cel ADDR's shell ("clear; command", reporting its status) once it is at a prompt.
--   ADDR = > message   typed into the agent in cel ADDR once it is idle; if the cel is at a shell
--                      prompt, the agent (rex.args.agent, default claude) is started there first.
--                      "> /clear | message" clears the agent first (not one the engine just started:
--                      that one is clear already). Only the agent's own program is ever typed into;
--                      a message no agent took within GIVEUP seconds fails, on screen and on its job.
--                      Idle means every status it reports is idle or done, or error while its status line doesn't
--                      say "esc to interrupt"; and nothing is typed until its input box is empty (Ctrl-U first).
--                      The engine starts an agent as "AGENT --model MODEL" (Code Mode on: mac_agent, below AGENT): the formula's own model when
--                      `rexcel set --model` gave one (its models record, for as long as the formula stays), else
--                      the contact card's Workers default (models["default"], default_model) else MODEL (sonnet). Whose agent (BRIEF-no-takeover): the engine records each agent it starts
--                      (launched, by block: its pid and job); any other program in a cel, an agent included, is
--                      The user's own, which `rexcel set` refuses to set a formula into unless --take (--replace
--                      alone doesn't). With `rexcel set --cwd DIR` (or --model M), an agent of the engine's own
--                      running elsewhere (or on another model: its argv's --model, none is Claude Code's
--                      default) is restarted in DIR on M ("/exit" once idle, then "cd DIR && AGENT"), with or
--                      without "/clear |"; the user's own is never exited, and gets the message as is. Either way
--                      its cwds record says where and on what it ran (a mismatch noted), for the job's record.
--                      What starts is decided once (agent_start) and fails closed: workers/contained for a
--                      contained formula, AGENT on the Mac only for one set --uncontained (the models record
--                      for that very formula), and otherwise nothing: "#AGENT … contained start not found",
--                      its job FAILED. A rename moves models and the other address-keyed records with it.
-- Either reruns when a cel it reads with "-b ADDR" settles, and runs once when it changes. While a cel it reads is
-- busy (working or blocked, its own formula not run yet or still being typed, a run begun there that hasn't settled, or
-- a message typed into it within BOOT seconds that it hasn't started working on, or an agent idle at its prompt with
-- background tasks still running (bg_busy), until its verdict has stood: settle_or_hold) it waits, and runs once that
-- cel settles: a checker set beside its builder checks finished work. Only a run there is a settle: a turn the engine
-- didn't begin, on a cel whose verdict stood with shells open, is their news and reruns nothing.
-- The waits records say which formulas wait and on what, for the job's record (events.mjs). A shell formula whose cel runs
-- an agent waits for a shell (on "a shell"). A formula that depends on itself never runs: #CYCLE, shown once per
-- change (typed at a shell, never into an agent), and in the cycles records either way.
-- A formula for an address that doesn't exist grows the sheet: the cel one split away (drop the
-- leftmost x digit or the rightmost y digit) is split, the new cel on the side its digit says.
-- Removing the formula of a cel that was grown closes it once idle (its grown record,
-- by block id). Cels that weren't grown and the macro bar are never closed.
--
--   rex do engine.lua --args '{"macros": "..."}'              run until stopped
--   rex do engine.lua --args '{"macros": "...", "run": "0.0"}' run one formula now
local TERM = "com.superlogical.terminal"
local SHELL = "com.superlogical.terminal.shell"
local ADDR = "[01]*%.[01]*"
local path = rex.args.macros
-- Worker cels only: Claude Code rings the terminal bell on a permission prompt and when it waits for input (checked
-- 14 Nov, 2.1.325), which Rex reports as terminal.bell: events.mjs's catch-all for blocked, when no PermissionRequest
-- hook said so first. The user's own terminals keep their own setting (~/.claude/settings.json is never touched).
-- promptSuggestionEnabled false hides the grey suggested next prompt in the input box (https://code.claude.com/docs/en/settings-reference#promptsuggestionenabled); the box is
-- read with its styles anyway (bottom()), since the user's own sessions show suggestions.
-- BRIEF-hooks-phase1: the same object carries Claude Code hooks (workers/hooks.mjs): each of HOOK_EVENTS
-- appends its stdin payload plus _ts (ms) as one line to $REXCEL_HOME/hooks/<REX_BLOCK>.jsonl (REX_BLOCK: Rex's id of the
-- cel, in every cel's environment), which events.mjs reads onto the job's record and decides on (background work,
-- blocked: hooks.mjs turnOf), telling this engine of background work in its background records (bg_busy). Records: see Records, below.
-- The command is tiny and fails silent (exit 0 always, 5 s timeout, stderr dropped, nothing on stdout, which Claude Code
-- would read); it needs only sh, mkdir and jq. A home path that isn't plain ([%w/._-]) gets no hooks rather than quoting.
local HOOK_EVENTS = { "SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "PermissionRequest", "Notification", "SessionEnd" }
local function hook_settings(cmd) -- cmd: no ' or \ (it sits in a single-quoted shell word); " is escaped here
  local esc, parts = cmd:gsub('"', '\\"'), {}
  for _, e in ipairs(HOOK_EVENTS) do
    parts[#parts + 1] = '"' .. e .. '":[{"hooks":[{"type":"command","command":"' .. esc .. '","timeout":5}]}]'
  end
  return ',"hooks":{' .. table.concat(parts, ",") .. "}"
end
local hooks_dir = path and path:gsub("[^/]*$", "") .. "hooks"
local HOOKS = (hooks_dir and hooks_dir:match("^/[%w/%._%-]+$")) and hook_settings(
  "case $REX_BLOCK in block:*/*) ;; block:?*) mkdir -p " .. hooks_dir .. ' && jq -c "._ts=(now*1000|floor)" >> "' ..
  hooks_dir .. '/$REX_BLOCK.jsonl";; esac 2>/dev/null; exit 0') or ""
-- The worker settings JSON (BRIEF-agent-settings-file, 30 Nov) goes in a file beside the hooks dir,
-- <hooks_dir>/../agent-settings.json (the macros file's folder: ~/.rexcel or ~/.log), written at load (a temporary file, then a rename), and
-- AGENT passes its path: the engine types "clear; cd '<cwd>' && CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 AGENT --model M" into
-- a cel's shell, and the tty cuts a typed line at 1024 bytes (macOS MAX_CANON; it kept 1022): with the JSON inline (~2000
-- bytes) a worktree cwd passed that, claude got cut JSON and exited (#AGENT "the agent exited before taking its
-- message"). The typed start line must stay well under 1024 bytes (MAX_CANON): today's worst case, cwd
-- ~/.rexcel/worktrees/reordering-20261130-102253-.0011 on opus, the file at
-- ~/.rexcel/agent-settings.json, is 244 bytes (2252 with the JSON inline). A path that isn't plain (^/[%w/%._%-]+$, as hooks_dir) or a failed write keeps the JSON inline, said on stderr. A stand-in (rex.args.agent) is as given.
-- One top-level local only (AGENT): the main chunk is at Lua's 200-local limit, so the settings helpers live in a block.
local AGENT = rex.args.agent
if not AGENT then
  local SETTINGS_JSON = '{"preferredNotifChannel":"terminal_bell","promptSuggestionEnabled":false' .. HOOKS .. "}"
  local function settings_file()
    local file = path and path:gsub("[^/]*$", "") .. "agent-settings.json"
    if not (file and file:match("^/[%w/%._%-]+$")) then return nil, "its path " .. tostring(file) .. " isn't plain" end
    local f, err = io.open(file .. ".tmp", "w")
    if not f then return nil, tostring(err) end
    local ok, werr = f:write(SETTINGS_JSON)
    f:close()
    if not ok then os.remove(file .. ".tmp"); return nil, tostring(werr) end
    local moved, rerr = os.rename(file .. ".tmp", file)
    if not moved then os.remove(file .. ".tmp"); return nil, tostring(rerr) end
    return file
  end
  local SETTINGS_FILE
  if not rex.args.agent then
    local why
    SETTINGS_FILE, why = settings_file()
    if not SETTINGS_FILE then io.stderr:write("engine: agent settings file not written (" .. why .. "); passing the settings inline\n") end
  end
  AGENT = "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --settings " .. (SETTINGS_FILE or ("'" .. SETTINGS_JSON .. "'"))
end
-- Code Mode (BRIEF-codemode-default): a Mac agent starts with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 in front
-- of AGENT, but only when ~/.claude.json says codeModeCaveatsAcceptedV1: true, read at each start (a reset or another
-- account can clear it). Without it Claude Code shows a consent dialog at start, which a formula's message would answer
-- ("No, start without it" is preselected), so then the agent starts without the var and stderr says why. The engine
-- never writes ~/.claude.json (the user accepts the dialog once, in a session of their own). A stand-in (rex.args.agent) is
-- started as given. Contained agents get the var and the keys from workers/contained and container/entry.sh.
-- CODEMODE-BEGIN (the unit test loads from here to CODEMODE-END)
local CODE_MODE = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1"
local function code_mode_accepted()
  local file = (os.getenv("HOME") or "") .. "/.claude.json"
  local f = io.open(file)
  if not f then return false, file .. " couldn't be read" end
  local s = f:read("*a")
  f:close()
  local ok, t = pcall(rex.json.decode, s or "")
  if not ok or type(t) ~= "table" then return false, file .. " isn't a JSON object" end
  if t.codeModeCaveatsAcceptedV1 ~= true then return false, file .. " hasn't codeModeCaveatsAcceptedV1: true" end
  return true
end
local function mac_agent()
  if rex.args.agent then return AGENT end
  local ok, why = code_mode_accepted()
  if ok then return CODE_MODE .. " " .. AGENT end
  io.stderr:write("engine: Code Mode skipped for this agent start (" .. why .. "): started without " .. CODE_MODE .. "\n")
  return AGENT
end
-- CODEMODE-END
-- The model a worker agent starts on unless its formula asks for another (`rexcel set --model`): Sonnet (the waste audit,
-- analysis/waste-audit/REPORT.md §1). Passed as AGENT's --model, never through ~/.claude/settings.json or
-- /model, which would change the user's own sessions too.
local MODEL = rex.args.model or "sonnet"
local BOOT = tonumber(rex.args.boot) or 8 -- seconds an agent that reports no status gets to start
local GIVEUP = tonumber(rex.args.giveup) or 60 -- seconds a message formula may wait for its agent to be in front
local addr_of, block_of = {}, {} -- block_id -> address, address -> block_id

local function is_addr(s) return s ~= nil and s:match("^" .. ADDR .. "$") ~= nil end

-- Macros ---------------------------------------------------------------------

local function read_file()
  local f = io.open(path)
  if not f then return "" end
  local s = f:read("*a")
  f:close()
  return s
end

-- Rex's Lua crashes on gmatch and on gsub with a function inside timers, so these
-- helpers scan with find.
local function lines(s)
  local t, i = {}, 1
  while i <= #s do
    local j = s:find("\n", i, true) or #s + 1
    t[#t + 1] = s:sub(i, j - 1)
    i = j + 1
  end
  return t
end

local function parse(text)
  local m = {}
  for _, line in ipairs(lines(text)) do
    local t, cmd = line:match("^%s*(" .. ADDR .. ")%s*=%s*(.-)%s*$")
    if t and cmd ~= "" then m[t] = cmd end
  end
  return m
end

-- "-b ADDR" only as a word of its own: a file name like BRIEF-x-b.md is not a reference to cel ".".
local function refs(cmd)
  local r = {}
  local i = 1
  cmd = " " .. cmd
  while true do
    local _, e, a = cmd:find("%s%-b[%s=]*(" .. ADDR .. ")", i)
    if not e then break end
    r[a] = true
    i = e + 1
  end
  return r
end

-- The briefs a formula names: every *.md in it, by file name (a set; empty if none).
local function briefs_of(cmd)
  local out, i = {}, 1
  while cmd do
    local s, e = cmd:find("[%w_%./~%-]+%.md", i)
    if not s then break end
    local p = cmd:sub(s, e)
    out[p:match("([^/]+)$") or p] = true
    i = e + 1
  end
  return out
end

-- A formula's "-b ADDR" references renamed (renames: old address -> new), all at once. The engine files that keep a
-- formula's text (models, dirs' taken wants, resend, ...) are renamed with it (rename_files, below).
local function rename_refs(line, renames)
  local parts, i = {}, 1
  while true do
    local s, e, flag, a = line:find("(%s%-b[%s=]*)(" .. ADDR .. ")", i)
    if not s then break end
    parts[#parts + 1] = line:sub(i, s - 1) .. flag .. (renames[a] or a)
    i = e + 1
  end
  parts[#parts + 1] = line:sub(i)
  return table.concat(parts)
end

-- Rename every address in the file at once, so swaps don't chain. Written whole (a temporary file, then a rename), so
-- a reader in another process (events.mjs, rexcel) never sees it half written. source: the file's text as the caller
-- read it (default: read now). Returns the text written, so relabel can take exactly that as loaded, never a re-read.
local function rewrite(renames, source)
  local out = {}
  for _, line in ipairs(lines(source or read_file())) do
    local pre, t, rest = line:match("^(%s*)(" .. ADDR .. ")(%s*=.*)$")
    if t then line = pre .. (renames[t] or t) .. rest end
    out[#out + 1] = rename_refs(line, renames)
  end
  local f = assert(io.open(path .. ".tmp", "w"))
  while out[#out] == "" do out[#out] = nil end
  local written = table.concat(out, "\n") .. "\n"
  f:write(written)
  f:close()
  os.rename(path .. ".tmp", path)
  return written
end

local macros, cyclic = {}, {}
local gone -- gone(t, a, how, formula): formula t reads cel a, which exists nowhere (defined with cycle, below)
local cycled = {} -- address -> the cyclic formula whose #CYCLE was shown (once per formula change)
local text = nil -- the file as last loaded
local pending = {} -- address -> true: a formula waiting for its cel (to exist, or to be ready)

local function load(text)
  macros, cyclic = parse(text), {}
  local state = {}
  local function visit(t)
    if state[t] == "open" then return true end
    if state[t] then return false end
    state[t] = "open"
    for a in pairs(refs(macros[t])) do
      if macros[a] and visit(a) then cyclic[t] = true end
    end
    state[t] = "done"
    return cyclic[t] or false
  end
  for t in pairs(macros) do visit(t) end
end

-- Whether formula t follows cel a, which it reads: a checker (a message formula that names a brief) doesn't follow a cel
-- whose formula names only other briefs (it took another job), so it neither waits on it nor reruns when it settles.
-- A formula there that names no brief (a follow-up to its builder: "the checker FAILED you, fix ...") or one brief the
-- checker names too, or no formula at all, is followed. 14 Nov: comparing only each formula's first *.md left the
-- PLAN-check ("verify ~/.rexcel/replan/PLAN.md ... BRIEF-replan.md") never waiting on or rerunning after its builder
-- (BRIEF-replan.md), and the explainers checker ignoring its builder's follow-up, which named no brief.
local function follows(t, a)
  local cmd = macros[t]
  if not cmd or cmd:sub(1, 1) ~= ">" then return true end
  local mine = briefs_of(cmd)
  if next(mine) == nil then return true end
  local theirs = briefs_of(macros[a])
  if next(theirs) == nil then return true end
  for b in pairs(theirs) do
    if mine[b] then return true end
  end
  return false
end

-- Addresses ------------------------------------------------------------------

local function walk(node, x, y, out)
  if node.block_id then
    out[node.block_id] = x .. "." .. y
  elseif node.split or node.direction then
    local s = node.split or node
    if s.direction == "horizontal" then
      walk(s.before, "0" .. x, y, out); walk(s.after, "1" .. x, y, out)
    else
      walk(s.before, x, y .. "1", out); walk(s.after, x, y .. "0", out)
    end
  end
end

-- The sheet is the tiled layout minus the macro bar. Also returns each sheet's root and
-- the split that holds it beside the macro bar, if any.
local function scan()
  local labels, cels, sheets = {}, {}, {}
  for _, b in ipairs(rex.session.list_blocks{}.blocks) do labels[b.block_id] = b.label end
  for _, w in ipairs(rex.session.view{}.windows) do
    for _, l in ipairs(w.layers) do
      local root, bar = l.kind == "tiled" and l.layout, nil
      if root and root.split then
        local s = root.split
        if labels[s.before.block_id] == "macro" then root, bar = s.after, s
        elseif labels[s.after.block_id] == "macro" then root, bar = s.before, s end
      end
      if root and labels[root.block_id] ~= "macro" then
        walk(root, "", "", cels)
        sheets[#sheets + 1] = { root = root, bar = bar }
      end
    end
  end
  return labels, cels, sheets
end

-- Halving --------------------------------------------------------------------
-- Every split in the sheet halves its parent. Rex rebalances the whole layout when a
-- block is created or closed, so after each such change the sheet's splits go back to
-- 0.5 and the macro bar to the size it had before. Resizes in between are left alone.

local function leaf(node)
  while node.split do node = node.split.before end
  return node.block_id
end

local function resize(s, ratio)
  if math.abs(s.ratio - ratio) < 1e-6 then return end
  rex.session.resize_pane{ direction = s.direction, ratio = ratio,
    before_block_id = leaf(s.before), after_block_id = leaf(s.after) }
end

local function halve(node)
  if not node.split then return end
  resize(node.split, 0.5)
  halve(node.split.before); halve(node.split.after)
end

local shape, bar_ratio -- the sheet's blocks, and the macro bar's ratio, as last seen

local function rebalance(cels, sheets)
  local ids = {}
  for id in pairs(cels) do ids[#ids + 1] = id end
  table.sort(ids)
  local now = table.concat(ids, " ")
  local changed = shape ~= nil and now ~= shape
  shape = now
  for _, sheet in ipairs(sheets) do
    if changed then
      halve(sheet.root)
      if sheet.bar and bar_ratio then resize(sheet.bar, bar_ratio) end
    elseif sheet.bar then
      bar_ratio = sheet.bar.ratio
    end
  end
end

local home = path:gsub("[^/]*$", "")

-- Records (BRIEF-one-record-engine) ------------------------------------------
-- What the engine keeps and what others tell it are log_state records in log.sqlite (state.mjs), like everything Log
-- writes; no side files. Lua in Rex can't open sqlite, so the engine runs /usr/bin/sqlite3: one long-lived process it
-- asks each second (never a process per tick), and a short one (rex.exec) only for rare reads and its own writes.
--   The engine's own (OWN), kept in memory, read once at start and written whole on each change:
--     grown (block_id -> { addr, at }), agents (undelivered), waits, cycles, gone, cwds (address -> entry), launched
--     (block_id -> { pid, addr, job, at }: the agent the engine started in that cel, BRIEF-no-takeover; rexcel set reads it)
--   Others' it reads each second (POLLED): background and settled (events.mjs; block_id -> entry), resend (jobs.mjs).
--   models (rexcel set, which writes it before the formula): read at once, once per formula (model_entry).
--   Others' it takes (reads and deletes, at once) when it uses them: dirs (rexcel set: address -> folder) and
--     stopped (rexcel stop: block_id -> ms).
local DB = home .. "log.sqlite"
local SQLITE3 = "/usr/bin/sqlite3" -- by path: not whatever sqlite3 the Rex server's PATH finds first
local SCHEMA = "CREATE TABLE IF NOT EXISTS log_state (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, " ..
  "at INTEGER NOT NULL, PRIMARY KEY (store, key));\n"
local OWN = { "grown", "agents", "waits", "cycles", "gone", "cwds", "launched" }
local POLLED = { "background", "settled", "resend" }
local function sq(s) return "'" .. (tostring(s):gsub("'", "''")) .. "'" end
local function decode(v)
  local ok, t = pcall(rex.json.decode, v)
  if ok then return t end
end
-- One sqlite3 for script; the rows it printed (-json: a list of tables, {} for none), or nil and why. At most one
-- statement in script may print rows.
local function sql(script)
  local ok, r = pcall(rex.exec, { SQLITE3, "-bail", "-json", "-cmd", ".timeout 3000", DB },
    { stdin = SCHEMA .. script, timeout = 15 })
  if not ok or type(r) ~= "table" then return nil, tostring(r) end
  if not r.ok then return nil, ((r.stderr or ""):gsub("%s+$", "")) end
  if (r.stdout or ""):find("^%s*$") then return {} end
  local rows = decode(r.stdout)
  if type(rows) ~= "table" then return nil, "unreadable reply" end
  return rows
end
-- rows of (store, key, value) -> store -> key -> decoded value
local function by_store(rows)
  local out = {}
  for _, r in ipairs(rows) do
    if type(r) == "table" and type(r.store) == "string" and type(r.key) == "string" and type(r.value) == "string" then
      local v = decode(r.value)
      if v ~= nil then
        out[r.store] = out[r.store] or {}
        out[r.store][r.key] = v
      end
    end
  end
  return out
end
local function in_list(names)
  local q = {}
  for i, n in ipairs(names) do q[i] = sq(n) end
  return "(" .. table.concat(q, ", ") .. ")"
end
-- The stores named, each key -> value ({} for an empty one), or nil (said on stderr) if log.sqlite couldn't be read.
local function read_stores(names)
  local rows, err = sql("SELECT store, key, value FROM log_state WHERE store IN " .. in_list(names) .. ";")
  if not rows then
    io.stderr:write("engine: records not read (" .. tostring(err) .. ")\n")
    return nil
  end
  local out = by_store(rows)
  for _, n in ipairs(names) do out[n] = out[n] or {} end
  return out
end
local function insert(store, key, value, at)
  return "INSERT OR REPLACE INTO log_state (store, key, value, at) VALUES (" .. sq(store) .. ", " .. sq(key) .. ", " ..
    sq(rex.json.encode(value)) .. ", " .. string.format("%d", at) .. ");\n"
end
local wgen = 0 -- bumped by each engine write to a POLLED store: a reply asked for before it is stale
-- Stores written whole, as one transaction: store -> key -> value (a store left out is untouched).
local function write_stores(stores)
  local s, at = { "BEGIN IMMEDIATE;\n" }, os.time() * 1000
  for name, t in pairs(stores) do
    s[#s + 1] = "DELETE FROM log_state WHERE store = " .. sq(name) .. ";\n"
    for k, v in pairs(t) do s[#s + 1] = insert(name, k, v, at) end
    for _, p in ipairs(POLLED) do if p == name then wgen = wgen + 1 end end
  end
  s[#s + 1] = "COMMIT;\n"
  local rows, err = sql(table.concat(s))
  return rows ~= nil, err
end
-- The engine's own stores, as last written (OWN), and others' as last read (POLLED).
local mine, theirs = {}, {}
-- An own store whose write failed (log.sqlite locked past its timeout): right in memory, stale in the record. It is
-- written again whole at each tick and by its next save, till it lands; said once each way, per store.
local unsaved = {}
local function save(name, t)
  if t then mine[name] = t end
  local ok, err = write_stores({ [name] = mine[name] })
  if ok then
    if unsaved[name] then io.stderr:write("engine: " .. name .. " record written\n"); unsaved[name] = nil end
  elseif not unsaved[name] then
    io.stderr:write("engine: " .. name .. " record not written (" .. tostring(err) .. "); trying again each second\n")
    unsaved[name] = true
  end
end
-- A record of another's, read and deleted at once (dirs, stopped): value, true; nil, true if there is none; and nil,
-- false if log.sqlite couldn't be asked (locked past its timeout): the caller can't tell "none" from that, so it doesn't
-- go on as if none were there, but tries again on a later pass (said once per store and key until it works).
local take_failed = {}
local function take(store, key)
  local rows, err = sql("DELETE FROM log_state WHERE store = " .. sq(store) .. " AND key = " .. sq(key) .. " RETURNING value;")
  local k = store .. " " .. key
  if not rows then
    if not take_failed[k] then
      io.stderr:write("engine: " .. store .. " record " .. key .. " not read (" .. tostring(err) .. "); trying again\n")
      take_failed[k] = true
    end
    return nil, false
  end
  if take_failed[k] then io.stderr:write("engine: " .. store .. " record " .. key .. " read\n"); take_failed[k] = nil end
  local r = rows[1]
  if type(r) == "table" and type(r.value) == "string" then return decode(r.value), true end
  return nil, true
end
-- A POLLED record deleted (a resend taken). Whether it was: one that wasn't is still there for the next poll.
local function drop_record(store, key)
  if theirs[store] then theirs[store][key] = nil end
  wgen = wgen + 1
  local rows, err = sql("DELETE FROM log_state WHERE store = " .. sq(store) .. " AND key = " .. sq(key) .. ";")
  if not rows then io.stderr:write("engine: " .. store .. " record " .. key .. " not deleted (" .. tostring(err) .. ")\n") end
  return rows ~= nil
end
-- A store that isn't there yet (a first run) reads as {}. A log.sqlite that can't be read is asked again for
-- READ_WAIT s, then the engine stops: it never runs on an empty stand-in, whose first save would write over the record.
do
  local all
  local READ_WAIT, since = 30, os.time()
  repeat
    all = read_stores({ "grown", "agents", "waits", "cycles", "gone", "cwds", "launched", "background", "settled", "resend" })
    if not all and os.time() - since < READ_WAIT then pcall(rex.exec, { "sleep", "2" }) end
  until all or os.time() - since >= READ_WAIT
  if not all then
    io.stderr:write("engine: records in " .. DB .. " unreadable for " .. READ_WAIT .. " s; not started (an empty start would write over them)\n")
    error("engine: records unreadable", 0)
  end
  for _, n in ipairs(OWN) do mine[n] = all[n] or {} end
  for _, n in ipairs(POLLED) do theirs[n] = all[n] or {} end
end

-- The second's question: one long-lived sqlite3 (rex.exec.start, kept while the engine runs; its stdin open), asked for
-- the POLLED stores at each tick, its answer read as it comes (a list ending in a "~eoq" row, which sorts last).
-- A reply asked for before an engine write to those stores is dropped (wgen); one that takes 10 s, or a reader that
-- died, is replaced. Until a reply comes, the last one stands.
local POLL = "SELECT store, key, value FROM log_state WHERE store IN " .. in_list(POLLED) ..
  " UNION ALL SELECT '~eoq', '', '' ORDER BY 1, 2;\n"
local EOQ = '{"store":"~eoq","key":"","value":""}]'
local reader = { buf = "" } -- h: the sqlite3; asked: when (os.time) the question went, unanswered; gen: wgen then
local function answered(d)
  reader.buf = reader.buf .. d
  local s, e = reader.buf:find(EOQ, 1, true)
  if not s then return end
  local body = reader.buf:sub(1, e)
  reader.buf = reader.buf:sub(e + 1)
  local gen = reader.gen
  reader.asked = nil
  if gen ~= wgen then return end
  local rows = decode(body)
  if type(rows) ~= "table" then return end
  local all = by_store(rows)
  for _, n in ipairs(POLLED) do theirs[n] = all[n] or {} end
end
local function ask()
  if reader.h and (not reader.h:running() or (reader.asked and os.time() - reader.asked > 10)) then
    pcall(function() reader.h:kill() end)
    reader.h = nil
  end
  if not reader.h then
    reader.buf, reader.asked = "", nil
    local ok, h = pcall(rex.exec.start, { SQLITE3, "-json", "-cmd", ".timeout 1000", DB }, { stdin = true, detach = true,
      stdout = answered, stderr = function(d) io.stderr:write("engine: records reader: " .. d) end })
    if not ok or not h then
      io.stderr:write("engine: records reader not started (" .. tostring(h) .. ")\n")
      return
    end
    reader.h = h
  end
  if reader.asked then return end
  reader.asked, reader.gen = os.time(), wgen
  if not reader.h:write(POLL) then reader.asked = nil end
end

-- Grown cels -----------------------------------------------------------------
-- grown: block_id -> { addr, at } for cels a formula created. dirs: address -> folder a cel about to be grown opens in
-- (written by `rexcel set --cwd`), taken once.

-- After each load: a formula no longer cyclic (or changed) is shown again if it becomes cyclic, and leaves "cycles".
local function prune_cycles()
  for t, f in pairs(cycled) do
    if not cyclic[t] or macros[t] ~= f then cycled[t] = nil end
  end
  local all, gone = mine.cycles, false
  for t, e in pairs(all) do
    if not (cyclic[t] and type(e) == "table" and e.formula == macros[t]) then all[t] = nil; gone = true end
  end
  if gone then save("cycles") end
end
local grown = mine.grown
-- address -> { formula, dir }: the folder `rexcel set --cwd` gave a formula (taken from "dirs" once), so its agent
-- can be checked against it every time, not only when the engine starts one.
local wants = {}

-- Renames and the engine's records (BRIEF-contain-closed, 24 Nov): models, dirs and the rest are keyed by address,
-- and most keep their formula's text, which every lookup compares with the live formula (model_want, agent_start, want_of,
-- keep, resends, cwds for the job watcher). A split that renamed a checker's builder rewrote "-b ADDR" in the macros
-- file but not there, so the checker's contained start no longer matched and it started AGENT on the Mac, on Sonnet.
-- So a rename moves each entry to its cel's new address and renames the -b references in its formula the same way as
-- the macros file (rewrite: all at once, so swaps don't chain), all written in one transaction. Others' stores are read
-- afresh for it (under the macros lock, so no set is between), never the second's copy. A renamed entry wins its new
-- address over an entry left there by a cel that is gone. Lookups still compare text exactly: anything that doesn't
-- match after this (a rename while the engine was down, a set racing a rename) fails closed (agent_start).
local RENAMED_THEIRS = { "models", "dirs", "resend" }
local RENAMED_MINE = { "cwds", "cycles", "gone" }
local looked = {} -- address -> { formula, entry }: the models record read for that formula (model_entry)
local on_rename = {} -- functions(renames) that move state declared further down (undelivered)
local function rename_entries(all, renames)
  local out, any = {}, false
  for a, e in pairs(all) do
    if not renames[a] then out[a] = e end
  end
  for a, e in pairs(all) do
    if renames[a] then out[renames[a]], any = e, true end
  end
  for _, e in pairs(out) do
    if type(e) == "table" and type(e.formula) == "string" then
      local f = rename_refs(e.formula, renames)
      if f ~= e.formula then e.formula, any = f, true end
    end
  end
  return out, any
end
local function rename_files(renames)
  local out = {}
  local now = read_stores(RENAMED_THEIRS)
  if not now then io.stderr:write("engine: models, dirs and resend not renamed: a lookup there fails closed\n") end
  for _, name in ipairs(now and RENAMED_THEIRS or {}) do
    local all, any = rename_entries(now[name], renames)
    if any then out[name] = all; if theirs[name] then theirs[name] = all end end
  end
  for _, name in ipairs(RENAMED_MINE) do
    local all, any = rename_entries(mine[name], renames)
    if any then mine[name], out[name] = all, all end
  end
  if next(out) then
    local ok, err = write_stores(out)
    if not ok then
      io.stderr:write("engine: renamed records not written (" .. tostring(err) .. ")\n")
      for _, name in ipairs(RENAMED_MINE) do
        if out[name] and not unsaved[name] then
          io.stderr:write("engine: " .. name .. " record not written; trying again each second\n")
          unsaved[name] = true
        end
      end
    end
  end
  looked = {}
  wants = rename_entries(wants, renames)
  for _, fn in ipairs(on_rename) do fn(renames) end
end

-- The macros lock (BRIEF-engine-tla-relabel-macros): $HOME/.macros.lock, a directory, the same one rexcel's set and rm
-- take (rexcel with_macros_lock), so relabel's rewrite + rename_files and a set's dirs + models + macros writes
-- never interleave (a set between them split models and macros across addresses, and agent_start failed closed).
-- mkdir is atomic; its "at" file says when it was taken. The engine waits at most LOCK_WAIT seconds, never blocking a
-- tick for long: past that it writes best-effort, with a warning (relabel still never takes a line it didn't write as
-- loaded, below). A lock held 30 s or more is stale (its holder died) and renamed aside, then removed (os.rename is
-- atomic: of two that see it stale only one moves it; a lock retaken meanwhile is put back).
local LOCK = home .. ".macros.lock"
local LOCK_WAIT = 2
local function sh_ok(script, ...)
  local ok, out = pcall(rex.exec, { "sh", "-c", script, "sh", ... })
  return ok and type(out) == "table" and type(out.stdout) == "string" and out.stdout:match("^ok") ~= nil
end
local function lock_at()
  local f = io.open(LOCK .. "/at")
  if not f then return nil end
  local s = f:read("*a")
  f:close()
  return tonumber(s and s:match("%d+"))
end
local function take_lock()
  local start = os.time()
  while true do
    if sh_ok('mkdir "$1" 2>/dev/null && date +%s > "$1/at" && echo ok', LOCK) then return true end
    local at = lock_at()
    if at and os.time() - at >= 30 then
      local aside = LOCK .. ".stale.engine." .. tostring(os.time())
      if os.rename(LOCK, aside) then
        local f = io.open(aside .. "/at")
        local moved = f and tonumber((f:read("*a") or ""):match("%d+"))
        if f then f:close() end
        if moved ~= at then
          pcall(os.rename, aside, LOCK) -- not the lock judged stale: given back
        else
          io.stderr:write("engine: broke a stale macros lock (" .. LOCK .. ")\n")
          pcall(rex.exec, { "rm", "-rf", aside })
        end
      end
    elseif os.time() - start >= LOCK_WAIT then
      return false
    else
      pcall(rex.exec, { "sleep", "0.05" })
    end
  end
end
-- fn() run holding the lock (or without it, best-effort, once LOCK_WAIT has passed); the lock is let go even if fn fails.
local function with_macros_lock(fn)
  local held = take_lock()
  if not held then
    io.stderr:write("engine: the macros lock (" .. LOCK .. ") stayed taken " .. LOCK_WAIT .. " s; renaming without it\n")
  end
  local ok, err = pcall(fn)
  if held then pcall(rex.exec, { "rm", "-rf", LOCK }) end
  if not ok then error(err, 0) end
end

local function relabel()
  local labels, cels, sheets = scan()
  -- The resizes raise session_view_changed again, which finds the same blocks and only
  -- remembers the macro bar's restored ratio.
  rebalance(cels, sheets)
  -- Cels whose block is gone from the session (closed): a formula reading one has nothing to wait for. Found before the
  -- rewrite, since another cel may take the closed one's address and a "-b" left as it is would read that one instead.
  local closed, lost = {}, {}
  for id, old in pairs(addr_of) do
    if not cels[id] and not labels[id] then closed[old] = true end
  end
  if next(closed) then
    for t, cmd in pairs(macros) do
      for a in pairs(refs(cmd)) do
        if closed[a] and a ~= t then lost[t] = a end
      end
    end
  end
  local renames, any = {}, false
  for id, a in pairs(cels) do
    local old = addr_of[id]
    if old and old ~= a then renames[old] = a; any = true end
    if labels[id] ~= a then rex.session.set_block_label{ block_id = id, label = a } end
  end
  for id, l in pairs(labels) do
    if not cels[id] and is_addr(l) then rex.session.set_block_label{ block_id = id, label = "" } end
  end
  addr_of, block_of = cels, {}
  for id, a in pairs(cels) do block_of[a] = id end
  local pruned = false
  for id in pairs(grown) do
    if not labels[id] then grown[id] = nil; pruned = true end
  end
  if pruned then save("grown") end
  if any then
    -- A rename is not an edit: if the file was loaded, load it renamed, so nothing reruns. The file is read once (cur),
    -- under the macros lock, and what's loaded is exactly what rewrite made of cur (written), never the file re-read
    -- after rename_files: a formula set in between would be taken as loaded without ever running, queued forever
    -- (BRIEF-engine-tla-relabel-macros). A write after cur leaves the file ~= text, so the next tick runs it.
    local synced, written
    with_macros_lock(function()
      local cur = read_file()
      synced = text ~= nil and cur == text
      written = rewrite(renames, cur)
      rename_files(renames)
    end)
    if synced then text = written; load(text) end
    local moved = {}
    for a in pairs(pending) do moved[renames[a] or a] = true end
    pending = moved
    moved = {} -- a renamed cyclic formula was shown already: not again
    for a in pairs(cycled) do
      local b = renames[a] or a
      if cyclic[b] then moved[b] = macros[b] end
    end
    cycled = moved
    prune_cycles()
  end
  if next(lost) then
    local now = parse(read_file())
    for t, a in pairs(lost) do
      local b = renames[t] or t
      if now[b] then gone(b, a, "closed", now[b]) end
    end
  end
end

-- One split from an existing cel: drop the leftmost x digit (a side-by-side split, the new cel
-- left for 0, right for 1) or the rightmost y digit (stacked: top for 1, bottom for 0).
local function parent_of(t)
  local x, y = t:match("^([01]*)%.([01]*)$")
  if #x > 0 and block_of[x:sub(2) .. "." .. y] then
    return block_of[x:sub(2) .. "." .. y], "horizontal", x:sub(1, 1) == "0" and "before" or "after"
  end
  if #y > 0 and block_of[x .. "." .. y:sub(1, -2)] then
    return block_of[x .. "." .. y:sub(1, -2)], "vertical", y:sub(-1) == "1" and "before" or "after"
  end
end

-- The cels split from cel a (the ones whose addresses extend its own: x digits added on the left, y on the right).
local function descendants(a)
  local x, y = a:match("^([01]*)%.([01]*)$")
  local out = {}
  if not x then return out end
  for b in pairs(block_of) do
    local bx, by = b:match("^([01]*)%.([01]*)$")
    if bx and b ~= a and #bx >= #x and #by >= #y and bx:sub(#bx - #x + 1) == x and by:sub(1, #y) == y then out[#out + 1] = b end
  end
  table.sort(out)
  return out
end

local tried = {} -- address -> when a grow was last tried
local function grow(t)
  if tried[t] and os.time() - tried[t] < 5 then return end
  tried[t] = os.time()
  local parent, direction, side = parent_of(t)
  if not parent then
    local now = descendants(t)
    if #now > 0 then
      io.stderr:write("engine: cel(" .. t .. ") was split into " .. table.concat(now, ", ") .. "; set one of those\n")
    else
      io.stderr:write("engine: cel(" .. t .. ") is more than one split from any cel\n")
    end
    return
  end
  local cwd, read = take("dirs", t)
  if not read then return end -- its folder unknown: not grown in the wrong one; tried again in 5 s (tried)
  if type(cwd) ~= "string" then cwd = nil end
  if cwd then wants[t] = { formula = macros[t], dir = cwd } end
  if not cwd then
    local p = rex.block.call(TERM, "process", { block_id = parent })
    cwd = p and p.foreground and p.foreground.cwd
  end
  local ok, r = pcall(rex.session.new_split, { anchor_id = parent, direction = direction, side = side,
    layout = { block = { flavor = SHELL, options = { cwd = cwd } } } })
  local id = ok and r and r.block_ids and r.block_ids[1]
  if not id then
    io.stderr:write("engine: couldn't split for cel(" .. t .. "): " .. tostring(r) .. "\n")
    return
  end
  grown[id] = { addr = t, at = os.time() }
  save("grown")
  relabel()
end

-- Running --------------------------------------------------------------------

local SHELLS = { zsh = true, bash = true, fish = true, sh = true, dash = true, nu = true }
local function base(s) return s and (s:gsub("^%-", "")):match("([^/]+)$") end
local function is_shell(p) return p ~= nil and SHELLS[base(p.name) or ""] == true end

-- The agent's program: the first word of AGENT that isn't a VAR=value (rex.args.agent_name overrides).
local function program_of(cmd)
  local i = 1
  while true do
    local s, e = cmd:find("%S+", i)
    if not s then return "claude" end
    local w = cmd:sub(s, e)
    if not w:find("^[%a_][%w_]*=") then return base(w) end
    i = e + 1
  end
end
local AGENT_NAME = rex.args.agent_name or program_of(AGENT)

-- Whether a process is the agent. Claude Code shows as its version file (name 2.1.319, argv0 claude) or as node
-- running its cli; a stand-in is matched by name. A contained agent (workers/contained) is the container CLI running
-- it, named claude-contained (its argv0): the container's TTY is the cel's, so it is typed into like any agent.
local CONTAINED = "claude-contained"
local function is_agent(p)
  if not p then return false end
  if base(p.argv0) == CONTAINED then return true end
  for _, k in ipairs({ "argv0", "name", "script", "invoked_path" }) do
    if base(p[k]) == AGENT_NAME then return true end
  end
  if AGENT_NAME == "claude" then
    if base(p.name) == "node" and (p.script or ""):find("claude", 1, true) then return true end
    if (p.path or ""):find("/claude/versions/", 1, true) then return true end
  end
  return false
end

local function type_into(id, text)
  rex.block.call(TERM, "write", { block_id = id, data = "\21 " .. text .. "\r" })
end

-- A message is only ever typed into the agent, never a shell or another program: each write (and each delayed one)
-- checks the foreground first, so an agent that exited (a refused trust prompt, a crash) can't have its message run
-- as a command, and a `clear`, `cd` or `sleep` in front can't take it as input.
local function agent_write(id, data)
  local p = rex.block.call(TERM, "process", { block_id = id })
  if not (p and is_agent(p.foreground)) then
    io.stderr:write("engine: not typing into " .. (addr_of[id] or id) .. ": no agent in front\n")
    return false
  end
  rex.block.call(TERM, "write", { block_id = id, data = data })
  return true
end

-- The agent's screen ----------------------------------------------------------
-- Claude Code draws its input box at the bottom: a rule, "❯ " and what is typed, a rule, then its status line, which
-- says "esc to interrupt" while a turn runs. An empty box shows a dim placeholder ("Try ...") or a dim suggested next
-- prompt (2.1.325: "❯ ESC[0mESC[2mwhen the benches pass, ..."), so the screen is read with its
-- styles (format vt) and dim text doesn't count as typed.

local TAIL = 16384 -- bytes from the end of the screen and scrollback: the box and status line are well inside it

local function screen_tail(id)
  local ok, r = pcall(rex.block.call, TERM, "format", { block_id = id, format = "vt", max_bytes = 1 })
  if not ok or type(r) ~= "table" then return nil end
  if not r.id then return r.content end
  local parts, off = {}, math.max(0, (tonumber(r.total) or 0) - TAIL)
  for _ = 1, 16 do
    local ok2, b = pcall(rex.block.call, TERM, "blob_read", { block_id = id, id = r.id, offset = off, max_bytes = 983040 })
    if not ok2 or type(b) ~= "table" or type(b.data) ~= "string" then return nil end
    parts[#parts + 1] = b.data
    off = off + #b.data
    if b.eof or #b.data == 0 then break end
  end
  local s = table.concat(parts)
  local nl = s:find("\n", 1, true) -- the first line may start partway through
  return nl and s:sub(nl + 1) or s
end

-- SGR parameters: whether text after them is dim (2 on; 0, 22 or none off). 38/48/58 take a colour, skipped.
local function sgr_dim(params, dim)
  local ps, i = {}, 1
  while i <= #params + 1 do
    local j = params:find(";", i, true) or #params + 1
    ps[#ps + 1] = params:sub(i, j - 1)
    i = j + 1
  end
  local k = 1
  while k <= #ps do
    local p = ps[k]
    if p == "" or p == "0" or p == "22" then dim = false
    elseif p == "2" then dim = true
    elseif p == "38" or p == "48" or p == "58" then k = k + (ps[k + 1] == "5" and 2 or ps[k + 1] == "2" and 4 or 0) end
    k = k + 1
  end
  return dim
end

-- Each line as { text, typed }: text without escapes (a cursor move right is spaces), typed the same minus dim text.
local function screen_lines(raw)
  local out = {}
  for _, line in ipairs(lines(raw)) do
    local text, typed, dim, i = {}, {}, false, 1
    while i <= #line do
      local c = line:sub(i, i)
      if c == "\27" then
        local nxt = line:sub(i + 1, i + 1)
        if nxt == "[" then
          local params, fin, e = line:sub(i + 2, i + 64):match("^([%d;:?<=>]*)([%a@~])()")
          if fin == "m" then dim = sgr_dim(params, dim)
          elseif fin == "C" then
            local n = string.rep(" ", tonumber(params) or 1)
            text[#text + 1] = n; typed[#typed + 1] = n
          end
          i = e and i + 1 + e or i + 2
        elseif nxt == "]" or nxt == "P" or nxt == "_" then -- OSC, DCS, APC: to BEL or ST
          local bel = line:find("\7", i, true)
          local _, st = line:find("\27\\", i + 2, true)
          i = math.min(bel or #line, st or #line) + 1
        else
          i = i + 2
        end
      elseif c ~= "\r" then
        text[#text + 1] = c
        if not dim then typed[#typed + 1] = c end
        i = i + 1
      else
        i = i + 1
      end
    end
    out[#out + 1] = { text = table.concat(text), typed = table.concat(typed) }
  end
  return out
end

local PROMPT, RULE = "❯", "─"
-- The bottom of the agent's screen: { input = what is typed in its box, status = the lines under the box }, or nil
-- when there's no box on screen (a stand-in agent, a screen that can't be read).
local function bottom_of(raw)
  if not raw then return nil end
  local ls = screen_lines(raw)
  local at
  for i = #ls, 1, -1 do
    if ls[i].text:find(PROMPT, 1, true) == 1 then at = i; break end
  end
  if not at then return nil end
  local first = ls[at].typed
  local p = first:find(PROMPT, 1, true)
  local input, i = { p and first:sub(p + #PROMPT) or first }, at + 1
  while i <= #ls and ls[i].text:find(RULE, 1, true) ~= 1 do input[#input + 1] = ls[i].typed; i = i + 1 end
  local status = {}
  for j = i + 1, #ls do status[#status + 1] = ls[j].text end
  return { input = table.concat(input, "\n"), status = table.concat(status, "\n") }
end
local function bottom(id) return bottom_of(screen_tail(id)) end

local function blank(s) return s:find("^[%s\194\160]*$") ~= nil end

-- Whether the agent's status line says a turn is running. Only the lines under its input box are read: the
-- conversation above can quote "esc to interrupt" (a brief about this very check does).
local function shows_working(id)
  local b = bottom(id)
  return b ~= nil and b.status:find("esc to interrupt", 1, true) ~= nil
end

-- Background work: whether an agent idle at its prompt still has background tasks running, so it hasn't finished (a
-- DONE:, FAILED: or VERIFIED: line printed meanwhile is interim; events.mjs). From its Claude Code hooks as events.mjs
-- reads them (its "background" records: block_id -> { at = ms read, n = its last Stop's background tasks, pending = that turn's
-- Stop not read yet }). An entry read before the cel last began working, or pending, is waited on for BG_WAIT seconds
-- after the cel went idle, then taken as none (a missed hook never holds a cel); no entry (an old Claude Code, or its job
-- closed: events.mjs drops it): none. events.mjs rereads an open job's entry each tick, so one older than BG_TRUST (its
-- TODO_SET_MS) is a watcher that stopped: none.
local BG_WAIT, BG_TRUST = 30, 600
local worked, idled = {}, {} -- block_id -> when it last reported working (a message typed before that has been taken up), stopped
local function bg_busy(id)
  local e = theirs.background[id]
  if type(e) ~= "table" or type(e.at) ~= "number" or os.time() - e.at / 1000 > BG_TRUST then return false end
  if e.pending or (worked[id] and e.at < (worked[id] + 1) * 1000) then return os.time() - (idled[id] or 0) < BG_WAIT end
  return type(e.n) == "number" and e.n > 0
end

-- An agent (not a shell formula) idle at its prompt with background work running.
local function idle_with_bg(id)
  local st = rex.block.call(TERM, "program_status", { block_id = id })
  local agent = false
  for _, r in ipairs(st and st.records or {}) do
    if r.state == "working" or r.state == "blocked" then return false end
    if not r.id and r.app ~= "formula" then agent = true end
  end
  return agent and bg_busy(id)
end

-- Whether the agent's input box is ready for typing: drawn, and the screen unchanged across two reads 0.5 s apart (no
-- welcome, startup notice or redraw still printing). k() then. Claude Code 2.1.326 just started swallowed an Enter
-- typed while its welcome and auto-mode notice were drawing (19:33, job 20261119-193317-.1), and lost the start of a
-- message typed while its box was redrawn (19:34, 20261119-193411-.1: only the last ~60 characters arrived). A screen
-- with no box (a stand-in agent) is ready once unchanged for 3 s; after READY_MAX s it is typed into anyway (say
-- verifies what arrived).
local READY_MAX = 15
local function box_ready(id, k)
  local n, prev, same = 0, nil, 0
  local function look()
    n = n + 1
    local raw = screen_tail(id)
    if raw ~= nil and raw == prev then same = same + 1 else same = 0 end
    prev = raw
    local box = bottom_of(raw) ~= nil
    if (box and same >= 1) or (not box and same >= 6) then return k() end
    if n >= READY_MAX * 2 then
      io.stderr:write("engine: " .. (addr_of[id] or id) .. ": the agent's screen didn't settle in " .. READY_MAX .. " s; typing anyway\n")
      return k()
    end
    rex.after(0.5, look)
  end
  look()
end

-- What the agent's box holds against text: "gone" (no box to read), "empty", "whole" (all of it; Claude Code may show
-- a long one as "[Pasted text #1 ...]"), "prefix" (the start of it: still arriving) or "partial" (anything else: its
-- start was lost). Compared without whitespace, since the box wraps long text over lines.
local function squash(s) return (s:gsub("\194\160", ""):gsub("%s", "")) end
local function box_state(id, text)
  local b = bottom(id)
  if not b then return "gone", nil end
  local got, want = squash(b.input), squash(text)
  if got == "" then return "empty", got end
  -- got is squashed, so the placeholder reads "[Pastedtext" (with its space the check never matched: 11-29, three
  -- long formulas to cel .00 failed as "partial" while the box held "[Pasted text #2] ..." whole).
  if got == want or got:find("[Pastedtext", 1, true) then return "whole", got end
  if #got < #want and want:sub(1, #got) == got then return "prefix", got end
  return "partial", got
end

local function reports_working(id)
  if shows_working(id) then return true end
  local st = rex.block.call(TERM, "program_status", { block_id = id })
  for _, r in ipairs(st and st.records or {}) do
    if r.state == "working" then return true end
  end
  return false
end

local function agent_in_front(id)
  local p = rex.block.call(TERM, "process", { block_id = id })
  return p ~= nil and is_agent(p.foreground)
end

-- Text, then Enter a moment later, so an agent doesn't take it as a paste and keep the Enter. The input box must be
-- empty first: leftover text gets a Ctrl-U and another look. With settle (the first message to an agent the engine
-- just started, or the one after a /clear), nothing is typed until box_ready says so.
-- A message must be submitted, and whole (briefs BRIEF-set-enter.md; the failures are under box_ready): Enter is
-- pressed only once the box holds all of the text; a box that holds part of it (or stays empty) gets Ctrl-U and the
-- text again, at most RETYPES times. After Enter, submitted is the box empty, the agent working, or no agent in front
-- (an /exit). A box that still holds the text a second later gets Enter again, at most ENTERS times, then about 2 s
-- more. Never an Enter into an emptied box: a normal agent gets exactly one. A screen with no box to read gets the
-- text and Enter as before, unverified.
-- k(true) once the message was submitted, k(false, why) if it can't be: no agent in front, a box that won't clear (why
-- "box"), a message the agent never took whole or never submitted (why "enter", also on stderr), or live() says the
-- formula changed meanwhile.
local RETYPES, ENTERS = 2, 3
local function say(id, text, k, live, settle)
  local tries, retypes, enters = 0, 0, 0
  local where = addr_of[id] or id
  local function enter_failed(what)
    io.stderr:write("engine: " .. where .. ": " .. what .. "\n")
    k(false, "enter")
  end
  local verify, submit
  local function type_text()
    if live and not live() then return k(false) end
    if not agent_write(id, "\21" .. text) then return k(false) end
    local polls, last = 0, nil
    verify = function() -- before Enter: the box should hold all of the text
      polls = polls + 1
      local st, got = box_state(id, text)
      if st == "gone" then -- nothing to read (a stand-in): Enter, unverified, as before
        agent_write(id, "\r")
        return k(true)
      end
      if st == "whole" then return submit() end
      -- Still changing (keys still being read, the start of it not yet in): judge nothing until the box holds still.
      -- A middle slice of the text is "partial" for a moment (bench cel 4, a discard window); Ctrl-U now would clear
      -- what is still arriving and queue the retype behind it.
      if got ~= last and polls < 20 then
        last = got
        return rex.after(0.3, verify)
      end
      if st ~= "partial" and polls < 3 then last = got; return rex.after(0.3, verify) end
      if retypes >= RETYPES then
        return enter_failed("the agent's box didn't take the message whole (" .. (RETYPES + 1) .. " tries; it holds " .. #got .. " of " .. #squash(text) .. " characters)")
      end
      retypes = retypes + 1
      io.stderr:write("engine: " .. where .. ": the agent's box holds " .. st .. " text; Ctrl-U and typing it again\n")
      type_text()
    end
    rex.after(0.3, verify)
  end
  submit = function() -- Enter, then watch it go
    if not agent_write(id, "\r") then return k(false) end
    local polls = 0
    local function watch()
      polls = polls + 1
      if not agent_in_front(id) then return k(true) end -- it exited (/exit): taken
      local st = box_state(id, text)
      if st == "gone" or st == "empty" or reports_working(id) then return k(true) end
      if st == "whole" then
        if polls >= 2 and enters < ENTERS then -- a second on: the Enter was swallowed
          enters, polls = enters + 1, 0
          io.stderr:write("engine: " .. where .. ": the agent kept the message in its box; Enter again (" .. enters .. ")\n")
          if not agent_write(id, "\r") then return k(false) end
          return rex.after(0.5, watch)
        end
        if polls >= 4 then
          return enter_failed("the agent didn't submit the message (Enter " .. (ENTERS + 1) .. " times)")
        end
        return rex.after(0.5, watch)
      end
      -- part of it left (or more): clear it and type it again
      if retypes >= RETYPES then
        return enter_failed("the agent's box held " .. st .. " text after Enter (" .. (RETYPES + 1) .. " tries)")
      end
      retypes = retypes + 1
      io.stderr:write("engine: " .. where .. ": the agent's box holds " .. st .. " text after Enter; Ctrl-U and typing it again\n")
      type_text()
    end
    rex.after(0.5, watch)
  end
  local function try()
    if live and not live() then return k(false) end
    local b = bottom(id)
    if b and not blank(b.input) then
      tries = tries + 1
      if tries > 5 then
        io.stderr:write("engine: not typing into " .. where .. ": its input box won't clear\n")
        return k(false, "box")
      end
      if not agent_write(id, "\21") then return k(false) end
      return rex.after(0.4, try)
    end
    type_text()
  end
  if settle then box_ready(id, try) else try() end
end

local started, sent = {}, {} -- block_id -> when the engine started an agent, when a message was typed
-- A cel's runs and settles in order. A counter, not os.time(): a run that begins and a settle in the same second
-- still order. began: block_id -> { at = stamp, time = os.time() } when the engine began its current run (a command
-- typed, a message's "/clear" and again its text); worked_at, settle_at: block_id -> stamp of its last working
-- report and its last settle.
local seq = 0
local function stamp() seq = seq + 1; return seq end
local began, worked_at, settle_at = {}, {}, {}
-- block_id -> true: interrupted by `rexcel stop`. Its settle then is not a settle: its readers don't run, and they wait
-- on it (busy) until it works again or gets a new formula (the Log room, 14 Nov 23:09: the nightly vet's checker ran on
-- its stopped, unfinished builder). rexcel stop writes a "stopped" record (block_id -> when, ms) just before its keys.
local stopped = {}
local STOP_WINDOW = 30 -- seconds a "stopped" record stands for the settle that follows it
-- address -> { formula, at = stamp } when its formula was last typed. It runs again only once a cel it reads settles
-- after that, or the formula changes: two calls in one second (the tick's retry and a settle) once typed a checker's
-- message and then queued it again, so it ran twice for one settle of its builder.
local ran = {}
local function stale_run(t)
  local r = ran[t]
  if not r or r.formula ~= macros[t] then return false end
  for a in pairs(refs(macros[t])) do
    local id = block_of[a]
    if a ~= t and id and settle_at[id] and settle_at[id] > r.at then return false end
  end
  return true
end
local function begin(id) began[id] = { at = stamp(), time = os.time() } end
local first, gave_up, sending = {}, {}, {} -- address -> when a message formula was first tried, given up, being typed
-- address -> how many deliveries in a row found the agent's input box wouldn't clear. At BOXED the formula fails
-- (give_up) instead of waiting silently forever: 14 Nov 20:11, cel(0.011) still held an old resumed claude whose box
-- never cleared, and the job sat "queued" until that process was killed.
local boxed = {}
local BOXED = tonumber(rex.args.boxed) or 3
local exiting = {} -- address -> when /exit was typed into an agent in the wrong folder, to start one in the right one

-- agents: address -> { formula, fresh } for each message formula not delivered yet, so an engine that restarts
-- tries it again (fresh: this formula's agent was started by the engine, so a leading /clear is dropped).
local undelivered = {}
on_rename[#on_rename + 1] = function(renames)
  local moved, any = rename_entries(undelivered, renames)
  undelivered = moved
  if any then save("agents", undelivered) end
end
local function keep(t, cmd, fresh)
  fresh = fresh and true or nil
  local want = wants[t] and wants[t].formula == cmd and wants[t].dir or nil
  local was = undelivered[t]
  if was and was.formula == cmd and was.fresh == fresh and was.want == want then return end
  undelivered[t] = { formula = cmd, fresh = fresh, want = want }
  save("agents", undelivered)
end

-- The folder `rexcel set --cwd` gave this formula, or nil (no --cwd: nothing is checked, as before); and false when its
-- dirs record couldn't be read: nothing is kept, so the next pass asks again, and the formula waits till then.
local function want_of(t, cmd)
  local w = wants[t]
  if w and w.formula == cmd then return w.dir, true end
  local dir, read = take("dirs", t)
  if not read then return nil, false end
  if type(dir) ~= "string" then dir = nil end
  wants[t] = { formula = cmd, dir = dir }
  return dir, true
end

-- The model `rexcel set --model` gave this formula, or nil (none: the agent it has, or a new one on MODEL).
-- models: address -> { formula, model }, written by rexcel set and good while that formula stays the cel's. Read at
-- once, once per formula (rexcel set writes it before the formula), and again after a rename, a change of the cel's
-- formula or a resend (the same line set again, maybe with another --model). Second value: whether it was read; false
-- when log.sqlite couldn't be (nothing kept in looked), which is never "no --model": the caller waits for a later pass.
local function model_entry(t, cmd)
  local l = looked[t]
  if l and l.formula == cmd then return l.entry, true end
  local now = read_stores({ "models" })
  if not now then return nil, false end
  looked[t] = { formula = cmd, entry = now.models[t] }
  return now.models[t], true
end
local function model_want(t, cmd)
  local e, read = model_entry(t, cmd)
  if not read then return nil, false end
  if type(e) == "table" and e.formula == cmd and type(e.model) == "string" and e.model:match("^[%w%.%-]+$") then
    return e.model, true
  end
  return nil, true
end

-- How a message formula's agent starts at a shell, decided here and nowhere else, failing closed (BRIEF-contain-closed):
-- the contained start command (workers/contained and the job's record) when the models entry for this very formula
-- has one; AGENT on the Mac (mac_agent: with Code Mode when ~/.claude.json has accepted it) only when that entry says
-- uncontained: true (`rexcel set --uncontained`, the user's tap) and has no contained command. Anything else returns nil and
-- why, and the formula gives up (#AGENT, its job FAILED) with no agent started: no entry (a hand-written formula, a lost set), an entry for another formula (a rename the engine
-- didn't see), a garbled entry, or one that says neither. Never a fallback to the Mac.
local function agent_start(t, cmd)
  local e, read = model_entry(t, cmd)
  local why
  if not read then
    why = "the models record couldn't be read"
  elseif type(e) ~= "table" then
    why = "no models entry for cel " .. t
  elseif e.formula ~= cmd then
    why = "the models entry for cel " .. t .. " is for another formula"
  elseif e.contained ~= nil then
    if type(e.contained) == "string" and e.contained:match("^'[^']+' '[^']+'$") and e.uncontained == nil then
      return e.contained
    end
    why = "the models entry for cel " .. t .. " has a garbled contained command"
  elseif e.uncontained == true then
    return mac_agent()
  else
    why = "the models entry for cel " .. t .. " says neither contained nor uncontained"
  end
  return nil, "contained start not found (" .. why .. "); no agent started on the Mac"
end

-- A process's command line (ps; Rex's process info has no argv), kept a minute per pid (an agent's argv doesn't change;
-- a minute keeps a reused pid from inheriting it), so a formula waiting on a busy agent doesn't run ps each pass.
local argv_by_pid = {}
local function argv_of(fg)
  local pid = fg and fg.pid
  if type(pid) ~= "number" then return nil end
  pid = math.floor(pid)
  local c = argv_by_pid[pid]
  if c and os.time() - c.at < 60 then return c.args end
  local ok, out = pcall(rex.exec, { "ps", "-o", "args=", "-p", tostring(pid) })
  local args = ok and type(out) == "table" and type(out.stdout) == "string" and out.stdout or nil
  if not args or args == "" then return nil end
  argv_by_pid[pid] = { args = args, at = os.time() }
  return args
end

-- The model an agent process runs on: the --model in its argv, or "default" (Claude Code's own default, whatever
-- ~/.claude/settings.json says).
local function running_model(fg)
  local args = argv_of(fg)
  if not args then return nil end
  return (" " .. args):match("%s%-%-model[%s=]+([%w%.%-]+)") or "default"
end

-- Whose agent (BRIEF-no-takeover, 29 Nov: a job formula set into a cel where the user was talking to their own Claude Code
-- typed into it). launched: block_id -> { pid, addr, job, at }, the agent the engine started in that cel, recorded the
-- first time it is seen in front after the engine typed its start (started, or an undelivered entry's fresh after a
-- restart); rexcel set reads it and refuses a cel whose program is neither its idle shell nor the engine's (--take
-- overrides). An agent is the engine's when its pid is that cel's launched pid, or (agents started before this record
-- existed) when it was started as only the engine starts one: the contained agent (argv0 claude-contained), or claude
-- with the worker --settings (promptSuggestionEnabled false inline, or the path of the settings file, agent-settings.json;
-- The user's own sessions never pass either). Any other agent is the user's:
-- the engine never types /exit into it, and never restarts it; a formula still set there (--take, or a hand-written
-- line) is typed into it as is.
local launched = mine.launched
local MARK = '"promptSuggestionEnabled":false'
local function owned(id, fg)
  if not fg then return false end
  local l = launched[id]
  if type(l) == "table" and type(fg.pid) == "number" and l.pid == math.floor(fg.pid) then return true end
  if base(fg.argv0) == CONTAINED then return true end
  local args = argv_of(fg)
  if args == nil then return false end
  if args:find(MARK, 1, true) then return true end
  -- The settings file is a local of AGENT's block (the main chunk is at the 200-local limit): match its name instead.
  return (args .. " "):find("/agent-settings.json ", 1, true) ~= nil
end
local function own(id, t, cmd, fg)
  if not (fg and type(fg.pid) == "number") then return end
  local pid = math.floor(fg.pid)
  local l = launched[id]
  if type(l) == "table" and l.pid == pid then return end
  local e, read = model_entry(t, cmd)
  if not read then return end -- the next pass records it
  local job = type(e) == "table" and type(e.contained) == "string" and e.contained:match("/jobs/([^/']+)%.json'$") or nil
  for b in pairs(launched) do
    if b ~= id and next(addr_of) and not addr_of[b] then launched[b] = nil end -- a cel that is gone
  end
  launched[id] = { pid = pid, addr = t, job = job, at = os.time() * 1000 }
  save("launched")
end

-- Whether two folders are the same (`rexcel set` gives a logical path, Rex the agent's physical one).
local real = {}
local function realpath(d)
  if real[d] == nil then
    local ok, out = pcall(rex.exec, { "realpath", d })
    real[d] = ok and type(out) == "table" and type(out.stdout) == "string" and out.stdout:match("^(.-)%s*$") or d
    if real[d] == "" then real[d] = d end
  end
  return real[d]
end
local function same_dir(a, b) return a == b or realpath(a) == realpath(b) end

-- cwds: address -> { formula, cwd, at (ms), want, warn } for each delivered message formula: the folder its agent
-- really ran in, which events.mjs writes into the job's record (cwd), with warn ("agent runs in X, not DIR") when that
-- isn't the folder --cwd gave. model: what the agent runs on (running_model); modelWant and modelWarn ("agent runs on X,
-- not Y") when `rexcel set --model` asked for another and the formula had no /clear to restart it.
local function record_cwd(t, cmd, fg, want, mwant)
  local cwd = fg and fg.cwd
  if type(cwd) ~= "string" then return end
  local all = mine.cwds
  for a, e in pairs(all) do
    if type(e) ~= "table" or macros[a] ~= e.formula then all[a] = nil end
  end
  local e = { formula = cmd, cwd = cwd, at = (os.time() + 1) * 1000 }
  if want and not same_dir(cwd, want) then e.want, e.warn = want, "agent runs in " .. cwd .. ", not " .. want end
  if e.warn then io.stderr:write("engine: cel " .. t .. ": " .. e.warn .. "\n") end
  e.model = running_model(fg)
  if mwant and e.model and e.model ~= mwant then
    e.modelWant = mwant
    e.modelWarn = "agent runs on " .. (e.model == "default" and "Claude Code's default model" or e.model) .. ", not " .. mwant
    io.stderr:write("engine: cel " .. t .. ": " .. e.modelWarn .. "\n")
  end
  all[t] = e
  save("cwds")
end
local function drop(t)
  if not undelivered[t] then return end
  undelivered[t] = nil
  save("agents", undelivered)
end

-- Whether the agent in cel id would take a message now: every status it reports is idle or done, or error with its
-- status line not showing a turn ("esc to interrupt": Claude Code can report error mid-turn, during a retry); or it
-- reports none and has had BOOT seconds to start.
local function ready(id)
  if sent[id] and os.time() - sent[id] < 3 then return false end
  local st = rex.block.call(TERM, "program_status", { block_id = id })
  local any, err = false, false
  for _, r in ipairs(st and st.records or {}) do
    if r.state == "error" then err = true
    elseif r.state ~= "idle" and r.state ~= "done" then return false end
    any = true
  end
  if err and shows_working(id) then return false end
  return any or type(started[id]) ~= "number" or os.time() - started[id] >= BOOT
end

local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function b64(s)
  local out = {}
  for i = 1, #s, 3 do
    local a, b, c = s:byte(i, i + 2)
    local n = a * 65536 + (b or 0) * 256 + (c or 0)
    local q = { math.floor(n / 262144) % 64, math.floor(n / 4096) % 64, math.floor(n / 64) % 64, n % 64 }
    out[#out + 1] = B64:sub(q[1] + 1, q[1] + 1) .. B64:sub(q[2] + 1, q[2] + 1) ..
      (b and B64:sub(q[3] + 1, q[3] + 1) or "=") .. (c and B64:sub(q[4] + 1, q[4] + 1) or "=")
  end
  return table.concat(out)
end

-- Output straight onto a process's terminal (not typed): for a cel whose foreground can't be typed into.
local function write_tty(pid, data)
  if type(pid) ~= "number" then return false end
  local ok, out = pcall(rex.exec, { "ps", "-o", "tty=", "-p", tostring(math.floor(pid)) })
  local tty = ok and type(out) == "table" and type(out.stdout) == "string" and out.stdout:match("^%s*(%S+)")
  if not tty or tty:find("?", 1, true) then return false end
  local f = io.open("/dev/" .. tty, "w")
  if not f then return false end
  f:write(data)
  f:close()
  return true
end

-- No agent took the message: stop trying (until the formula changes), say why on the cel, and report it as the
-- cel's program status (OSC 7501 error, app agent-start, msg the line), which events.mjs turns into the job's FAILED.
local function give_up(t, id, fg, why)
  gave_up[t], pending[t], first[t], started[id], exiting[t] = true, nil, nil, nil, nil
  drop(t)
  local line = "#AGENT cel " .. t .. ": " .. why .. "; rexcel set it again"
  io.stderr:write("engine: " .. line .. "\n")
  local osc = "]7501;state=error:app=agent-start:msg=" .. b64(line)
  if is_shell(fg) then
    type_into(id, "printf '\\e" .. osc .. "\\e\\\\'; echo '" .. line:gsub("'", "") .. "'")
  elseif not (fg and write_tty(fg.pid, "\r\n" .. line .. "\r\n\27" .. osc .. "\27\\")) then
    io.stderr:write("engine: couldn't show the #AGENT line in " .. t .. "\n")
  end
end

-- The text a message formula types last (after a leading "/clear |"), or nil for a shell formula.
local function message_text(cmd)
  local msg = cmd and cmd:match("^>%s*(.-)%s*$")
  if not msg then return nil end
  return msg:match("^/clear%s*|%s*(.*)$") or msg
end

-- A message the agent still holds typed and unsent (its formula changed, was removed, or was given up): Ctrl-U, so it
-- can never be submitted later as a second run (BRIEF-set-enter-5: an approval re-set after such a job relies on it).
local function clear_unsent(t, id, cmd)
  local text = message_text(cmd)
  if not (id and text and agent_in_front(id)) then return end
  local st = box_state(id, text)
  if st ~= "whole" and st ~= "prefix" then return end
  io.stderr:write("engine: cel " .. t .. ": its agent still held the old message unsent; Ctrl-U\n")
  agent_write(id, "\21")
end

-- The watch on a message the engine typed and saw submitted (BRIEF-set-enter-5): say()'s own checks end within about
-- 2 s, and twice on 21 Nov a fresh contained Haiku cel took them in (a startup notice, "Auto mode lets Claude handle
-- permission prompts…", printed over the box just then) while the text stayed in the box and the job stayed queued,
-- silently (jobs 20261121-183121-.1110, -183809-.1110). WATCH s after the send, if the agent hasn't worked since and its
-- box holds the whole message, Enter once more; WATCH s after that, still so, it fails loudly: the box is cleared
-- (Ctrl-U), stderr and the #AGENT line say "typed, not sent" with the enter why, and the job closes FAILED, which
-- events.mjs tells as blocked: typed, not sent. WATCH: Claude Code's notice and box settle
-- well inside it, and a turn shows working within a second or two of its Enter.
local WATCH = tonumber(rex.args.watch) or 10
local watch_gen = {} -- address -> its last delivery's number: a newer delivery, a resend or a new formula ends a watch
local function watch_sent(t, id, cmd, text)
  local gen = (watch_gen[t] or 0) + 1
  watch_gen[t] = gen
  local mark = began[id] and began[id].at or stamp()
  local function over()
    if watch_gen[t] ~= gen or macros[t] ~= cmd or block_of[t] ~= id or gave_up[t] then return true end
    if (worked_at[id] and worked_at[id] > mark) or reports_working(id) then return true end -- it took it
    if not agent_in_front(id) then return true end
    return box_state(id, text) ~= "whole" -- emptied (taken) or changed by someone: not the engine's to judge
  end
  rex.after(WATCH, function()
    if over() then return end
    io.stderr:write("engine: " .. t .. ": its message still sat in the box " .. WATCH .. " s after it was sent; Enter again (watch)\n")
    if not agent_write(id, "\r") then return end
    rex.after(WATCH, function()
      if over() then return end
      io.stderr:write("engine: " .. t .. ": the agent didn't submit the message (typed, not sent, " .. WATCH .. " s after the watch's Enter)\n")
      agent_write(id, "\21")
      local p = rex.block.call(TERM, "process", { block_id = id })
      give_up(t, id, p and p.foreground, "the agent didn't take its message (typed, not sent: it sat in the box after Enter, and again " .. WATCH .. " s later)")
    end)
  end)
end

local function deliver(t, id, cmd, fg, want, mwant)
  local msg = cmd:match("^>%s*(.-)%s*$")
  local after = msg:match("^/clear%s*|%s*(.*)$")
  local fresh = undelivered[t] and undelivered[t].fresh
  local function done()
    sending[t] = nil
    pending[t], first[t], started[id], exiting[t] = nil, nil, nil, nil -- delivered: a later run may start the agent afresh
    sent[id] = os.time()
    begin(id) -- the message itself: a settle of its "/clear" before this doesn't end it
    ran[t] = { formula = cmd, at = began[id].at }
    drop(t)
    record_cwd(t, cmd, fg, want, mwant)
    watch_sent(t, id, cmd, after or msg)
  end
  local function refused(why) -- the next pass tries again, unless the box has refused BOXED times
    sending[t] = nil
    pending[t] = true
    if why == "enter" then -- typed but never submitted whole (say, stderr): fail it now, not type it again
      clear_unsent(t, id, cmd) -- and never leave it there to be sent later
      return give_up(t, id, fg, "the agent didn't take its message (its input box kept it, or only part of it)")
    end
    if why ~= "box" then return end
    boxed[t] = (boxed[t] or 0) + 1
    if boxed[t] >= BOXED then
      boxed[t] = nil
      give_up(t, id, fg, "the agent's input box won't clear (" .. BOXED .. " tries; an old agent still holding the cel?)")
    end
  end
  local function sent_or_not(ok, why) if ok then boxed[t] = nil; done() else refused(why) end end
  local function live() return macros[t] == cmd end -- changed meanwhile: the new formula runs on its own
  pending[t], sending[t] = nil, true
  begin(id)
  if after and fresh then msg, after = after, nil end -- an agent the engine just started is clear already
  -- An agent the engine just started, or one just cleared, is still drawing: say waits for its box (box_ready).
  if not after then return say(id, msg, sent_or_not, live, fresh) end
  say(id, "/clear", function(ok, why)
    if not ok then return refused(why) end
    rex.after(1.5, function() say(id, after, sent_or_not, live, true) end)
  end, live)
end

local model_unread = {} -- address -> { formula, since }: its models record unreadable since then (message)
local function message(t, id, cmd)
  if sending[t] or gave_up[t] then return end
  local now = os.time()
  local p = rex.block.call(TERM, "process", { block_id = id })
  local fg = p and p.foreground
  local want, known = want_of(t, cmd)
  if not known then pending[t] = true; return end -- its folder unknown just now (log.sqlite locked): the next pass
  -- Its --model unknown just now (log.sqlite unreadable): the next pass asks again, for GIVEUP s, never the default.
  local mwant, mread = model_want(t, cmd)
  if not mread then
    local u = model_unread[t]
    if not (u and u.formula == cmd) then u = { formula = cmd, since = now }; model_unread[t] = u end
    if now - u.since >= GIVEUP then
      model_unread[t] = nil
      return give_up(t, id, fg, "its models record couldn't be read in " .. GIVEUP .. " s")
    end
    pending[t] = true
    return
  end
  model_unread[t] = nil
  keep(t, cmd, undelivered[t] and undelivered[t].formula == cmd and undelivered[t].fresh)
  if is_agent(fg) then
    -- An agent the engine started for this formula (started, or fresh after an engine restart) is its own from now on.
    local fresh = undelivered[t] and undelivered[t].fresh
    if started[id] or fresh then own(id, t, cmd, fg) end
    -- An agent of the engine's own (owned) in another folder than --cwd gave, or on another model than --model gave,
    -- exits (/exit) and a new one starts in the right folder on the right model (the shell branch below), with or
    -- without "/clear |" (BRIEF-no-takeover: a new job's agent belongs in its own worktree; Workers once typed /exit by
    -- hand for this). The user's own agent (not owned) is never exited: the message goes to it as is, and the job's record
    -- says where and on what it ran (record_cwd's warn and modelWarn).
    local away, other
    if not fresh and owned(id, fg) then
      if want and type(fg.cwd) == "string" and not same_dir(fg.cwd, want) then away = "in " .. fg.cwd .. ", not " .. want end
      local on = mwant and running_model(fg)
      if on and on ~= mwant then other = "on " .. (on == "default" and "Claude Code's default model" or on) .. ", not " .. mwant end
    end
    if away or other then
      local why = "agent runs " .. (away and other and (away .. "; " .. other) or away or other)
      -- /exit is typed only into an idle agent, and GIVEUP counts only idle time: a long turn isn't a failure.
      if exiting[t] then
        if not ready(id) then
          exiting[t] = now
        elseif now - exiting[t] >= GIVEUP then
          return give_up(t, id, fg, "the agent didn't exit to restart (" .. why .. ")")
        end
      elseif ready(id) then
        sending[t] = true
        say(id, "/exit", function(ok)
          sending[t] = nil
          if not ok then return end
          io.stderr:write("engine: cel " .. t .. ": " .. why .. "; /exit to restart it\n")
          exiting[t], sent[id] = os.time(), os.time()
        end, function() return macros[t] == cmd end)
      end
      pending[t] = true
      return
    end
    -- The agent is in front: it takes the message once idle, however long its work takes.
    if ready(id) then deliver(t, id, cmd, fg, want, mwant) else pending[t] = true end
    return
  end
  -- No agent in front. Within GIVEUP seconds one must be; a shell gets it started once.
  first[t] = first[t] or now
  if now - first[t] >= GIVEUP then
    return give_up(t, id, fg, "no agent took its message in " .. GIVEUP .. " s")
  end
  if is_shell(fg) then
    -- Back at a shell after its start (it exited, or a trust prompt was refused): say so rather than start it again.
    if started[id] and now - started[id] >= BOOT then
      return give_up(t, id, fg, "the agent exited before taking its message (folder not trusted?)")
    end
    if not started[id] then
      -- Contained (workers/contained, which runs the agent in its container) or, only if set so by name, AGENT on the
      -- Mac (agent_start); nothing at all when neither is found.
      local start, why = agent_start(t, cmd)
      if not start then return give_up(t, id, fg, why) end
      started[id], exiting[t] = now, nil
      keep(t, cmd, true)
      -- In the formula's folder when `rexcel set --cwd` gave one (the cel's shell may be anywhere), on its model.
      local cwd = want
      type_into(id, "clear; " .. (cwd and ("cd '" .. cwd:gsub("'", "'\\''") .. "' && ") or "") .. start .. " --model " .. (mwant or (function()
        -- The contact card's Workers row (drivers.mjs) sets the default: models["default"] = { model } in the same record
        -- rexcel set writes per cel. Order: rex.args.model (explicit), the record, MODEL; unreadable or garbled -> MODEL.
        -- Inline, not a top-level local: the main chunk is at Lua's 200-local limit.
        if rex.args.model then return MODEL end
        local now = read_stores({ "models" })
        local e = now and now.models["default"]
        if type(e) == "table" and type(e.model) == "string" and e.model:match("^[%w%.%-]+$") then return e.model end
        return MODEL
      end)()))
    end
  end
  -- Otherwise a program that is neither (the start line's own clear or cd, a sleep): not ready, nothing typed.
  pending[t] = true
end

-- A shell formula reports its own program status (Rex's OSC 7501: working, then done or error by its exit status), so
-- the job watcher (events.mjs) sees its runs as it sees an agent's. "clear" first wipes the typed line off the screen.
local function reported(cmd)
  return "clear; printf '\\e]7501;state=working:app=formula\\e\\\\'; " .. cmd ..
    "; rexcel_s=$?; printf '\\e]7501;state=%s:app=formula\\e\\\\' \"$([ $rexcel_s = 0 ] && echo done || echo error)\""
end

-- Waiting on inputs ----------------------------------------------------------
-- Excel recalculates at once because its inputs are values; here an input is a cel that may still be working, so its
-- value isn't there yet. A cel is busy while its agent or formula reports working or blocked, while its own formula
-- hasn't run (pending) or is being typed (sending: between a message's "/clear" and its text, the cel is idle and has
-- nothing new to show), while a run the engine began there hasn't settled since (it worked on it and the settle hasn't
-- landed yet), or for BOOT seconds after something was typed into it that it hasn't reported working on yet.

-- block_id -> { at = its "settled" record's ms, stamp }: a cel settled on a verdict that stood with background shells
-- still open (events.mjs, BRIEF-settle-verdict). Not busy for them; a turn it then takes with no run begun by the engine
-- since (stamp) is that work's news, not a settle, unless events.mjs writes a newer entry (a corrected verdict).
local standing = {}
local function busy(a)
  if macros[a] and (pending[a] or sending[a]) then return true end
  local id = block_of[a]
  if not id then return false end
  if stopped[id] then return true end
  local st = rex.block.call(TERM, "program_status", { block_id = id })
  local agent = false
  for _, r in ipairs(st and st.records or {}) do
    if r.state == "working" or r.state == "blocked" then return true end
    if not r.id and r.app ~= "formula" then agent = true end
  end
  -- idle at its prompt, background tasks still running (unless its verdict stood: standing, below)
  if agent and bg_busy(id) and not standing[id] then return true end
  local now = os.time()
  local b = began[id]
  if b and not (settle_at[id] and settle_at[id] > b.at) then
    if worked_at[id] and worked_at[id] > b.at then return true end -- worked on it; its settle is a moment away
    if now - b.time < BOOT then return true end -- hasn't reported working on it yet
  end
  for _, at in ipairs({ sent[id] or false, started[id] or false }) do
    if type(at) == "number" and now - at < BOOT and not (worked[id] and worked[id] >= at) then return true end
  end
  return false
end

-- waits: address -> { formula, on ("1.00" or "1.00 0.1"), since (ms) } for each formula waiting on a busy input.
local waits = {} -- loaded at Start from the "waits" an engine before this one left
local function waiting(t, on)
  local was = waits[t]
  if on then
    if was and was.formula == macros[t] and was.on == on then return end
    waits[t] = { formula = macros[t], on = on, since = was and was.formula == macros[t] and was.since or os.time() * 1000 }
  else
    if not was then return end
    waits[t] = nil
  end
  save("waits", waits)
end

-- The cels formula t reads that are busy now, sorted, or nil.
local function busy_inputs(t)
  local on = {}
  for a in pairs(refs(macros[t])) do
    if a ~= t and follows(t, a) and busy(a) then on[#on + 1] = a end
  end
  if #on == 0 then return nil end
  table.sort(on)
  return table.concat(on, " ")
end

-- A cyclic formula never runs. It is shown once per formula change: typed as an echo at a shell; never typed into an
-- agent (its reply would settle the cel and rerun the formula, which would type it again), only written to the engine
-- log. Either way "cycles" (address -> { formula, line, at (ms) }) has it, which events.mjs makes the job's outcome.
local function cycle(t, id)
  pending[t] = nil
  waiting(t, nil)
  if cycled[t] == macros[t] then return end
  cycled[t] = macros[t]
  local line = "#CYCLE " .. t .. " depends on itself"
  io.stderr:write("engine: " .. line .. "\n")
  mine.cycles[t] = { formula = macros[t], line = line, at = os.time() * 1000 }
  save("cycles")
  local p = rex.block.call(TERM, "process", { block_id = id })
  if p and is_shell(p.foreground) then type_into(id, "echo '" .. line .. "'") end
end

-- A formula reading a cel that exists nowhere (closed, or split away under a name nothing has now, and no formula to grow
-- it) has nothing to wait for: it fails at once, once per formula change, never runs, and "gone" (address ->
-- { formula, line, ref, at }) has its line, which events.mjs makes its job's FAILED result. Shown as an echo at a shell,
-- never typed into an agent.
local gone_shown = {} -- address -> the formula whose gone line was written
gone = function(t, a, how, formula)
  formula = formula or macros[t]
  pending[t] = nil
  if waits[t] then waits[t] = nil; save("waits", waits) end
  if gone_shown[t] == formula then return end
  gone_shown[t] = formula
  local line = "FAILED: cel(" .. a .. ") is gone (" .. how .. "); set the reader again"
  io.stderr:write("engine: cel " .. t .. ": " .. line .. "\n")
  mine.gone[t] = { formula = formula, line = line, ref = a, at = os.time() * 1000 }
  save("gone")
  local id = block_of[t]
  local p = id and rex.block.call(TERM, "process", { block_id = id })
  if p and is_shell(p.foreground) then type_into(id, "echo '" .. line:gsub("'", "") .. "'") end
end
-- After each load: a formula changed or removed is no longer gone (it runs if it reads cels that exist).
local function prune_gone()
  for t, f in pairs(gone_shown) do
    if macros[t] ~= f then gone_shown[t] = nil end
  end
  local all, pruned = mine.gone, false
  for t, e in pairs(all) do
    if not (type(e) == "table" and macros[t] == e.formula) then all[t] = nil; pruned = true end
  end
  if pruned then save("gone") end
end
-- The first cel formula t reads that exists nowhere, and how it went; nil if none.
local function gone_input(t)
  for a in pairs(refs(macros[t])) do
    if a ~= t and not block_of[a] and not macros[a] then
      local now = descendants(a)
      return a, #now > 0 and ("split into " .. table.concat(now, ", ")) or "no cel has that address"
    end
  end
end

local function run(t)
  local id, cmd = block_of[t], macros[t]
  if not cmd then waiting(t, nil); return end
  if gone_shown[t] == cmd then pending[t] = nil; return end
  if not id then pending[t] = true; return grow(t) end
  if cyclic[t] then return cycle(t, id) end
  local lost, how = gone_input(t)
  if lost then return gone(t, lost, how) end
  if stale_run(t) then pending[t] = nil; waiting(t, nil); return end
  -- Not a cycle, so whatever it waits on doesn't wait on it: the wait ends once those cels settle.
  local on = busy_inputs(t)
  if on then waiting(t, on); pending[t] = true; return end
  if cmd:sub(1, 1) == ">" then waiting(t, nil); return message(t, id, cmd) end
  -- A shell formula is typed only at a shell. With an agent in front it waits for a shell (the agent exits), and
  -- "waits" says so ("a shell"); its job never takes the agent's runs (events.mjs counts only app=formula).
  local p = rex.block.call(TERM, "process", { block_id = id })
  if not (p and is_shell(p.foreground)) then
    waiting(t, p and is_agent(p.foreground) and "a shell" or nil)
    pending[t] = true
    return
  end
  waiting(t, nil)
  pending[t] = nil
  sent[id] = os.time()
  begin(id)
  ran[t] = { formula = cmd, at = began[id].at }
  type_into(id, reported(cmd))
end

-- Whether `rexcel stop` interrupted cel id just now (its "stopped" record, taken once); and false when that record
-- couldn't be read.
local function was_stopped(id)
  local at, read = take("stopped", id)
  return type(at) == "number" and os.time() - at / 1000 < STOP_WINDOW, read
end

-- The cel settled: the run before now is over (stamped before its own pending formula or its readers run, so a run
-- they begin is newer). A stop is not a settle for its readers. at: the stamp taken when it went idle, a second before
-- this: a run begun in that second (the tick typed the next formula the moment the turn ended) is newer than the
-- settle, so it stays busy until its own settle (the old turn's settle, stamped late, ended the guard
-- on the replacement's run, and its checker ran on the replacement's idle and again at its settle).
-- A settle whose "stopped" record can't be read is not one yet: tried again each second (the cel stays busy for its
-- readers meanwhile), unless the cel works again first, when its next settle stands for it.
local function settled(id, at)
  at = at or stamp()
  local a = addr_of[id]
  if not a then settle_at[id] = at; return end
  local was, read = was_stopped(id)
  if not read then
    rex.after(1, function()
      if not (worked_at[id] and worked_at[id] > at) then settled(id, at) end
    end)
    return
  end
  settle_at[id] = at
  if was then
    stopped[id] = true
    io.stderr:write("engine: cel " .. a .. " was stopped: its readers wait\n")
  end
  if pending[a] then run(a) end
  if stopped[id] then return end
  for t, cmd in pairs(macros) do
    if t ~= a and refs(cmd)[a] and follows(t, a) then run(t) end
  end
end

-- A grown cel whose formula is gone closes once nothing in it is working or blocked.
local closing = {}
local function close_idle()
  for id in pairs(closing) do
    local a = addr_of[id]
    if not grown[id] or (a and macros[a]) then
      closing[id] = nil
    else
      local st = rex.block.call(TERM, "program_status", { block_id = id })
      local busy = false
      for _, r in ipairs(st and st.records or {}) do
        if r.state == "working" or r.state == "blocked" then busy = true end
      end
      if not busy then
        closing[id] = nil
        grown[id] = nil
        save("grown")
        pcall(rex.call, "block.close", { session_id = rex.session_id, block_id = id })
      end
    end
  end
end

-- Start ----------------------------------------------------------------------

local labels = scan()
for id, l in pairs(labels) do
  if is_addr(l) then addr_of[id] = l end
end
relabel()
text = read_file()
load(text)
prune_cycles()
prune_gone()
-- Message formulas an engine before this one hadn't delivered: tried again (a stray program in front isn't the agent).
for t, u in pairs(mine.agents) do
  if type(u) == "table" and macros[t] == u.formula then
    undelivered[t] = { formula = u.formula, fresh = u.fresh or nil, want = u.want }
    if type(u.want) == "string" then wants[t] = { formula = u.formula, dir = u.want } end
    pending[t] = true
  end
end
save("agents", undelivered)
-- Formulas an engine before this one left waiting: still waiting (each pass checks their inputs again).
for t, w in pairs(mine.waits) do
  if type(w) == "table" and macros[t] == w.formula then waits[t] = w; pending[t] = true end
end
save("waits", waits)

if rex.args.run then
  run(rex.args.run)
  return
end

-- resend (jobs.mjs resend; read each second): address -> { formula, job, at }: `rexcel set --replace` with the very line the cel has,
-- on a job that never started (its message typed and never sent, BRIEF-set-enter-5). The macros file doesn't change,
-- so it is run as a changed formula would be: delivered again (Ctrl-U, the text, Enter, the Enter checked, the watch).
-- Not if the agent did work on it since the engine sent it (the record lagged): the message went, once is enough.
-- Taken once a formula of the cel isn't being typed; an entry whose formula isn't the cel's any more is dropped, and so
-- is one for a shell formula (jobs.mjs writes none, BRIEF-set-enter-6): a command is never run again by a resend.
-- address -> the resend taken whose record couldn't be deleted: not taken again (typed twice) when the poll still has it.
local undropped = {}
local function resend_sig(e) return type(e) == "table" and (tostring(e.job) .. " " .. tostring(e.at) .. " " .. tostring(e.formula)) or "" end
local function resends()
  local taken = {}
  for t, e in pairs(theirs.resend) do
    if undropped[t] and undropped[t] == resend_sig(e) then
      if drop_record("resend", t) then undropped[t] = nil end
    elseif type(e) ~= "table" or macros[t] ~= e.formula then
      taken[#taken + 1] = t
    elseif not message_text(e.formula) then
      taken[#taken + 1] = t
      io.stderr:write("engine: cel " .. t .. ": resend of a shell formula ignored; a command isn't run again\n")
    elseif not sending[t] then
      taken[#taken + 1] = t
      local id = block_of[t]
      local r = ran[t]
      if id and r and r.formula == e.formula and worked_at[id] and worked_at[id] > r.at then
        io.stderr:write("engine: cel " .. t .. ": set again, but its agent already worked on the message; not typed again\n")
      else
        io.stderr:write("engine: cel " .. t .. ": set again before its job started (job " .. tostring(e.job) .. "); typing it again\n")
        if id then started[id], stopped[id] = nil, nil end
        first[t], gave_up[t], exiting[t], boxed[t], ran[t], looked[t] = nil, nil, nil, nil, nil, nil
        watch_gen[t] = (watch_gen[t] or 0) + 1
        pending[t] = true
        run(t)
      end
    end
  end
  for _, t in ipairs(taken) do
    local sig = resend_sig(theirs.resend[t])
    if drop_record("resend", t) then undropped[t] = nil else undropped[t] = sig end
  end
end

local timers, timer_kind = {}, {}
-- soon(key, delay, fn, kind): fn in delay s, replacing any timer pending under key; kind names what it is (see the
-- two settle handlers below), so a later event can leave a pending one alone instead.
local function soon(key, delay, fn, kind)
  if timers[key] then timers[key]:cancel() end
  timer_kind[key] = kind
  timers[key] = rex.after(delay, function() timers[key], timer_kind[key] = nil, nil; fn() end)
end

rex.on("session_view_changed", function() soon("view", 0.3, relabel) end)

-- An agent's turn that ends with background tasks still running (bg_busy) isn't a settle: its readers would run on
-- unfinished work, and the stamp would end the guard that keeps the cel busy until its real settle (a reader typed to
-- in the second between its last turn and that settle, and again at the settle). It is held; it settles once a later
-- turn ends without background work, or, checked each second, once the background work is gone.
-- A held cel whose verdict stood (events.mjs writes a "settled" record: block_id -> { at (ms), mark, shells, job } once the
-- agent sat idle on a final mark, screen unchanged, for its settleMin) settles then, background shells open or not.
-- From then on it is standing: a turn the engine didn't begin (Claude Code's news of a shell that ended or was killed)
-- doesn't settle it again, so its readers don't rerun (16 Nov 06:47); only a newer "settled" record (the news changed
-- the verdict) does. Standing ends with a run the engine begins there, or a minute after its background work is gone.
local held = {} -- block_id -> ms when held
local function settled_entry(id)
  local e = theirs.settled[id]
  if type(e) == "table" and type(e.at) == "number" then return e end
end
local function settle_or_hold(id, at)
  local s = standing[id]
  if s then
    local b = began[id]
    if not (b and b.at > s.stamp) then
      local e = settled_entry(id)
      if e and e.at > s.at then s.at = e.at; settled(id, at) end
      return
    end
    standing[id] = nil
  end
  if idle_with_bg(id) then
    held[id] = held[id] or os.time() * 1000
    local e = settled_entry(id)
    if e and e.at >= held[id] then
      held[id] = nil
      standing[id] = { at = e.at, stamp = stamp() }
      io.stderr:write("engine: cel " .. (addr_of[id] or id) .. ": its verdict stood with background shells open; settled\n")
      settled(id, at)
    end
    return
  end
  held[id] = nil
  settled(id, at)
end

local working, idle = {}, {}
rex.on("terminal.program_status_changed", function(ctx, ev)
  if not ev.record then return end
  local was = working[ctx.block_id]
  working[ctx.block_id] = ev.record.state == "working"
  if working[ctx.block_id] then worked[ctx.block_id], worked_at[ctx.block_id] = os.time(), stamp() end
  if working[ctx.block_id] then held[ctx.block_id], stopped[ctx.block_id] = nil, nil end
  if was and not working[ctx.block_id] then
    local at = stamp()
    idled[ctx.block_id] = os.time()
    soon(ctx.block_id, 1, function() settle_or_hold(ctx.block_id, at) end, "status")
  end
end)
-- One settle timer per cel (key: its block id), shared by both handlers: an agent that quits goes idle and gives its
-- shell back within the second, and the shared key is what makes that one settle, not two (settled() runs the cel's
-- readers each time it is called). But the process change must not replace a pending settle_or_hold with a plain
-- settled(): that settled a turn ending with background shells (BRIEF-workers-tla-followups 2, NoBgBypass). So a
-- process change defers to a pending status settle: that timer stays and settles (or holds) the turn, once. The other
-- order is unchanged: a status idle after a process change replaces its settled() with settle_or_hold.
rex.on("terminal.process_changed", function(ctx, ev)
  local was = idle[ctx.block_id]
  idle[ctx.block_id] = is_shell(ev.foreground)
  if was == false and idle[ctx.block_id] then
    if timers[ctx.block_id] and timer_kind[ctx.block_id] == "status" then return end
    local at = stamp()
    soon(ctx.block_id, 1, function() settled(ctx.block_id, at) end, "proc")
  end
end)

-- Each second: a changed formula runs once, a removed one closes the cel it grew, and formulas
-- still waiting (for a cel to grow, or an agent to start or go idle) try again.
rex.every(1, function()
  ask() -- the second's question to log.sqlite (Records): its answer is there for the next tick
  for name in pairs(unsaved) do save(name) end -- own stores whose last write failed (Records)
  local now = read_file()
  if now ~= text then
    local before = macros
    text = now
    load(text)
    prune_cycles()
    prune_gone()
    -- Every changed formula is pending before any runs, so a checker set in the same write as its builder waits for it.
    local changed = {}
    -- A message formula replaced or removed whose text its agent still holds unsent: cleared (clear_unsent).
    for t, cmd in pairs(before) do
      if macros[t] ~= cmd and cmd:sub(1, 1) == ">" then clear_unsent(t, block_of[t], cmd) end
    end
    for t, cmd in pairs(macros) do
      if before[t] ~= cmd then
        if block_of[t] then started[block_of[t]], stopped[block_of[t]] = nil, nil end
        first[t], gave_up[t], exiting[t], boxed[t], ran[t], looked[t] = nil, nil, nil, nil, nil, nil
        pending[t] = true
        changed[#changed + 1] = t
      end
    end
    for _, t in ipairs(changed) do run(t) end
    -- A formula that is cyclic now because another changed (set one at a time) shows its #CYCLE now, not at a settle.
    for t in pairs(cyclic) do
      if cycled[t] ~= macros[t] and block_of[t] then cycle(t, block_of[t]) end
    end
    for t in pairs(before) do
      local id = block_of[t]
      if not macros[t] and id and grown[id] then closing[id] = true end
    end
  end
  resends()
  for t in pairs(pending) do
    if macros[t] then run(t) else pending[t] = nil end
  end
  for t in pairs(waits) do
    if not pending[t] or not macros[t] then waiting(t, nil) end
  end
  for id in pairs(held) do
    if not working[id] then settle_or_hold(id) end
  end
  for id, s in pairs(standing) do
    if working[id] then s.quiet = nil
    else
      local e = settled_entry(id)
      if e and e.at > s.at then s.at = e.at; settled(id) end
      if idle_with_bg(id) then s.quiet = nil
      else
        s.quiet = s.quiet or os.time()
        if os.time() - s.quiet > 60 then standing[id] = nil end
      end
    end
  end
  close_idle()
end)
