from flask import request
from werkzeug.utils import secure_filename

def read():
    with open(secure_filename(request.args["f"])) as fh:
        return fh.read()

def config():
    with open("config.json") as fh:
        return fh.read()
