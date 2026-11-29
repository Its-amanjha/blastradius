"""Dynamic fixture lookup (`request.getfixturevalue`) is `unknown`."""


def test_dynamic(request):
    service = request.getfixturevalue("cart_service")
    assert service == 0
