package pricing

func Total() int { return 1 }

type Receipt struct{}

func (Receipt) Format() string { return "receipt" }
