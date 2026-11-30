package router

// Context is a tiny stand-in for a request context.
type Context struct {
	Code int
}

type errorString string

// Error implements the error interface.
func (e errorString) Error() string { return string(e) }

// NotFound is the error the 404 handler returns.
var NotFound = errorString("not found")

// handleNotFound answers requests that matched no route.
func handleNotFound(c *Context) error {
	c.Code = 404
	return NotFound
}

// DefaultHandler returns the router's 404 handler.
func DefaultHandler() func(*Context) error {
	return handleNotFound
}
