package com.notes.data

import com.notes.model.Note
import retrofit2.http.GET
import retrofit2.http.Path

interface NotesApi {
    @GET("/notes/{id}")
    suspend fun fetch(@Path("id") id: Long): Note
}
