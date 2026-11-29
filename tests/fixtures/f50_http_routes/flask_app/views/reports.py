from flask import Blueprint

bp = Blueprint("reports", __name__, url_prefix="/reports")
other = Blueprint("other", __name__, url_prefix="/other")  # never registered


@bp.route("/daily")
def daily():
    return "d"


@other.route("/daily")
def other_daily():
    return "o"
