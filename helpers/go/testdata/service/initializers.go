package main

var globalHandlers = map[string]func(){"a": doA}
var left, right = doA, doB
var tupleLeft, tupleRight = makePair()

const (
	base    = 1
	initial = base + 1
	repeated
)

func doA()                       {}
func doB()                       {}
func makePair() (func(), func()) { return doA, doB }
