package store

import "fmt"

// DB is what the server talks to.
type DB interface {
	Get(key string) (string, error)
	Put(key, value string) error
}

type Base struct{ name string }

func (b *Base) Name() string { return b.name }

func Open(name string) DB {
	m := NewMemory(name)
	fmt.Println("open", name)
	return m
}

func helper() int { return 1 }
