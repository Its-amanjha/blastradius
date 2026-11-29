// Command server starts the checkout service.
package main

import (
	"net/http"

	"example.com/checkout/internal/api"
)

func main() {
	mux := http.NewServeMux()
	api.RegisterRoutes(mux)
	if err := http.ListenAndServe(":8080", mux); err != nil {
		panic(err)
	}
}
