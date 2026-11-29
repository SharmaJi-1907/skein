import rclpy
from rclpy.node import Node


class Teleop(Node):
    def __init__(self):
        super().__init__("teleop")
        self.cmd = self.create_publisher(str, "cmd_vel", 10)
        self.odom_sub = self.create_subscription(
            str,
            "odom/unfiltered",
            self.on_odom,
            10)
        self.battery_sub = self.create_subscription(str, "battery", self.on_battery, 10)

    def on_odom(self, msg):
        self.cmd.publish(msg)

    def on_battery(self, msg):
        pass
