from markupsafe import Markup

def bold(name):
    return Markup(f"<b>{name}</b>")
