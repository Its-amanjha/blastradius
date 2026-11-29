package cart

type Cart struct{}

func (*Cart) Sum() int      { return 5 }
func Total() int            { return 5 }
func Echo[T any](value T) T { return value }
