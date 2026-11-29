module example.com/app

go 1.22

require (
	github.com/gin-gonic/gin v1.9.1
	example.com/tools v0.0.0
	example.com/legacy v1.0.0
)

replace example.com/tools => ./tools
