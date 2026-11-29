from flask import Flask

app = Flask(__name__)


@app.route("/")
def home():
    return "home"


@app.route("/api/<slug>")
def api_dispatch(slug):
    return slug
