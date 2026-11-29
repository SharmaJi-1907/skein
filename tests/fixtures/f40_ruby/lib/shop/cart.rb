require_relative "base"
require_relative "loggable"
require "shop/pricing"

module Shop
  class Cart < Base
    include Loggable
    attr_reader :items

    def initialize
      @items = []
      @pricer = Pricing.new
    end

    def add(item)
      @items << item
      touch
      log("added")
      self
    end

    def total
      @pricer.sum(items)
    end

    def save
      validate!
      super
    end

    def validate!
      raise ArgumentError, "empty" if @items.empty?
    end

    def touch; end

    class << self
      def build(*xs)
        cart = new
        xs.each { |x| cart.add(x) }
        cart
      end
    end
  end
end
