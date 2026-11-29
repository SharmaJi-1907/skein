from kafka import KafkaConsumer
import pika


def run():
    consumer = KafkaConsumer("orders.created", group_id="billing")
    for msg in consumer:
        print(msg)


def on_email(ch, method, props, body):
    print(body)


def listen(channel):
    channel.basic_consume(queue="emails", on_message_callback=on_email)
