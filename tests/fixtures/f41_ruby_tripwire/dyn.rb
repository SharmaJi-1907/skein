require_relative "other"
require ENV["PLUGIN"]

class Dyn
  def run(obj, name)
    obj.go
    send(name)
    public_send(:reopened_m)
    obj.send(:y)
    m = method(:run)
    m.call
    instance_eval("x")
    eval("helper")
    helper
    shadow = 1
    shadow
    reopened_m
    self.reopened_m
    Ghost.new.go
    registry[:key].call
    build.finish
  end

  def shadowed(helper)
    helper.call
    helper
  end

  def method_missing(name, *args)
    super
  end
end

class Ghost
  def method_missing(*) = nil

  def go
    spooky
    spooky()
  end
end

define_method(:made) { 1 }
Dyn.class_eval { def late; end }
klass = Object.const_get("Dyn")
klass.new.run(1, :go)
Point = Struct.new(:x)
Point.new(1).x
