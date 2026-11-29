"""Fixture F3: calls that genuinely cannot be resolved from source. The tripwire: every call edge here must be unknown."""
import importlib
from os import *


def dispatch(name, obj, table, factory):
    mod = importlib.import_module(name)
    fn = getattr(obj, name)
    fn()
    table[name]()
    obj.method()
    mod.run()
    factory()()
    getcwd()
