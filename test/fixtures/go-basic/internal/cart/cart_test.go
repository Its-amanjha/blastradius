package cart

import "testing"

func TestTotal(t *testing.T) {
	items := []Item{{SKU: "a", UnitCent: 250, Qty: 2}}
	if got := Total(items); got != 500 {
		t.Fatalf("Total = %d, want 500", got)
	}
}

func TestLineTotal(t *testing.T) {
	if got := LineTotal(Item{UnitCent: 3, Qty: 4}); got != 12 {
		t.Fatalf("LineTotal = %d, want 12", got)
	}
}

func TestFixedPrice(t *testing.T) {
	f := FixedPrice{Cent: 5}
	if got := f.Price(); got != 5 {
		t.Fatalf("Price = %d, want 5", got)
	}
}
