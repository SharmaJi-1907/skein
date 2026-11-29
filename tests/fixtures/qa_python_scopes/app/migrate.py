from pkg import globals as g  # noqa: F401
import ops


def run():
    return ops.AlterTable("t")
