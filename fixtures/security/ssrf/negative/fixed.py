import requests
from flask import request

def item():
    item_id = request.args["id"]
    a = requests.get(f"https://api.example.com/items/{item_id}", timeout=5)
    b = requests.get("https://example.com", timeout=5)
    return a, b
