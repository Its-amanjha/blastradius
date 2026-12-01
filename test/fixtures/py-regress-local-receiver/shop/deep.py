"""A single conditional binding is still provable: nothing else can be in force."""

from shop.resp import Resp


def rescue(code):
    try:
        obj = Resp(code)
    except ValueError:
        raise
    return obj.send()
