import logging
from ..util import clamp, LIMIT

log = logging.getLogger(__name__)


class MotorDriver:
    def __init__(self, port: str = "/dev/ttyUSB0"):
        self.port = port
        self.speed = 0.0

    def set_speed(self, value: float) -> None:
        self.speed = clamp(value, -LIMIT, LIMIT)
        self._write(self.speed)

    def _write(self, v):
        log.debug("write %s", v)


class SafeDriver(MotorDriver):
    def set_speed(self, value: float) -> None:
        super().set_speed(value * 0.5)
