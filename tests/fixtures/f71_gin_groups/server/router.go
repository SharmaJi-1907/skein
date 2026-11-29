package server

import "github.com/gin-gonic/gin"

const authKey = "auth"

func Create() *gin.Engine {
	g := gin.New()
	g.GET("/version", Version)
	api := g.Group("/api")
	{
		api.GET("/items", ListItems)
	}
	admin := g.Group("/admin")
	{
		admin.DELETE("/items/:id", DeleteItem)
	}
	g.Group("/user").Use(Auth).POST("", CreateUser)
	return g
}

func Version(c *gin.Context) {}

func ListItems(c *gin.Context) {
	_ = c.Request.Header.Get("Authorization")
	_ = c.Request.URL.Query().Get("token")
	if v, ok := c.Get(authKey); ok {
		_ = v
	}
}

func DeleteItem(c *gin.Context) {}

func CreateUser(c *gin.Context) {}

func Auth(c *gin.Context) {}
