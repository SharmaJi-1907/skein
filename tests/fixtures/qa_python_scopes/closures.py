def handler():
    return 0


class item:
    def close(self):
        pass


def make(handler):
    def inner():
        return handler()
    return inner


def shut(items):
    return [item.close() for item in items]


def test_routes(app):
    # `app` is the enclosing function's parameter, not something missing from the file
    @app.route("/x")
    def view():
        return app.name


def keys():
    return dict.fromkeys(range(3), 0)
