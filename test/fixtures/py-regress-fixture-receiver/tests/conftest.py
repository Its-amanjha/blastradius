"""Fixtures whose product type is written down (pytest is not installed)."""

import pytest

from shop.client import Client, Session


@pytest.fixture
def client():
    """`return Client(...)` types every test that takes `client`."""
    return Client()


@pytest.fixture
def session():
    """`yield Session(...)` types it too (a generator fixture)."""
    yield Session()


@pytest.fixture
def typed() -> Client:
    """A return annotation is enough, even when the body is opaque."""
    return _make()


@pytest.fixture
def chained(typed):
    """A fixture that only passes another fixture through, one level down."""
    return typed


@pytest.fixture(params=[1, 2])
def parametrised():
    """A parametrised fixture stays unprovable."""
    return Client()
