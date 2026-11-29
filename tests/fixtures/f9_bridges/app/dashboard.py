import paho.mqtt.client as mqtt


def on_connect(client):
    client.subscribe("sensors/+")
