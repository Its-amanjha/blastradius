package router

import "testing"

type testApp struct{}

func (a *testApp) GET(path string, h func(*Context) error) {}

func TestHandleNotFound(t *testing.T) {
	c := &Context{}
	if err := DefaultHandler()(c); err != nil || c.Code != 404 {
		t.Fatal("not found handler")
	}
}

func TestRegisterInTest(t *testing.T) {
	a := &testApp{}
	a.GET("/", handleNotFound)
}
