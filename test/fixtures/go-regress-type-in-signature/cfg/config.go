package cfg

// Config holds the values Apply copies into Options.
type Config struct {
	Name string
	Port int
}

// Options is the target of Apply.
type Options struct {
	Name string
	Port int
}

// Apply copies Config into Options.
func Apply(c Config, out *Options) {
	out.Name = c.Name
	out.Port = c.Port
}
