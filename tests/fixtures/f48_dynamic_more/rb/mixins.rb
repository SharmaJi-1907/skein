module Greeting
  def greet; end
end

module Finders
  def find_current; end

  def self.version; end
end

module Account2
  module Finders
    def self.version; end
  end

  class Probe
    def check
      ::Finders.version
      Finders.version
    end
  end
end
