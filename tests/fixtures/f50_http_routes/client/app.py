import requests


def load(n):
    requests.get("http://localhost:8000/api/items/42")
    requests.post("http://localhost:8000/api/items/")
    requests.get("http://localhost:8000/users/me")
    requests.post("http://localhost/admin/stats")
    requests.get("http://localhost/reports/daily")
    requests.get("http://localhost/legacy")
    requests.delete("http://localhost:8000/api/items/42")  # near miss: no DELETE route
    requests.get("http://localhost/orphan/ping")  # near miss: the orphan router is never mounted
    requests.get("http://localhost/ignored/stats")  # near miss: the blueprint prefix was replaced at registration
    requests.get(f"http://localhost/api/items/{n}")  # built at runtime: listed, never matched
    cache = {}
    cache.get("/api/items/42")  # near miss: a dict, not an HTTP client


def with_session():
    s = requests.Session()
    s.get("http://localhost/health")
