import pickle

def load(data):
    obj = pickle.loads(data)
    return obj
