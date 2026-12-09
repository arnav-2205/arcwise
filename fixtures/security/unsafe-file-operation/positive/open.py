from flask import request

def read():
    path = request.args.get("f")
    with open(path) as fh:
        return fh.read()
