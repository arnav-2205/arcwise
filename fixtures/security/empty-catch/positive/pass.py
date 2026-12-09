def run(fn):
    try:
        fn()
    except Exception:
        pass
