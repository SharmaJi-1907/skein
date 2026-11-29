CONFIG = dict()
counter = 0
total = 0


def make_client():
    return CONFIG


def chained():
    make_client().get("x")


def from_global():
    CONFIG.get("y")


def reset():
    global counter
    counter = 0


def bump():
    global total
    total += 1
