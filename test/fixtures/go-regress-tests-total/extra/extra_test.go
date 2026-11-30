package extra

import "testing"

func TestLabel(t *testing.T) {
	if Label() != "extra" {
		t.Fatal("label")
	}
}
