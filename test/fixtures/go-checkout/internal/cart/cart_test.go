package cart

import "testing"

func TestLineTotal(t *testing.T) {
	if got := LineTotal(Item{UnitCent: 250, Qty: 2}); got != 500 {
		t.Fatalf("LineTotal = %d, want 500", got)
	}
}

func TestTotal(t *testing.T) {
	items := []Item{{SKU: "a", UnitCent: 100, Qty: 1}, {SKU: "b", UnitCent: 50, Qty: 2}}
	if got := Total(items); got != 200 {
		t.Fatalf("Total = %d, want 200", got)
	}
}

func TestCartSum(t *testing.T) {
	c := &Cart{Items: []Item{{SKU: "c", UnitCent: 75, Qty: 4}}}
	if got := c.Sum(); got != 300 {
		t.Fatalf("Sum = %d, want 300", got)
	}
}
