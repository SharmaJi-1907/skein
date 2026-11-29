package main

import (
	"log"

	"example.com/app/internal/server"
	"example.com/app/internal/store"
)

func main() {
	db := store.Open("mem")
	srv := server.New(db)
	if err := srv.Run(); err != nil {
		log.Fatal(err)
	}
}

func init() { log.SetFlags(0) }
