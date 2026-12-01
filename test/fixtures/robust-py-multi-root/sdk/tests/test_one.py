from ns.sdk import Provider
from tests import helper


def test_provider():
    assert helper() == "sdk"
    assert Provider().start() == 2
