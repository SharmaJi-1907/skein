import paho.mqtt.client as mqtt

CMD = "robot/cmd"
client = mqtt.Client()


def send():
    client.publish(CMD, "go")


def watch():
    client.subscribe("robot/state")


def per_robot(robot_id):
    client.publish(f"robot/{robot_id}/cmd", "go")  # built at runtime: listed, never matched
