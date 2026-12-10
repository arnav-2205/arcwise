import requests

def send(url, body):
    r = requests.post(
        url,
        json=body,
    )
    return r
