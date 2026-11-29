"""Plugin dispatch: the handler is only known at runtime."""


def run_plugin(obj, name):
    """`getattr` dispatch — cannot be proven statically (M3: `unverified`)."""
    return getattr(obj, name)()
