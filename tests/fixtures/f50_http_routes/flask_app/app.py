from flask import Flask
from .views.admin import admin_bp
from .views import reports

app = Flask(__name__)
app.register_blueprint(admin_bp, url_prefix="/admin")
app.register_blueprint(reports.bp)


def legacy():
    return "old"


app.add_url_rule("/legacy", view_func=legacy)
