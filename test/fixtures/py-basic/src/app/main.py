"""Consumer that imports through the package, not through the module file."""

from shop import calculate_total


def run(items):
    return calculate_total(items)


if __name__ == "__main__":
    run([])
