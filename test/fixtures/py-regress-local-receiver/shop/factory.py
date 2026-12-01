"""A factory function: `make_resp()` returns a `Resp`, which no binding proves."""

from shop.resp import Resp


def make_resp():
    return Resp(200)
