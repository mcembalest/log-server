-- A detached block's size, for sheet.ts's POST /api/cel/:block/size: `rex do -s rexcel resize.lua --args
-- '{"block":ID,"cols":C,"rows":R}'`. Rex applies a resize only from the block's owner (the Mac app, for a block it once
-- showed), so this claims the block for its own client first, then resizes; prints the size after as JSON.
local TERM = "com.superlogical.terminal"
local a = rex.args
pcall(rex.call, "session.own_block", { session_id = rex.session_id, block_ids = { a.block } })
pcall(rex.block.call, TERM, "resize", { block_id = a.block, columns = a.cols, rows = a.rows })
local ok, s = pcall(rex.block.call, TERM, "size", { block_id = a.block })
print(rex.json.encode(ok and s and { cols = s.columns, rows = s.rows } or {}))
