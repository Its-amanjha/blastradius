// Package api adapts the cart for callers that only speak numbers.
package api

import (
	"reflect"

	"example.com/basic/internal/cart"
)

// Checkout prices a cart through the cart package.
func Checkout(items []cart.Item) int {
	return cart.Total(items)
}

// UnitPrice asks an interface value for its unit price. The concrete method
// behind the interface cannot be proven statically.
func UnitPrice(p cart.Pricer) int {
	var priced cart.Pricer = p
	return priced.Price()
}

// CallDynamic invokes a function through reflect, which static analysis cannot
// follow.
func CallDynamic(f func() int) int {
	out := reflect.ValueOf(f).Call(nil)
	return int(out[0].Int())
}
