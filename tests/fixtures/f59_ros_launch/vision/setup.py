from setuptools import setup

setup(
    name="vision",
    entry_points={"console_scripts": ["detector = vision.detector:main"]},
)
