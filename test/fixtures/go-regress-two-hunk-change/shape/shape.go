package shape

// Describe returns a label for the given width and height.
func Describe(w, h int) string {
	if w <= 0 {
		return "empty"
	}
	if h <= 0 {
		return "empty"
	}
	if w == h {
		return "square"
	}
	return "rectangle"
}
