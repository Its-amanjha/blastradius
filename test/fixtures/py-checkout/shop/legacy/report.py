"""Legacy report job: calls a name it never imports, so the call is unresolved."""


def legacy_report(items):
    return calculate_total(items)
