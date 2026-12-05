-- Opens the Rexcel workbook: a Rex session with one sheet, the macro bar over the cels.
-- The log runs in a detached block of the same session, so Rex keeps it alive; or, with nolog=true, under launchd
-- outside Rex (rexcel daemon), and then this never starts or retypes a log block.
-- select=false leaves the app's selected session alone (log reruns this after a Rex server restart).
-- session names the Rex session (default rexcel); env is put before each command it types (a scratch workbook's
-- REXCEL_HOME and REXCEL_SESSION). Every cel is an ordinary one: none starts an agent of its own.
-- Returns {session_id, created}: created when this made the session (rexcel open then sizes it: tidy.lua).
--   macro
--   0.1 | 1.1
--   0.0 | 1.0
local rexcel = (rex.args.env and rex.args.env ~= "" and (rex.args.env .. " ") or "") .. rex.args.dir .. "/rexcel"
-- A block's command running rexcel SUB: its argv, through sh only when env must be set.
local function argv(sub)
  if rex.args.env and rex.args.env ~= "" then return { "/bin/sh", "-c", rexcel .. " " .. sub } end
  return { rexcel, sub }
end
local LABEL = rex.args.session or "rexcel"
local SHELL = "com.superlogical.terminal.shell"
local L = rex.layout

local function cel(label, command)
  local b = L.block{ flavor = SHELL, options = { cwd = rex.args.cwd, command = command } }
  b.block.label = label
  return b
end

local session_id, created
for _, s in ipairs(rex.call("session.list", {}).sessions) do
  if s.label == LABEL then session_id = s.session_id end
end

-- Rex restores blocks as plain shells after it restarts. Retypes a block's command when its own login shell
-- (argv0 "-zsh") is in the foreground, i.e. nothing is running in it.
local function restart(label, command, id)
  for _, b in ipairs(rex.session.list_blocks{ session_id = session_id }.blocks) do
    if b.label == label or b.block_id == id then
      -- rex.call, not rex.block.call: the latter uses the script's own session, which is not this one at login.
      local target = { session_id = session_id, block_id = b.block_id }
      local p = rex.call("com.superlogical.terminal.process", { session_id = session_id, block_id = b.block_id, args = {} })
      local fg = p and p.foreground
      if fg and (fg.argv0 or ""):sub(1, 1) == "-" then
        target.args = { data = command .. "\r" }
        rex.call("com.superlogical.terminal.write", target)
      end
    end
  end
end

if session_id then
  rex.session.attach{ session_id = session_id }
  restart("macro", rexcel .. " macro")
  if not rex.args.nolog then restart("log", rexcel .. " serve") end
else
  local cels = L.vertical(0.5,
    L.horizontal(0.5, cel("0.1"), cel("1.1")),
    L.horizontal(0.5, cel("0.0"), cel("1.0")))
  local s, err = rex.call("session.create", {
    label = LABEL,
    initial_windows = { { window_label = "sheet", layout = L.vertical(0.1, cel("macro", argv("macro")), cels) } },
  })
  if err ~= nil then error(err, 0) end
  session_id, created = s.session_id, true
  rex.session.attach{ session_id = session_id }
  if not rex.args.nolog then
    local _, err2 = rex.session.new_block{
      session_id = session_id, flavor = SHELL, label = "log",
      options = { cwd = rex.args.cwd, command = argv("serve") },
    }
    if err2 ~= nil then error(err2, 0) end
  end
end

-- Best-effort: from outside Rex (e.g. at login) this needs Remote Control on in Rex's settings.
if rex.args.select ~= false then pcall(rex.client.queue, "session.select", { session_id = session_id }) end
return { session_id = session_id, created = created or false }
