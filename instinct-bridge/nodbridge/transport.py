"""Swappable transport. The bridge only needs send() and next_message()."""
import queue
import sys
import time

from .protocol import peek_id


def log(line):
    """One diagnostic line on stderr. The desktop app copies lines that start with
    'nodbridge:' into its own log, which is how a receive that never happens is told
    apart from one that is dropped later."""
    print(f"nodbridge: {line}", file=sys.stderr, flush=True)


class Transport:
    def send(self, text):  # -> None
        raise NotImplementedError

    def send_file(self, path):  # -> None; a picture, by path
        raise NotImplementedError

    def next_message(self, timeout):  # -> str or None on timeout
        raise NotImplementedError

    def close(self):
        pass


class MockTransport(Transport):
    """Stands in for the Telegram chat. `responder(sent_text)` returns a list of
    reply strings (what Instinct would write back)."""

    def __init__(self, responder, delay=0.0):
        self.responder = responder
        self.delay = delay
        self.sent = []
        self.files = []
        self._in = queue.Queue()

    def send_file(self, path):
        self.files.append(path)

    def send(self, text):
        self.sent.append(text)
        replies = self.responder(text) or []
        def deliver():
            import time
            time.sleep(self.delay)
            for r in replies:
                self._in.put(r)
        import threading
        threading.Thread(target=deliver, daemon=True).start()

    def inject(self, text):
        self._in.put(text)

    def next_message(self, timeout):
        try:
            return self._in.get(timeout=timeout)
        except queue.Empty:
            return None


class TelethonTransport(Transport):
    """Real transport: logs in as the user's personal account (NOT a bot) and
    talks to the chat with the Instinct bot. Needs `pip install telethon`,
    api_id/api_hash from my.telegram.org and a one-time login code.
    Not exercised by the tests (needs his account)."""

    def __init__(self, api_id, api_hash, peer, session="nod-bridge", interactive=True):
        import asyncio
        import threading
        from telethon import TelegramClient, events  # lazy import
        self._asyncio = asyncio
        self._q = queue.Queue()
        self._loop = asyncio.new_event_loop()
        self._client = TelegramClient(session, api_id, api_hash, loop=self._loop)
        self._peer = peer
        self._ready = threading.Event()
        self._error = None

        async def _start():
            try:
                if interactive:
                    await self._client.start()  # prompts for phone + code on first run
                else:  # launched by Nod: no terminal, never prompt
                    await self._client.connect()
                    if not await self._client.is_user_authorized():
                        raise RuntimeError("Telegram is not logged in. Run "
                                           "`python -m nodbridge login` once in a terminal.")
                self._entity = await self._client.get_entity(peer)
            except Exception as e:
                self._error = f"{type(e).__name__}: {e}"
                self._ready.set()
                return

            @self._client.on(events.NewMessage(incoming=True, from_users=self._entity))
            async def _h(ev):
                text = ev.raw_text or ""
                log(f"recv sender={getattr(ev, 'sender_id', None)} text_id={peek_id(text) or 'none'} chars={len(text)}")
                self._q.put(text)
            log(f"start peer={getattr(self._entity, 'id', peer)} handlers=1")
            self._ready.set()
            await self._client.run_until_disconnected()

        threading.Thread(target=lambda: self._loop.run_until_complete(_start()),
                         daemon=True).start()
        if not self._ready.wait(60):
            raise RuntimeError("Telegram did not connect within 60 s (network or proxy?).")
        if self._error:
            raise RuntimeError(self._error)

    # Telegram answers a burst of sends with "A wait of N seconds is required" and lengthens
    # that wait every time the same request is tried again too soon. Retrying immediately is
    # what turned a short wait into a long one and left the link looking dead, so a flood is
    # slept through here and the same message is sent once the wait is over. Nothing is
    # dropped, and no request is repeated before its wait has passed.
    FLOOD_ONE_WAIT = 900      # longest single wait we will sit through
    FLOOD_ALL_WAITS = 1800    # and the most we will spend on one message

    def _flood_seconds(self, error):
        """The wait Telegram asked for, or None when this is not a flood error."""
        if type(error).__name__ != "FloodWaitError":
            return None
        try:
            return max(0, int(getattr(error, "seconds", 0) or 0))
        except (TypeError, ValueError):
            return 0

    def _with_flood(self, call, timeout):
        spent = 0
        while True:
            fut = self._asyncio.run_coroutine_threadsafe(call(), self._loop)
            try:
                return fut.result(timeout)
            except Exception as error:  # noqa: BLE001
                seconds = self._flood_seconds(error)
                if seconds is None:
                    raise
                wait = seconds + 2
                if wait > self.FLOOD_ONE_WAIT or spent + wait > self.FLOOD_ALL_WAITS:
                    raise
                log(f"flood wait={seconds}s spent={spent}s")
                time.sleep(wait)
                spent += wait

    def send(self, text):
        return self._with_flood(lambda: self._client.send_message(self._entity, text), 30)

    def send_file(self, path):
        return self._with_flood(lambda: self._client.send_file(self._entity, path), 120)

    def next_message(self, timeout):
        try:
            return self._q.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self):
        # bb760ea: disconnect() is a coroutine, so it has to be scheduled, not called.
        async def _bye():
            await self._client.disconnect()
        self._asyncio.run_coroutine_threadsafe(_bye(), self._loop)
