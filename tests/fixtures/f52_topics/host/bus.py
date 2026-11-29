class Bus:
    def publish(self, topic):
        return topic


def notify():
    bus = Bus()
    bus.publish("robot/state")  # near miss: an in-process bus, no MQTT library in this file
