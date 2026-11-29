"""Uses a sibling module across a path that contains a space."""

from .text import shout


def headline(message):
    return shout(message)
