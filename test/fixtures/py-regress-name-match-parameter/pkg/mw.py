def call(app, environ: dict, start) -> list:
    return app(environ, start)
