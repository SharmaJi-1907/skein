import argparse
import subprocess
from celery import shared_task


def main():
    parser = argparse.ArgumentParser()
    parser.parse_args()
    with open("out.txt", "w") as fh:
        fh.write("x")
    subprocess.run(["ls"])


def read_only():
    with open("in.txt") as fh:  # read mode: not an exit point
        return fh.read()


@shared_task
def nightly():
    return 1
