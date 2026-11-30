package main

import "example.com/regtype/cfg"

func main() {
	out := &cfg.Options{}
	cfg.Apply(cfg.Config{Name: "svc", Port: 8080}, out)
	_ = out
}
