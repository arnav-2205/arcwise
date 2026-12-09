def rename(cur, a, b):
    cur.execute("UPDATE users SET name = '{}' WHERE id = {}".format(a, b))
