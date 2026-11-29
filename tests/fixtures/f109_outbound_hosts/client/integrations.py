import os

import requests

BILLING_URL = os.environ.get("BILLING_URL", "https://billing.example.com")


def check_slack():
    # third-party host: must never match the project's /api/<slug>
    return requests.get("https://slack.com/api/api.test")


def ping_google():
    return requests.get("https://www.google.com")


def ping_google_again():
    return requests.get("https://www.google.com/")


def local_health():
    return requests.get("http://localhost:5000/api/health")


def compose_service():
    return requests.get("http://backend:5000/api/users")


def corp_status():
    # host defined in .env: may match
    return requests.get("https://api.corp.example.com/api/status")


def invoices():
    # host is the config default above: may match
    return requests.get("https://billing.example.com/api/invoices")
