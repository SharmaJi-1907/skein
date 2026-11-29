local function f(items, limit)
  local total = 0
  for i, it in ipairs(items) do
    if it < 0 then
      goto continue
    elseif it > limit then
      break
    else
      total = total + it
    end
    ::continue::
  end
  return total
end
