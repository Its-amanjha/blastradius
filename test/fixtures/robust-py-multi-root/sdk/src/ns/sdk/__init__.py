from ns.trace import Tracer


class Provider(Tracer):
    def start(self):
        return super().start() + 1
