from . import _native as core


def make():
    core.version()
    return core.new()
