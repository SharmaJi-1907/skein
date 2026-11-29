def test_root(client):
    # two apps declare "/": the path cannot say which one serves this call
    assert client.get("/").status_code == 200


def test_only(client):
    # exactly one route matches: a probable bridge
    assert client.get("/only/3").status_code == 200


def test_files(client):
    # <path:...> spans segments; the parameter-only catch-all above must not claim this or any other call
    assert client.get("/files/a/b/c.txt").status_code == 200
