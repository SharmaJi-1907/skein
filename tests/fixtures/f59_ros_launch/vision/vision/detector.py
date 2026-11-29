import rclpy
from rclpy.node import Node


class Detector(Node):
    def __init__(self):
        super().__init__("detector")
        self.create_subscription(str, "image", self.on_image, 10)

    def on_image(self, msg):
        return msg


def main():
    rclpy.init()
    rclpy.spin(Detector())
