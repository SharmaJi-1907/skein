from launch import LaunchDescription
from launch_ros.actions import Node


def generate_launch_description():
    return LaunchDescription([
        Node(package="camera", executable="cam_node"),
        Node(
            package="vision",
            executable="detector",
            remappings=[("image", "/camera/image_raw")],
        ),
    ])
