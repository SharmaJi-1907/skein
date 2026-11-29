package server

import "net/http"

func (s *Server) listItems(w http.ResponseWriter, r *http.Request) {
	s.db.Put("a", "b")
}

func (s *Server) register() { s.hooks["x"] = health }
