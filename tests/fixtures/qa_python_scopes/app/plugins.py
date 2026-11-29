import importlib


def load(module_name):
    importlib.import_module("json")
    return importlib.import_module(module_name)
