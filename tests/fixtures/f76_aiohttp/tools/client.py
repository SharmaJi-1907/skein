import requests


def list_models():
    return requests.get("http://robot.local:8000/models")


def push(data):
    requests.post("http://robot.local:8000/upload", data=data)


def wrong_method():
    requests.delete("http://robot.local:8000/models")  # no DELETE route: no bridge


def socket():
    requests.get("http://robot.local:8000/ws")
