package b

import "example.com/moda"

func B() int {
	return a.A() + 1
}
