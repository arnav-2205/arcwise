import yaml

def load(stream):
    cfg = yaml.load(stream)
    return cfg
