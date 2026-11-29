package com.shop.service

import com.shop.model._
import scala.collection.mutable.ListBuffer

class Cart(audit: Audit) extends Pricing {
  private val items = ListBuffer[Item]()

  def add(item: Item): Unit = {
    items += item
    audit.record(item.name)
    touch()
  }

  private def touch(): Unit = {}

  def total(prices: Seq[Int]): Int = Tax(prices.sum)

  def checkout(): Int = {
    val free = Item.free("gift")
    add(free)
    items.foreach(i => log(i))
    total(items.map(_.price).toSeq)
  }

  private def log(i: Item): Unit = println(i)
}

class Audit {
  def record(msg: String): Unit = println(msg)
}
