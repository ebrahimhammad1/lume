import asyncio, os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.login_json import serve


class SessionPasswordNeededError(Exception):
    pass


class PhoneCodeInvalidError(Exception):
    pass


class Fake:
    def __init__(self, authorized=False, two_step=False):
        self.authorized, self.two_step, self.calls = authorized, two_step, []
        self.connected = False

    async def connect(self):
        self.connected = True

    async def disconnect(self):
        self.connected = False

    async def is_user_authorized(self):
        return self.authorized

    async def send_code_request(self, phone):
        self.calls.append(("send_code", phone))

    async def sign_in(self, phone=None, code=None, password=None):
        self.calls.append(("sign_in", phone, code, password))
        if password is not None:
            if password != "pw":
                raise ValueError("bad")
            self.authorized = True
            return
        if code != "12345":
            raise PhoneCodeInvalidError("bad code")
        if self.two_step:
            raise SessionPasswordNeededError("2fa")
        self.authorized = True


def run(client, commands):
    out = []

    async def lines():
        for c in commands:
            yield c + "\n"

    asyncio.run(serve(lines(), out.append, client))
    return out


class LoginJson(unittest.TestCase):
    def test_phone_then_code_logs_in(self):
        c = Fake()
        out = run(c, ['{"cmd":"status"}', '{"cmd":"start","phone":"+201234567890"}', '{"cmd":"code","code":"12345"}'])
        self.assertEqual([o["event"] for o in out], ["status", "code_sent", "logged_in"])
        self.assertFalse(out[0]["authorized"])
        self.assertEqual(c.calls[0], ("send_code", "+201234567890"))
        self.assertFalse(c.connected)

    def test_two_step_password(self):
        out = run(Fake(two_step=True), ['{"cmd":"start","phone":"+20"}', '{"cmd":"code","code":"12345"}', '{"cmd":"password","password":"pw"}'])
        self.assertEqual([o["event"] for o in out], ["code_sent", "need_password", "logged_in"])

    def test_wrong_code_is_a_readable_error_and_can_retry(self):
        out = run(Fake(), ['{"cmd":"start","phone":"+20"}', '{"cmd":"code","code":"1"}', '{"cmd":"code","code":"12345"}'])
        self.assertEqual([o["event"] for o in out], ["code_sent", "error", "logged_in"])
        self.assertIn("not right", out[1]["message"])

    def test_already_logged_in_and_code_before_phone(self):
        out = run(Fake(authorized=True), ['{"cmd":"start","phone":"+20"}'])
        self.assertEqual(out, [{"event": "logged_in"}])
        out = run(Fake(), ['{"cmd":"code","code":"12345"}', 'not json'])
        self.assertEqual([o["event"] for o in out], ["error", "error"])

    def test_cancel_disconnects(self):
        c = Fake()
        run(c, ['{"cmd":"cancel"}', '{"cmd":"status"}'])
        self.assertFalse(c.connected)


if __name__ == "__main__":
    unittest.main()
