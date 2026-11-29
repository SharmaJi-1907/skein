def tryelse(a):
    try:
        v = int(a)
    except ValueError as err:
        v = 0
    else:
        v += 1
    finally:
        print(v)
    return v


def forelse(items):
    total = 0
    for i, x in enumerate(items):
        if x:
            break
    else:
        total = -1
    return total


def outer2():
    x = 1

    def inner():
        x = 2
        return x

    class K:
        x = 3

    return x + inner()
