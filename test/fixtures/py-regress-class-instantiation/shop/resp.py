class Resp:
    def __init__(self, code: int) -> None:
        self.code = code

    def send(self) -> int:
        return self.code
