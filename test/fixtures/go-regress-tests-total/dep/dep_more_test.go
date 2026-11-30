package dep

import "testing"

func TestHelperIsOne(t *testing.T) {
	if helper() != 1 {
		t.Fatal("helper")
	}
}
