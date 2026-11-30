package main

import (
	"testing"

	"example.com/regtotal/dep"
)

func TestDepDo(t *testing.T) {
	if dep.Do() != 1 {
		t.Fatal("dep")
	}
}
