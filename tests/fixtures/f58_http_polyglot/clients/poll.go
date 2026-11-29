package clients

import "net/http"

func poll() {
	http.Get("http://api/v1/users/3")
	http.Get("http://api/healthz")
	http.Get("http://api/users/3") // near miss: the route lives under the /v1 group
}
