package main

import "example.com/noise/core"

// Four interfaces that nothing in this module implements: their call sites
// cannot reach the cart.
type Sink interface {
	Push(core.Item) error
}

type Source interface {
	Pull() (core.Item, error)
}

type Runner interface {
	Run() error
}

type Pinger interface {
	Ping() error
}

func job01(s Sink) error { return s.Push(core.Item{Name: "01"}) }

func job02(s Sink) error { return s.Push(core.Item{Name: "02"}) }

func job03(s Sink) error { return s.Push(core.Item{Name: "03"}) }

func job04(s Sink) error { return s.Push(core.Item{Name: "04"}) }

func job05(s Sink) error { return s.Push(core.Item{Name: "05"}) }

func job06(s Source) error {
	_, err := s.Pull()
	return err
}

func job07(s Source) error {
	_, err := s.Pull()
	return err
}

func job08(s Source) error {
	_, err := s.Pull()
	return err
}

func job09(s Source) error {
	_, err := s.Pull()
	return err
}

func job10(s Source) error {
	_, err := s.Pull()
	return err
}

func job11(r Runner) error { return r.Run() }

func job12(r Runner) error { return r.Run() }

func job13(r Runner) error { return r.Run() }

func job14(r Runner) error { return r.Run() }

func job15(r Runner) error { return r.Run() }

func job16(p Pinger) error { return p.Ping() }

func job17(p Pinger) error { return p.Ping() }

func job18(p Pinger) error { return p.Ping() }

func job19(p Pinger) error { return p.Ping() }

func job20(p Pinger) error { return p.Ping() }
