package main

import "net/http"

type callbackID string

var routeName callbackID

func RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/callback", checkoutHandler)
	handlers := map[callbackID]func(){routeName: checkoutHandler}
	_ = handlers
	checkoutHandler()
}

func checkoutHandler() {}
