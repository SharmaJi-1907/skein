from flask import Blueprint

# register_blueprint(url_prefix="/admin") replaces this prefix
admin_bp = Blueprint("admin", __name__, url_prefix="/ignored")


@admin_bp.route("/stats", methods=["POST"])
def stats():
    return "s"
