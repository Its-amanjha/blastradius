package dep

import "testing"

func TestDo(t *testing.T) {
	if Do() != 1 {
		t.Fatal("do")
	}
}
