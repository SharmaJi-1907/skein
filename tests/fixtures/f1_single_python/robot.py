"""A small robot controller used as fixture F1."""
import os
import math as m
from typing import Optional
from .motors import MotorDriver, PWM_MAX
from . import sensors
try:
    import numpy as np
except ImportError:
    np = None

SPEED_LIMIT = 1.5
_counter = 0
clamp = lambda v, lo, hi: max(lo, min(hi, v))


def helper(x: float) -> float:
    return m.sqrt(x) * SPEED_LIMIT


class Base:
    name = "base"

    def describe(self):
        return self.name


class Robot(Base):
    def __init__(self, driver: MotorDriver):
        self.driver = driver
        self.speed = 0.0

    @property
    def moving(self) -> bool:
        return self.speed > 0

    def move(self, target: float, cfg: Optional[dict] = None) -> None:
        global _counter
        _counter += 1
        self.speed = clamp(helper(target), 0, SPEED_LIMIT)
        self.driver.set_speed(self.speed)
        sensors.read_all()
        getattr(self, "log")()
        cfg.get("x")  # unannotated-ish: cfg is Optional[dict]
        def inner():
            return self.speed
        return inner()

    def stop(self):
        self.move(0)
        super().describe()


def recurse(n):
    if n == 0:
        return 0
    return recurse(n - 1)


for i in range(3):
    helper(i)

if __name__ == "__main__":
    r = Robot(MotorDriver())
    r.move(1.0)
    os.getcwd()
