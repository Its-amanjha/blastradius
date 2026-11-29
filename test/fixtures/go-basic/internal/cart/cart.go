// Package cart holds the pricing rules for a shopping cart.
package cart

// Item is one line of a cart.
type Item struct {
	SKU      string
	UnitCent int
	Qty      int
}

// Pricer is implemented by anything that can quote a unit price.
type Pricer interface {
	Price() int
}

// FixedPrice quotes every unit at the same price.
type FixedPrice struct {
	Cent int
}

// Price implements Pricer.
func (f FixedPrice) Price() int {
	return f.Cent
}

// LineTotal returns the cost of one line, in cents.
func LineTotal(it Item) int {
	return it.UnitCent * it.Qty
}

// Total returns the cost of a whole cart, in cents.
func Total(items []Item) int {
	sum := 0
	for _, it := range items {
		sum += LineTotal(it)
	}
	return sum
}
