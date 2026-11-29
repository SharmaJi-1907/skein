module Shop
  class Base
    def save
      persist
    end

    def persist
      true
    end
  end
end
