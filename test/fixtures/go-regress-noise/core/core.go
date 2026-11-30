package core

// Item is what the cart holds.
type Item struct{ Name string }

// Writer is the interface the cart implements.
type Writer interface {
	Write(Item) error
}

// Cart implements Writer and is the type the scenario change touches.
type Cart struct{ items []Item }

// Total sums the cart.
func (c *Cart) Total() int {
	total := 0
	for range c.items {
		total++
	}
	return total
}

// Write implements Writer.
func (c *Cart) Write(item Item) error {
	c.items = append(c.items, item)
	return nil
}
