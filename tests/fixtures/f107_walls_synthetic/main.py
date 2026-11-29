import os
import requests


def here():
    return os.getcwd()


def fetch(url):
    return requests.get(url)
