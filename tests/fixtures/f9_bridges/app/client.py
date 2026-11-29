import requests
import os

BASE = os.getenv("API_BASE", "http://localhost:8000")


def send(score):
    requests.post("http://localhost:8000/api/frames/", json={"score": score})


def poll():
    requests.get("http://localhost:8000/api/robot/7/status")
    requests.get(f"{BASE}/api/robot/7/status")   # runtime-built: not matched (EC-70)
    requests.get("http://localhost:8000/api/missing")
