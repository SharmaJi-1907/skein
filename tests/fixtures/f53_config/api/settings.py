import os

DATABASE_URL = os.environ["DATABASE_URL"]
REDIS_HOST = os.getenv("REDIS_HOST", "localhost")


def secret():
    return os.environ.get("SECRET_KEY")  # read, defined nowhere in the project


def by_name(name):
    return os.getenv(name)  # built at runtime: listed, never matched
