from markupsafe import Markup, escape

def snippet(name):
    return Markup("<br>") + escape(name)
