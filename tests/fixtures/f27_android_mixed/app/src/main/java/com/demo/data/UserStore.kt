package com.demo.data

import com.demo.Logger

class UserStore {
    private var current: String = ""

    fun load(id: String) {
        current = id
        Logger.log("load $id")
    }

    fun name(): String = current
}
