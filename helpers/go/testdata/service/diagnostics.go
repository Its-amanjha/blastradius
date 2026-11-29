package main

import (
	web "net/http"
	"testing"

	"example.invalid/uncached-brgo/client"
	"example.test/service/cart"
)

func invalidUsage(t *testing.T) {
	web.ListenAndServe("", nil)
	client.Ping()
	t.Log("hello")
	cart.Missing()
	missingLocal()
	var quantity int = "wrong type"
	_ = quantity
}
