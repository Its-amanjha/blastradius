package cart

// Item is one line of a cart.
type Item struct {
	SKU      string
	UnitCent int
	Qty      int
}

// Cart is a list of lines that can price itself.
type Cart struct {
	Items []Item
}

// LineTotal returns the cost of one line, in cents.
func LineTotal(it Item) int {
	return it.UnitCent * it.Qty
}

// Total returns the cost of the items, in cents.
func Total(items []Item) int {
	sum := 0
	for _, it := range items {
		sum += LineTotal(it)
	}
	return sum
}

// Sum returns the cart's cost by delegating to Total.
func (c *Cart) Sum() int {
	return Total(c.Items)
}
