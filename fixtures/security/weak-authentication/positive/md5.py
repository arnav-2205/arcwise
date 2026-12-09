import hashlib

def hash_pw(password):
    return hashlib.md5(password.encode()).hexdigest()
