package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRegisterRoutesServesCheckout(t *testing.T) {
	mux := http.NewServeMux()
	RegisterRoutes(mux)

	req := httptest.NewRequest(http.MethodPost, "/checkout", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("POST /checkout = %d, want 200", rec.Code)
	}
}
