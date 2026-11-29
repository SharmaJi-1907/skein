import sys
from robot import MotorDriver, detect
from robot.control.driver import SafeDriver
import robot.util


def run(driver: MotorDriver, frames):
    for f in frames:
        s = detect(f)
        driver.set_speed(s)
    robot.util.unused_helper()
    return robot.util.LIMIT


def main():
    d = SafeDriver()
    run(d, [])
    handler = getattr(d, sys.argv[1])
    handler()


if __name__ == "__main__":
    main()
