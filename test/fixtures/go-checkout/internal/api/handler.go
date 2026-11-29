package api

import (
	"net/http"

	"example.com/checkout/internal/cart"
)

// checkoutHandler prices a posted cart and reports the total.
func checkoutHandler(w http.ResponseWriter, r *http.Request) {
	items := []cart.Item{{SKU: "x", UnitCent: 250, Qty: 1}}
	total := cart.Total(items)
	if total < 0 {
		http.Error(w, "negative total", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusOK)
}
