package com.notes.model

data class Note(val id: Long, val title: String) {
    fun summary(): String = title.take(20)
}

fun Note.isEmpty(): Boolean = title.isBlank()
