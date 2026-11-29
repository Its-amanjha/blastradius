//go:build ignore

// Package loader lives in a directory whose name contains a space. No Go
// package can live there: `go list` and `go vet` reject any import path with a
// space, so this file is excluded by the build tag and discovery sees it while
// the toolchain does not. See test/fixtures/go-README.md.
package loader

// Load reads a data file that ships with the binary.
func Load() string {
	return "loaded"
}
