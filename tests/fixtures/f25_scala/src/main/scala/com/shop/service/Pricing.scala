package com.shop.service

trait Pricing {
  def total(items: Seq[Int]): Int
  def describe(n: Int): String = s"total $n"
}

object Tax {
  def apply(amount: Int): Int = amount + amount / 10
}
