package com.notes.data

fun syncAll(repo: NoteRepository) {
    repo.all().forEach { println(it) }
}
