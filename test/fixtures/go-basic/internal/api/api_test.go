package api

import (
	"testing"

	"example.com/basic/internal/cart"
)

func TestCheckout(t *testing.T) {
	items := []cart.Item{{SKU: "b", UnitCent: 100, Qty: 3}}
	if got := Checkout(items); got != 300 {
		t.Fatalf("Checkout = %d, want 300", got)
	}
}

func TestUnitPrice(t *testing.T) {
	if got := UnitPrice(cart.FixedPrice{Cent: 7}); got != 7 {
		t.Fatalf("UnitPrice = %d, want 7", got)
	}
}

func TestCallDynamic(t *testing.T) {
	if got := CallDynamic(func() int { return 9 }); got != 9 {
		t.Fatalf("CallDynamic = %d, want 9", got)
	}
}
