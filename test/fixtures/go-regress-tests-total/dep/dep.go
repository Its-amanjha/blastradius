package dep

// Do returns the value of the internal helper.
func Do() int {
	return helper()
}

func helper() int {
	return 1
}
