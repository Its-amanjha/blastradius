// Package broken does not parse: `go vet ./...` must report this package and
// only this package. The run must survive the file.
package broken

func Missing( {
	return 0
}
