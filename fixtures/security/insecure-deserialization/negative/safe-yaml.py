import yaml

def load(stream, other):
    a = yaml.safe_load(stream)
    b = yaml.load(other, Loader=yaml.SafeLoader)
    return a, b
