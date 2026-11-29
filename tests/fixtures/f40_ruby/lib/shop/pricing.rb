module Shop
  class Pricing
    def sum(items)
      items.sum { |i| Pricing.price_of(i) }
    end

    def self.price_of(item)
      item.price
    end
  end
end
