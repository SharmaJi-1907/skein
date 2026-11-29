def f(items, limit):
    total = 0
    for it in items:
        if it < 0:
            continue
        elif it > limit:
            break
        total += it
    try:
        save(total)
    except IOError as err:
        log(err)
    finally:
        done()
    g = lambda x: x + total
    squares = [total for total in items]
    if total == 0:
        return None
    return g(total)
