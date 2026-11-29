package main

import (
	"net/http"
	"plugin"
	r "reflect"

	missing "example.invalid/uncached-brgo/client"
	items "example.test/service/cart"
)

type summer interface{ Sum() int }
type cartServer struct{}

func main() {
	var cart items.Cart
	var dispatch summer = &cart
	handlers := map[string]func() int{"total": items.Total}
	_ = items.Total()
	_ = items.Echo[int](8)
	_ = cart.Sum()
	_ = dispatch.Sum()
	_ = handlers["total"]()
	r.ValueOf(handler).Call(nil)
	plugin.Open("example")
	missing.Ping()
	http.HandleFunc("POST /x", handler)
	missing.RegisterCartServer(nil, &cartServer{})
}

func handler() {}
