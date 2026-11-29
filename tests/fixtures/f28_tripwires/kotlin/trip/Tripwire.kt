package trip

import trip.a.*
import trip.b.*

interface Shape {
    fun area(): Double
}

class Sq : Shape {
    override fun area() = 1.0
}

fun make(): Shape = Sq()

class Host {
    fun helper() {}

    fun go(s: Shape, any: Any, cb: () -> Unit) {
        s.area()
        val v = make()
        v.area()
        make().area()
        any.javaClass.getMethod("area").invoke(any)
        cb()
        Helper.help()
        over(1)
        over("x")
        val f = { helper() }
        with(StringBuilder()) {
            append("x")
            helper()
        }
        f()
    }

    fun over(x: Int) {}

    fun over(x: String) {}
}

fun shadow(make: () -> Shape) {
    make()
}
