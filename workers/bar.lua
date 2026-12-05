-- The formula bar: the macro bar's one row (line 1 above a scroll region for the prompt, when it has more), like Excel's:
--   cel(0.1)  fx  = command                                   Ready
-- The Name Box shows the selected cel: the focused one, or the last one focused while the macro bar has focus.
-- In one row the bar and the macro> prompt share the row: while the macro bar has focus nothing is drawn, and on
-- gaining it the prompt is redrawn (Ctrl-L, typed to its readline), so what the user types is never painted over.
-- The formula is the cel's line in the macros file, its job ("= command", or "> message" to its agent), or else
-- its foreground program. The status counts cels whose
-- program reports working, or names one that is blocked.
--
-- Run in the macro bar's terminal, writing to its tty, by `rexcel macro`:
--   rex do bar.lua --args '{"macros": "...", "selected": "..."}'
-- One connection hears every change and redraws within a few tens of milliseconds.
local TERM = "com.superlogical.terminal"
local CEL = "^[0-9]+%.[0-9]+$"
local ESC = "\27"

local function is_cel(s) return s ~= nil and s:match(CEL) ~= nil end

local function read(path)
  local f = io.open(path)
  if not f then return nil end
  local s = f:read("*a")
  f:close()
  return s
end

-- The last formula for cel a: "= command", or "> message" for one typed to its agent. Scans with find: gmatch
-- crashes inside handlers.
local function macro_for(a)
  local text, found, i = read(rex.args.macros) or "", nil, 1
  while i <= #text do
    local j = text:find("\n", i, true) or #text + 1
    local t, cmd = text:sub(i, j - 1):match("^%s*([0-9]+%.[0-9]+)%s*=%s*(.-)%s*$")
    if t == a and cmd ~= "" then found = cmd:sub(1, 1) == ">" and cmd or "= " .. cmd end
    i = j + 1
  end
  return found
end

-- Whether cel a's formula f was set --uncontained (rexcel set: its models record, log_state in log.sqlite, for that very
-- formula says so), so the bar can say it: a message formula runs contained unless its setter opts out by name. Asked
-- only for a message formula (a is an address: digits and a dot, safe in the query).
local function uncontained(a, f)
  if not f or f:sub(1, 1) ~= ">" or not is_cel(a) then return false end
  local db = (rex.args.macros or ""):gsub("[^/]*$", "") .. "log.sqlite"
  local ok, r = pcall(rex.exec, { "/usr/bin/sqlite3", "-readonly", "-cmd", ".timeout 500", db,
    "SELECT value FROM log_state WHERE store = 'models' AND key = '" .. a .. "'" }, { timeout = 3 })
  if not ok or type(r) ~= "table" or not r.ok or (r.stdout or "") == "" then return false end
  local dok, e = pcall(rex.json.decode, r.stdout)
  e = dok and e
  return type(e) == "table" and e.uncontained == true and type(e.formula) == "string" and f:gsub("%s+$", "") == e.formula
end

-- Characters, not bytes: a UTF-8 continuation byte doesn't start one.
local function width(s)
  local n = 0
  for i = 1, #s do
    local b = s:byte(i)
    if b < 128 or b >= 192 then n = n + 1 end
  end
  return n
end

local function prefix(s, chars)
  local n = 0
  for i = 1, #s do
    local b = s:byte(i)
    if b < 128 or b >= 192 then
      if n == chars then return s:sub(1, i - 1) end
      n = n + 1
    end
  end
  return s
end

local function rgb(kind, r, g, b) return ESC .. "[" .. kind .. ";2;" .. r .. ";" .. g .. ";" .. b .. "m" end

-- Excel's look: a grey band with a white Name Box, a divider, an italic fx, the formula, then the status.
local band = rgb(48, 226, 226, 226)
local field = rgb(48, 255, 255, 255) .. rgb(38, 31, 31, 31)
local fx = ESC .. "[3m" .. rgb(38, 110, 110, 110)
local text = rgb(38, 31, 31, 31)
local rule = rgb(38, 170, 170, 170)
local green = rgb(38, 16, 124, 65)
local dim = rgb(38, 96, 96, 96)
local bold = ESC .. "[1m" .. text
local reset = ESC .. "[0m"

local bar_id = rex.block_id
local prompting = false -- one row: the macro> prompt has the row (see draw)
local sel = (read(rex.args.selected) or ""):match("[0-9]+%.[0-9]+") or "0.1"

local function find_bar(blocks)
  if bar_id then return bar_id end
  for _, b in ipairs(blocks) do
    if b.label == "macro" then return b.block_id end
  end
end

local function cels_of(node, out)
  if node.block_id then out[#out + 1] = node.block_id
  elseif node.split then cels_of(node.split.before, out); cels_of(node.split.after, out) end
  return out
end

-- Draws line 1 and re-applies the scroll region, in one write that saves and restores the cursor, so it never
-- disturbs typing at the prompt.
local function draw()
  local view = rex.session.view{}
  local list = rex.session.list_blocks{}
  if not view or not list then return end
  local labels = {}
  for _, b in ipairs(list.blocks) do labels[b.block_id] = b.label end
  local me = find_bar(list.blocks)
  local size = me and rex.block.call(TERM, "size", { block_id = me })
  if not size or (size.columns or 0) <= 0 then return end
  local rows, cols = size.rows, size.columns

  local focused
  local ids = {}
  for _, w in ipairs(view.windows) do
    if w.window_id == view.active_window_id then
      focused = w.focused_block_id
      local f = labels[w.focused_block_id]
      if is_cel(f) and f ~= sel then
        sel = f
        local out = io.open(rex.args.selected, "w")
        if out then out:write(sel, "\n"); out:close() end
      end
    end
    for _, l in ipairs(w.layers) do
      if l.layout then cels_of(l.layout, ids) end
    end
  end

  local working, blocked, formula = 0, nil, nil
  for _, id in ipairs(ids) do
    local label = labels[id]
    if is_cel(label) then
      local st = rex.block.call(TERM, "program_status", { block_id = id })
      for _, r in ipairs(st and st.records or {}) do
        if r.state == "working" then working = working + 1
        elseif r.state == "blocked" then blocked = blocked or label end
      end
      if label == sel then
        formula = macro_for(sel)
        if formula and uncontained(sel, formula) then formula = "[uncontained] " .. formula end
        if not formula then
          local p = rex.block.call(TERM, "process", { block_id = id })
          local argv0 = p and p.foreground and p.foreground.argv0 or ""
          formula = argv0:sub(1, 1) == "-" and argv0:sub(2) or argv0
        end
      end
    end
  end

  -- One row, focused: the row is the prompt's. Redrawn once as focus arrives.
  if rows < 2 and focused == me then
    if not prompting then
      prompting = true
      pcall(rex.call, TERM .. ".write", { session_id = rex.session_id, block_id = me, args = { data = "\12" } })
    end
    return
  end
  prompting = false

  local plain, status
  if blocked then plain = "Waiting on cel(" .. blocked .. ")"; status = bold .. plain
  elseif working > 0 then plain = "Calculating (" .. working .. ")…"; status = green .. plain
  else plain = "Ready"; status = dim .. plain end

  -- Fixed parts: band 1, Name Box 12, " ⋮ fx " 6, status band plain+2; the formula field takes the rest.
  local name = " " .. "cel(" .. sel .. ")"
  name = name .. string.rep(" ", 12 - width(name))
  local room = math.max(2, cols - 1 - width(name) - 6 - width(plain) - 2)
  formula = (formula or ""):gsub("%c", " ")
  if width(formula) > room - 2 then formula = prefix(formula, room - 3) .. "…" end

  io.write(ESC, "7", rows > 1 and (ESC .. "[2;" .. rows .. "r") or "", ESC, "[1;1H",
    band, " ", field, name, reset, band, rule, " ⋮ ", fx, "fx", reset, band, text, " ", formula,
    string.rep(" ", room - width(formula)), band, " ", status, " ", reset, ESC, "8")
  io.flush()
end

-- Redraws soon after a burst of events, as one draw.
local queued = false
local function soon()
  if queued then return end
  queued = true
  rex.after(0.02, function() queued = false; draw() end)
end

rex.on("session_view_changed", soon)
rex.on("terminal.process_changed", soon)
rex.on("terminal.program_status_changed", soon)
rex.on("terminal.program_status_removed", soon)

-- Resizes: the macro bar's terminal size, checked each second. And a full redraw every 10 seconds regardless.
local last_size
rex.every(1, function()
  local s = bar_id and rex.block.call(TERM, "size", { block_id = bar_id })
  local now = s and (s.rows .. "x" .. s.columns)
  if now ~= last_size then last_size = now; soon() end
end)
rex.every(10, draw)
draw()
