from flask import Flask

app = Flask(__name__)


@app.route("/")
def home():
    return "two"


@app.route("/<lang>/<path:rest>")
def catch_all(lang, rest):
    return rest


@app.route("/files/<path:rest>")
def files(rest):
    return rest
