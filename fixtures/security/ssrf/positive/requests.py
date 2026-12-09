import requests
from flask import request

def proxy():
    target = request.args["url"]
    resp = requests.get(target, timeout=5)
    return resp.text
