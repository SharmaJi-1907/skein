local M = {}

local function clean(s)
  return s:gsub("^%s+", "")
end

function M.trim(s)
  return clean(s)
end

function M.join(a, b)
  return M.trim(a) .. M.trim(b)
end

return M
