local Animal = {}
Animal.__index = Animal

function Animal.new(name)
  local self = setmetatable({}, Animal)
  self.name = name
  return self
end

function Animal:speak()
  return self:sound()
end

function Animal:sound()
  return "..."
end

local Dog = setmetatable({}, {__index = Animal})
Dog.__index = Dog

function Dog:fetch()
  return self:speak()
end

return { Animal = Animal, Dog = Dog }
