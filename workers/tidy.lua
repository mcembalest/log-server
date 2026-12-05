-- The sheet's layout, sized once (rexcel tidy; rexcel open runs it on a workbook it creates). Idempotent: a border
-- already where it belongs is left alone. Two borders, moved with Rex's own session.resize_pane:
--   1. The macro bar is one row: the formula bar (bar.lua), the macro> prompt sharing it while focused.
--   2. cel(.1), the full-width cel over the rest of the sheet (cel(.0)), is a worker cel's height: the median of the
--      cels under it, as they will be once it has given them its room. If cel(.1) was split, there is no such cel
--      and nothing to do.
-- Rows come from rects: the window's height in rows is a measured cel's rows over its rect's height (Rex sizes a
-- terminal only for a client that shows it, so the tallest cel that has a size is used).
--   rex do -s SESSION tidy.lua            prints what it moved, or "tidy: nothing to do"
local TERM = "com.superlogical.terminal"
local CEL = "^[01]*%.[01]*$"

local labels = {}
for _, b in ipairs(rex.session.list_blocks{}.blocks) do labels[b.block_id] = b.label end

-- The window holding the macro bar, and its tiled layout (with rects: [x, y, w, h] fractions of the window).
local layout
for _, w in ipairs(rex.session.view{}.windows) do
  for _, l in ipairs(w.layers) do
    if l.layout then
      local function has(n) return n.block_id and labels[n.block_id] == "macro" or (n.split and (has(n.split.before) or has(n.split.after))) end
      if has(l.layout) then layout = l.layout end
    end
  end
end
if not layout then print("tidy: no macro bar in this session"); return end

local function leaves(n, out)
  out = out or {}
  if n.block_id then out[#out + 1] = n
  elseif n.split then leaves(n.split.before, out); leaves(n.split.after, out) end
  return out
end

-- The window's height in rows, from the tallest cel Rex has sized.
local total
local tallest = 0
for _, n in ipairs(leaves(layout)) do
  local s = rex.block.call(TERM, "size", { block_id = n.block_id })
  local h = n.rect and n.rect[4] or 0
  if s and (s.rows or 0) > 0 and h > tallest and labels[n.block_id] ~= "macro" then tallest, total = h, s.rows / h end
end
if not total then print("tidy: no cel has a size yet"); return end

local moved = {}
local function resize(before, after, ratio, current, why)
  -- Within a quarter row of where it belongs: leave it (resize_pane always raises the revision).
  if math.abs(ratio - current) * total < 0.25 then return end
  local _, err = rex.call("session.resize_pane", { session_id = rex.session_id, direction = "vertical",
    before_block_id = before, after_block_id = after, ratio = ratio })
  if err ~= nil then error(err, 0) end
  moved[#moved + 1] = why
end

-- 1. The macro bar: the root split, macro bar before (above) the sheet. Scaled from its rows now to 1.5, which Rex
-- rounds to one (a pane's border takes some of it, so a bar still 2 rows tall is shrunk again on the next run). Left
-- alone at 1 row, and while its size doesn't match its rect yet (the app hasn't resized it since the last move).
local root = layout.split
if root and root.direction == "vertical" and root.before.block_id and labels[root.before.block_id] == "macro" then
  local s = rex.block.call(TERM, "size", { block_id = root.before.block_id })
  local rows = s and s.rows or 0
  if rows > 1 and math.abs(rows - root.ratio * total) <= 1 then
    resize(root.before.block_id, leaves(root.after)[1].block_id, root.ratio * 1.5 / rows, root.ratio, "the macro bar to 1 row")
  elseif rows > 1 then
    moved[#moved + 1] = "the macro bar's size hasn't caught up with its pane yet: run tidy again"
  end
end

-- 2. cel(.1): a vertical split with the leaf cel(.1) before (above) the rest, cel(.0).
local function find(n)
  local s = n.split
  if not s then return end
  if s.direction == "vertical" and s.before.block_id and labels[s.before.block_id] == ".1" then return s end
  return find(s.before) or find(s.after)
end
local dot = find(layout)
if dot then
  local hs = {}
  for _, n in ipairs(leaves(dot.after)) do
    if (labels[n.block_id] or ""):match(CEL) then hs[#hs + 1] = n.rect[4] end
  end
  table.sort(hs)
  if #hs > 0 then
    local m = #hs % 2 == 1 and hs[(#hs + 1) / 2] or (hs[#hs / 2] + hs[#hs / 2 + 1]) / 2
    -- The rest of the sheet (h0) scales by what cel(.1) gives up, so for cel(.1) to end at the median (m) the split's
    -- ratio is m / (h0 + m); the same ratio again once it has (the median scales with h0).
    local h0 = dot.after.rect[4]
    -- Rows, not fractions, for the "already there" test: the split's space is cel(.1) and cel(.0) together.
    local space = dot.before.rect[4] + h0
    local saved = total
    total = total * space
    resize(dot.before.block_id, leaves(dot.after)[1].block_id, m / (h0 + m), dot.ratio,
      string.format("cel(.1) to a worker cel's height (%.0f rows)", m / (h0 + m) * space * saved))
    total = saved
  end
end

print(#moved > 0 and ("tidy: " .. table.concat(moved, "; ")) or "tidy: nothing to do")
