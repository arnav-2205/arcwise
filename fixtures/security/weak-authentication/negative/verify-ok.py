import jwt
import requests

def fetch(url, token, key):
    jwt.decode(token, key, algorithms=["HS256"])
    # requests.get(url, verify=False)
    return requests.get(url, verify=True, timeout=5)
