package com.demo

class Greeter(private val prefix: String) {
    fun greet(name: String): String = format(prefix, name)
}

fun format(a: String, b: String): String = "$a $b"
