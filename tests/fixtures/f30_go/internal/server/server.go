package server

import (
	"net/http"

	"github.com/fatih/color"
	"github.com/gin-gonic/gin"

	"example.com/app/internal/store"
	old "example.com/legacy/old"
	"example.com/tools/fmtx"
)

type Server struct {
	db     store.DB
	router *gin.Engine
	hooks  map[string]func()
}

func New(db store.DB) *Server {
	s := &Server{db: db}
	s.routes()
	return s
}

func (s *Server) routes() {
	http.HandleFunc("/health", health)
	http.HandleFunc("/items", s.listItems)
	r := gin.Default()
	r.GET("/api/items", s.listItems)
	s.register()
}

func (s *Server) Run() error {
	defer s.close()
	go s.worker()
	v, _ := s.db.Get("k")
	fmtx.Pretty(v)
	old.Legacy()
	return nil
}

func (s *Server) close() {}

func (s *Server) worker() {
	platformInit()
	color.New(0) // required only by the tools module of the same go.work workspace
}

func health(w http.ResponseWriter, r *http.Request) {}
