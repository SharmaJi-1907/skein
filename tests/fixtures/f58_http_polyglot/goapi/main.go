package main

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

func getUser(c *gin.Context) {}

func health(w http.ResponseWriter, r *http.Request) {}

func main() {
	r := gin.Default()
	v1 := r.Group("/v1")
	v1.GET("/users/:id", getUser)
	http.HandleFunc("GET /healthz", health)
}
