package main

import r "reflect"

type localReceiver struct{}

func (localReceiver) Method(int)     {}
func (localReceiver) Call([]r.Value) {}

func reflectionCases(value r.Value) {
	r.DeepEqual(1, 2)
	r.TypeOf(1)
	r.ValueOf(handler).Call(nil)
	fn := r.ValueOf(handler)
	fn.CallSlice(nil)
	fn.MethodByName("Run").Call(nil)
	value.Method(0)
	r.TypeOf(value).MethodByName("Run")
	localReceiver{}.Method(0)
	localReceiver{}.Call(nil)
}
