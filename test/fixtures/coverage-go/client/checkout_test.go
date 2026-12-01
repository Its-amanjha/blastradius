package client

import (
	"testing"

	payment "example.com/coverage-go"
)

func TestCheckout(t *testing.T) {
	if got := payment.Checkout(); got != 9 {
		t.Fatalf("Checkout() = %d", got)
	}
}
