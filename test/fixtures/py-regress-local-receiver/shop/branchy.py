"""Receivers that must stay unresolved: a branch, and a value that is not a class call."""

from shop.resp import Resp
from shop.factory import make_resp


def pick(flag):
    if flag:
        box = Resp(200)
    else:
        box = Resp(404)
    box.set_cookie("a", "b")
    return box


def rebuilt():
    box = Resp(200)
    box = make_resp()
    box.send()
    return box
