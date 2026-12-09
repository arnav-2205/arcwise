def run(d):
    try:
        return d["k"]
    except KeyError:
        return None
