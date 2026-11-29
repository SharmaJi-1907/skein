local M = {}

function M.run() return M.step() end
function M.step() return 1 end
function M.patched() return 2 end
M.patched = nil

local function a() end
local function b() end
a, b = b, a

function M.swap() a() end
function M.go() return M.patched() end

return M
