package trip

import trip.a._
import trip.b._

trait Shape {
  def area(): Double
}

class Sq extends Shape {
  def area(): Double = 1.0
}

object Factory {
  def make(): Shape = new Sq()
}

class Host {
  def over(x: Int): Unit = {}

  def over(x: String): Unit = {}

  def go(s: Shape, any: Any, cb: () => Unit): Unit = {
    s.area()
    val v = Factory.make()
    v.area()
    Factory.make().area()
    any.getClass.getMethod("area").invoke(any)
    cb()
    Helper.help()
    over(1)
    over("x")
    val f = () => over(2)
    f()
  }
}
