from flask import Flask

app = Flask(__name__)


@app.route("/")
def index():
    return "one"


@app.route("/only/<int:item>")
def only(item):
    return str(item)
