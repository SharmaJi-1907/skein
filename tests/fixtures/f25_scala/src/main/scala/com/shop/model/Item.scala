package com.shop.model

case class Item(name: String, price: Int) {
  def discounted(pct: Int): Item = copy(price = price - price * pct / 100)
}

object Item {
  def free(name: String): Item = Item(name, 0)
}
