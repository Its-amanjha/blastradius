package main

import (
	"fmt"

	"example.com/noise/core"
)

// dispatch is not a dependent of the change, but the cart is one of the writers
// it can be handed, so this call site is on the change's path.
func dispatch(w core.Writer) error {
	return w.Write(core.Item{Name: "x"})
}

func main() {
	c := &core.Cart{}
	_ = dispatch(c)
	fmt.Println(c.Total())
}
