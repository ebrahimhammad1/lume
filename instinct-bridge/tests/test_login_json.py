import asyncio, os, sys, tempfile, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.login_json import _connect_reason, _explain, serve
from nodbridge.session import login_path


class SessionPasswordNeededError(Exception):
    pass


class PhoneCodeInvalidError(Exception):
    pass


class FloodWaitError(Exception):
    def __init__(self, seconds):
        super().__init__(f"A wait of {seconds} seconds is required (caused by SendCodeRequest)")
        self.seconds = seconds


class Fake:
    def __init__(self, authorized=False, two_step=False, connect_error=None,
                 connect_floods=0, code_floods=0):
        self.authorized, self.two_step, self.calls = authorized, two_step, []
        self.connected = False
        self.connect_error = connect_error
        self.connect_floods = connect_floods
        self.code_floods = code_floods

    async def connect(self):
        if self.connect_floods:
            self.connect_floods -= 1
            raise FloodWaitError(0)
        if self.connect_error is not None:
            raise self.connect_error
        self.connected = True

    async def disconnect(self):
        self.connected = False

    async def is_user_authorized(self):
        return self.authorized

    async def send_code_request(self, phone):
        if self.code_floods:
            self.code_floods -= 1
            raise FloodWaitError(0)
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


def run(client, commands, session=None):
    out = []

    async def lines():
        for c in commands:
            yield c + "\n"

    asyncio.run(serve(lines(), out.append, client, session=session))
    return out


class LoginJson(unittest.TestCase):
    def test_phone_then_code_logs_in(self):
        c = Fake()
        out = run(c, ['{"cmd":"status"}', '{"cmd":"start","phone":"+201234567890"}', '{"cmd":"code","code":"12345"}'])
        self.assertEqual([o["event"] for o in out], ["ready", "status", "code_sent", "logged_in"])
        self.assertFalse(out[1]["authorized"])
        self.assertEqual(c.calls[0], ("send_code", "+201234567890"))
        self.assertFalse(c.connected)

    def test_two_step_password(self):
        out = run(Fake(two_step=True), ['{"cmd":"start","phone":"+20"}', '{"cmd":"code","code":"12345"}', '{"cmd":"password","password":"pw"}'])
        self.assertEqual([o["event"] for o in out], ["ready", "code_sent", "need_password", "logged_in"])

    def test_wrong_code_is_a_readable_error_and_can_retry(self):
        out = run(Fake(), ['{"cmd":"start","phone":"+20"}', '{"cmd":"code","code":"1"}', '{"cmd":"code","code":"12345"}'])
        self.assertEqual([o["event"] for o in out], ["ready", "code_sent", "error", "logged_in"])
        self.assertIn("not right", out[2]["message"])

    def test_already_logged_in_and_code_before_phone(self):
        out = run(Fake(authorized=True), ['{"cmd":"start","phone":"+20"}'])
        self.assertEqual(out, [{"event": "ready"}, {"event": "logged_in"}])
        out = run(Fake(), ['{"cmd":"code","code":"12345"}', 'not json'])
        self.assertEqual([o["event"] for o in out], ["ready", "error", "error"])

    def test_cancel_disconnects(self):
        c = Fake()
        run(c, ['{"cmd":"cancel"}', '{"cmd":"status"}'])
        self.assertFalse(c.connected)

    def test_a_connect_failure_is_reported_as_a_connection_problem(self):
        # This used to escape serve() and kill the process, which the app could only report
        # as "The Telegram login stopped" with no reason.
        out = run(Fake(connect_error=ConnectionResetError("connection reset by peer")), ['{"cmd":"status"}'])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["event"], "error")
        self.assertIn("could not reach Telegram", out[0]["message"])
        self.assertIn("not your Telegram login", out[0]["message"])
        self.assertIn("ConnectionResetError", out[0]["message"])

    def test_a_flood_wait_is_slept_through_not_retried(self):
        out = run(Fake(code_floods=1), ['{"cmd":"start","phone":"+20"}'])
        self.assertEqual([o["event"] for o in out], ["ready", "waiting", "code_sent"])
        self.assertEqual(out[1]["seconds"], 0)

    def test_a_flood_on_connect_is_waited_out(self):
        out = run(Fake(connect_floods=1), ['{"cmd":"status"}'])
        self.assertEqual([o["event"] for o in out], ["waiting", "ready", "status"])

    def test_a_flood_is_worded_as_rate_limiting(self):
        message = _explain(FloodWaitError(152))
        self.assertIn("152 seconds", message)
        self.assertIn("rate-limiting", message)

    def test_a_finished_login_is_handed_to_the_bridge(self):
        with tempfile.TemporaryDirectory() as d:
            real = os.path.join(d, "nod-bridge")

            class Writing(Fake):
                async def sign_in(self, phone=None, code=None, password=None):
                    await Fake.sign_in(self, phone=phone, code=code, password=password)
                    with open(login_path(real) + ".session", "wb") as f:
                        f.write(b"auth")

            run(Writing(), ['{"cmd":"start","phone":"+20"}', '{"cmd":"code","code":"12345"}'], session=real)
            with open(real + ".session", "rb") as f:
                self.assertEqual(f.read(), b"auth")

    def test_connect_reasons(self):
        self.assertIn("connection problem", _connect_reason(OSError("network unreachable")))
        self.assertIn("api_id", _connect_reason(type("ApiIdInvalidError", (Exception,), {})("no")))
        self.assertIn("not your Telegram login", _connect_reason(TimeoutError("timed out")))
        self.assertIn("plain", _explain(Exception("plain")))


if __name__ == "__main__":
    unittest.main()
