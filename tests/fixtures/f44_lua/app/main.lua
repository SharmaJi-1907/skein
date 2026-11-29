local util = require("app.util")
local models = require "app.models"
local cjson = require("cjson")

local function handler(req)
  log_line(util.join(req.a, req.b))
  return cjson.encode({ ok = util.trim(req.a) })
end

local app = { routes = {} }
function app:get(path, fn)
  self.routes[path] = fn
end

app:get("/api/items", handler)
ngx.say("ready")
local d = models.Dog
d:fetch()
local f = loadstring("return 1")
f()
