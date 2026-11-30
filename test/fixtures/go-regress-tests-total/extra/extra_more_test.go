package extra

import "testing"

func TestLabelIsNotEmpty(t *testing.T) {
	if Label() == "" {
		t.Fatal("empty label")
	}
}
