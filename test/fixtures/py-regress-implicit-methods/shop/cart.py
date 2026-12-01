"""A cart reached through protocols: repr, str, equality, length, iteration, one operator."""


class Money:
    def __init__(self, cents: int) -> None:
        self.cents = cents

    def __repr__(self) -> str:
        return "Money(%d)" % self.cents

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Money) and other.cents == self.cents


class Cart:
    def __init__(self, items: list) -> None:
        self.items = items

    def __len__(self) -> int:
        return len(self.items)

    def __iter__(self):
        return iter(self.items)

    def __getitem__(self, index):
        return self.items[index]

    def __add__(self, other):
        return Cart(self.items + other.items)

    def __str__(self) -> str:
        return "Cart with %d items" % len(self.items)


def describe(cart: Cart) -> str:
    return f"{cart}"


def same(left: Money, right: Money) -> bool:
    return left == right


def total_count(cart: Cart) -> int:
    return len(cart)


def first_item(cart: Cart) -> object:
    return cart[0]


def merge(left: Cart, right: Cart) -> Cart:
    return left + right


def empty(cart: Cart) -> bool:
    return not cart


def report(cart: Cart, money: Money) -> None:
    print(cart)
    print(repr(money))


def head(cart: Cart):
    for item in cart:
        yield item
