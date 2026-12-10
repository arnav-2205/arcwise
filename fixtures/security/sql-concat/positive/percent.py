def drop(cur, sid):
    cur.execute("DELETE FROM sessions WHERE id = '%s'" % sid)
