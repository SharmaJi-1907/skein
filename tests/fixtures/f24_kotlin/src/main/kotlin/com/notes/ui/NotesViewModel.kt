package com.notes.ui

import com.notes.data.MemoryRepository
import com.notes.data.NoteRepository
import com.notes.data.syncAll
import com.notes.model.*

class NotesViewModel(private val repo: NoteRepository) {
    fun add(title: String) {
        val note = Note(1, title)
        if (note.isEmpty()) return
        repo.save(note)
        refresh()
        syncAll(repo)
        listOf(note).forEach { render(it) }
        note.summary()
    }

    private fun refresh() {}

    private fun render(n: Note) {}

    fun onClick() = handle(::onTap)

    private fun handle(cb: () -> Unit) = cb()

    private fun onTap() {}
}

fun main() {
    val vm = NotesViewModel(MemoryRepository.create())
    vm.add("hello")
}
