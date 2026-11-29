require "json"
require_relative "shop/cart"

module Shop
  VERSION = "1.0"

  def self.summary(cart)
    JSON.generate(total: cart.total)
  end
end
