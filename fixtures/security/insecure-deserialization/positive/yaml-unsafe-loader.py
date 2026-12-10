import yaml

def load(stream):
    return yaml.load(stream, Loader=yaml.Loader)
