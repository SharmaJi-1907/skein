LIMIT = 1.0
_calls = 0


def clamp(v, lo, hi):
    global _calls
    _calls += 1
    return max(lo, min(hi, v))


def unused_helper():
    return clamp(0, 0, 1)
