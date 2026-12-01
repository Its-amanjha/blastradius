"""A function-local variable holds the receiver: `obj = Resp(...)`, then `obj.set_cookie(...)`."""

from shop.resp import Resp


def handle(code):
    obj = Resp(code)
    obj.set_cookie("session", "abc")
    return obj.send()
