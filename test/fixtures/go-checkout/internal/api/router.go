package api

import "net/http"

// RegisterRoutes wires the HTTP surface onto mux. The pattern is Go 1.22
// method-plus-path, stdlib net/http only.
func RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /checkout", checkoutHandler)
}
