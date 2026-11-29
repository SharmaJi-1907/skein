import socketio

sio = socketio.Server()


def ready(order_id):
    sio.emit("order_ready", {"id": order_id})
