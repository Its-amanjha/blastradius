package b

import "example.com/thing/go/a"

func B() int {
	return a.A() + 1
}
