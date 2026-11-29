require "sinatra"
require "net/http"
require_relative "lib/shop"

def fetch_remote
  Net::HTTP.get(URI("http://inventory.local/api/stock"))
end

get "/cart" do
  Shop::Cart.build(1, 2).total
end

post "/cart/items", provides: "json" do
  fetch_remote
end

if __FILE__ == $0
  fetch_remote
end
