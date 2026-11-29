import rclpy
from rclpy.node import Node


class Motion(Node):
    def __init__(self):
        super().__init__("motion")
        self.sub = self.create_subscription(str, "/camera/detections", self.on_detection, 10)
        self.sub2 = self.create_subscription(str, "/Camera/Detections", self.on_detection, 10)  # case differs: no match (EC-75)
        self.cmd = self.create_publisher(str, "/cmd_vel", 10)

    def on_detection(self, msg):
        self.cmd.publish(msg)
