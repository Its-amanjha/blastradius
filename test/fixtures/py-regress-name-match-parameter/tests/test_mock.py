from unittest.mock import patch


def test_patch() -> None:
    with patch("pkg.entry.app"):
        pass
