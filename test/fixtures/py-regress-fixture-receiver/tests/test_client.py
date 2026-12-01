"""A test parameter takes the type its pytest fixture produces."""


def test_client_get(client):
    """`client` is `Client()` from conftest.py."""
    assert client.get("/status") == 7


def test_session_post(session):
    """`session` is yielded as `Session()`."""
    assert session.post("/login") == 5


def test_typed(typed):
    """The fixture's return annotation types it."""
    assert typed.get("/typed") == 6


def test_chained(chained):
    """The fixture chain is followed to `typed`."""
    assert chained.get("/chain") == 5


def test_parametrised(parametrised):
    """A parametrised fixture gives nothing, so the call stays unproven."""
    assert parametrised.get("/params") == 4
