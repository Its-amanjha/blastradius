import pricing

def place_order():
    return pricing.total(), pricing.Receipt.format(pricing.Receipt())
