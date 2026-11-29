def helper():
    return 1


class Box:
    def helper(self):
        return 2

    def open(self, p):
        # the builtin open, not Box.open: a class body is not an enclosing scope
        return open(p)

    def run(self):
        # the module-level helper, not Box.helper
        return helper() + self.helper()

    def outer(self):
        def inner():
            return 3

        # nested function scopes do enclose: inner is visible here
        return inner()


class Config:
    def make():
        return 4

    # the class body itself does see its own names
    value = make()


class Feature:
    # the class body runs top to bottom: this is the builtin set, the method below is not bound yet
    vendor = set()

    def set(self, value):
        return value
