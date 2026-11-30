def test_deco() -> None:
    def handler(request) -> None:
        return None

    assert handler is not None
