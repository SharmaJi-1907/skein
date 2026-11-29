import sqlite3


def find_user(conn: sqlite3.Connection, uid):
    return conn.execute("SELECT id, email FROM users WHERE id = ?", (uid,)).fetchone()


def user_orders(conn, uid):
    sql = """
        SELECT o.id FROM orders o
        JOIN users u ON u.id = o.user_id
        WHERE u.id = ?
    """
    return conn.execute(sql, (uid,)).fetchall()


def invoices(conn):
    return conn.execute("SELECT total FROM billing_invoice").fetchall()


def audit(conn, table):
    conn.execute(f"DELETE FROM {table} WHERE stale = 1")  # table built at runtime: listed, never matched
    conn.execute("SELECT * FROM Users")  # near miss: names are compared case-sensitively


def report(log):
    log("Update check done")  # near miss: prose that starts like SQL is not a statement
    log("Delete from cache when stale")
