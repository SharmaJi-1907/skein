import redis
from kafka import KafkaProducer
import pika

r = redis.Redis()
producer = KafkaProducer(bootstrap_servers="localhost:9092")


def emit_order(order):
    producer.send("orders.created", order)
    r.publish("alerts", "new order")


def enqueue(channel, body):
    channel.basic_publish(exchange="", routing_key="emails", body=body)
    channel.basic_publish(exchange="logs", routing_key="info", body=body)  # a named exchange: the queue is decided by bindings


def cache(key):
    r.set("orders.created", key)  # near miss: a key/value write, not a publish
