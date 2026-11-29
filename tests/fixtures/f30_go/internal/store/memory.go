package store

type Memory struct {
	Base
	data map[string]string
}

func NewMemory(name string) *Memory {
	m := &Memory{Base: Base{name: name}, data: map[string]string{}}
	m.init()
	return m
}

func (m *Memory) init() { m.data["x"] = m.Name() }

func (m *Memory) Get(key string) (string, error) {
	m.touch()
	return m.data[key], nil
}

func (m *Memory) Put(key, value string) error {
	m.data[key] = value
	helper()
	return nil
}

func (m *Memory) touch() {}

// Fresh is typed through new(T).
func Fresh() {
	m := new(Memory)
	m.touch()
}
