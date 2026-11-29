import requests


def fetch_orders(base):
    return requests.get(f"{base}/orders")


def fetch_health():
    return requests.get("http://localhost/health")
