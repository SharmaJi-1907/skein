local mod = require(os.getenv("MOD"))
local a = require "dup"

local function helper() end

local function run(obj, helper, name)
  obj:go()
  obj.go()
  helper()
  obj[name]()
  _G[name]()
  local fn = loadstring("return 1")
  fn()
  load("x")()
  dofile(name)
  mod.thing()
  twice()
  a.call()
  getmetatable(obj).__index.go()
end

local Proto = {}
function Proto.plain()
  self:go()
end

local swapped = function() end
swapped = nil
swapped()
run(1, 2, 3)
