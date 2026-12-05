import os, sys, types, unittest
from unittest.mock import patch
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.transport import TelethonTransport


class FloodWaitError(Exception):
    def __init__(self, seconds):
        super().__init__(f"A wait of {seconds} seconds is required (caused by SendMessageRequest)")
        self.seconds = seconds


class FakeAsync:
    """Stands in for the asyncio bridge: each call returns the next outcome."""

    def __init__(self, outcomes):
        self.outcomes, self.calls = list(outcomes), 0

    def run_coroutine_threadsafe(self, coro, loop):
        self.calls += 1
        outcome = self.outcomes.pop(0)
        close = getattr(coro, "close", None)
        if close:
            close()

        def result(timeout):
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        return types.SimpleNamespace(result=result)


def transport(outcomes):
    t = TelethonTransport.__new__(TelethonTransport)
    t._asyncio = FakeAsync(outcomes)
    t._loop = None
    t._entity = object()
    t._client = types.SimpleNamespace(
        send_message=lambda entity, text: None, send_file=lambda entity, path: None
    )
    return t


class FloodBackoff(unittest.TestCase):
    def test_a_flood_wait_is_slept_through_and_the_same_message_is_sent(self):
        t = transport([FloodWaitError(0), "sent"])
        with patch("nodbridge.transport.time.sleep") as sleep:
            self.assertEqual(t.send("hello"), "sent")
        self.assertEqual(t._asyncio.calls, 2)
        sleep.assert_called_once_with(2)

    def test_an_ordinary_failure_is_not_retried(self):
        t = transport([OSError("socket closed")])
        with self.assertRaises(OSError):
            t.send("hello")
        self.assertEqual(t._asyncio.calls, 1)

    def test_a_wait_longer_than_we_sit_through_is_reported(self):
        t = transport([FloodWaitError(5000)])
        with patch("nodbridge.transport.time.sleep") as sleep:
            with self.assertRaises(FloodWaitError):
                t.send("hello")
        sleep.assert_not_called()
        self.assertEqual(t._asyncio.calls, 1)


if __name__ == "__main__":
    unittest.main()
