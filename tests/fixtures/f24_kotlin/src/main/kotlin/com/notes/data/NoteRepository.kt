package com.notes.data

import com.notes.model.Note

interface NoteRepository {
    fun all(): List<Note>
    fun save(note: Note)
}

class MemoryRepository : NoteRepository {
    private val notes = mutableListOf<Note>()

    override fun all(): List<Note> = notes

    override fun save(note: Note) {
        notes.add(note)
        log("saved ${note.id}")
    }

    private fun log(msg: String) = println(msg)

    companion object {
        fun create(): MemoryRepository = MemoryRepository()
    }
}
