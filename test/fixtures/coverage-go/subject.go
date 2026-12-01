package payment

type gateway interface {
	charge() int
}

type card struct{}

func (card) charge() int {
	return 9
}

func Checkout() int {
	var handler gateway = card{}
	return handler.charge()
}
