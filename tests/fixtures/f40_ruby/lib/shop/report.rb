module Shop
  class Report
    def render
      Cart.new.total
      Formatter.fmt(Shop.summary(Cart.build))
    end
  end
end
