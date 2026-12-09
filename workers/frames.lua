-- One cel's screen as a stream, for sheet.ts's /api/cel/stream: `rex do -s rexcel frames.lua --args '{"block":ID}'`
-- prints one JSON line per change, read in-process (no `rex` process per frame): {"type":"frame",cols,rows,vt,truncated},
-- {"type":"status",status} (the root record), {"type":"gone"} and then stops. Fast (FAST s) while the screen moves,
-- every SLOW s once it has held still MOVING s. Rex 1.0.1's own stream (data.connect) has no documented wire format.
local TERM = "com.superlogical.terminal"
local FAST, SLOW, MOVING, SIZE_EVERY, MAX_VT = 0.033, 0.5, 2, 2, 900000
local id = rex.args.block
local n = 0 -- ticks of FAST s: the clock (no wall clock in Rex Lua finer than a second)
local function now() return n * FAST end
local last_vt, last_status, cols, rows
local moved, polled, sized, misses = -1e9, -1e9, -1e9, 0
local function emit(t) print(rex.json.encode(t)); io.stdout:flush() end
local function root(records) -- the record with no id (sheet.ts rootStatus)
  for _, r in ipairs(records or {}) do
    if not r.id then return { state = r.state, kind = r.kind, app = r.app, msg = r.msg or r.title, at = r.updated_at } end
  end
end
rex.every(FAST, function()
  n = n + 1
  local t = now()
  if t - moved > MOVING and t - polled < SLOW then return end
  polled = t
  if t - sized >= SIZE_EVERY or not cols then
    sized = t
    local ok, size = pcall(rex.block.call, TERM, "size", { block_id = id })
    if not ok or not size then
      misses = misses + 1
      if misses >= 3 then emit({ type = "gone" }); rex.stop() end
      return
    end
    misses = 0
    if size.columns ~= cols or size.rows ~= rows then cols, rows, last_vt = size.columns, size.rows, nil end
    local ok2, st = pcall(rex.block.call, TERM, "program_status", { block_id = id })
    local s = ok2 and st and root(st.records) or nil
    local js = rex.json.encode(s or {})
    if js ~= last_status then last_status = js; emit({ type = "status", status = s }) end
  end
  local ok, r = pcall(rex.block.call, TERM, "format", { block_id = id, format = "vt", extra_cursor = true, extra_modes = true, max_bytes = MAX_VT })
  if ok and r and type(r.content) == "string" and r.content ~= last_vt then
    last_vt, moved = r.content, t
    emit({ type = "frame", cols = cols, rows = rows, vt = r.content, truncated = r.id ~= nil })
  end
end)
