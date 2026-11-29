package server

import "testing"

func TestRun(t *testing.T) {
	s := New(nil)
	s.Run()
}
