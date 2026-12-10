"""The command Nod launches (NOD_INSTINCT_LINK_COMMAND). Nod <-> this adapter: one line
per frame on stdin/stdout, `NOD#<id> <KIND> <payload>`, newline written as \\n and a
backslash as \\\\. This adapter <-> Instinct: Telegram messages in the `#nod:<id>` grammar.

ONE EXECUTOR: this adapter never reads, edits or runs anything. A READ/EDIT/RUN that
Instinct asks for is passed to Nod unchanged; Nod's own approval buttons are the only gate.
The local exec code in bridge.py is reachable only from cli.py, never from here.

Fail visibly: every ASK ends with a TEXT frame inside REPLY_TIMEOUT (< Nod's 5 minutes),
whether Telegram is down, the login is missing, the send fails or nobody answers.
"""
import json
import os
import queue
import re
import sys
import threading
import time

from .protocol import (ID_RE, peek_id, split_request, strip_continuation)
from .session import promote
from .transport import log

REPLY_TIMEOUT = 180.0
APPEND_WINDOW = 2.0
# An order that arrived with no question behind it is never answered by a person, so it is not
# reported as unanswered; a dead one is dropped after this long instead of sitting in the table.
COMMAND_TTL = 3600.0
RETRY_SECONDS = 5.0
FRAME_BYTES = 3500
MAX_PARTS = 6
# An answer too long for the chat is cut with this mark instead of failing the turn: a big
# page still answers, and Nod never sees "Instinct link failed" for a long reply.
CUT_MARK = "\n\n[... cut: the answer was longer than Telegram carries]"
PART_CHARS = 4000
_FRAME = re.compile(
    r"^NOD#([a-f0-9]{8,32}) "
    r"(ASK|TEXT|READ|EDIT|RUN|FILE|SETTINGS|MODELS|BROWSER|TOOLS|RESULT|DENIED|PHOTO|MORE)"
    r"(?: ([\s\S]*))?$"
)
# Requests Nod passes to its own control channel; the adapter never acts on them itself.
_CONTROL = ("SETTINGS", "MODELS", "BROWSER", "TOOLS")
_REPLY = re.compile(r"^#nod:(" + ID_RE + r")[ \t]+(\S+)[ \t]*(.*?)(?:\r?\n(.*))?\Z", re.S)


def escape(line):
    return line.replace("\\", "\\\\").replace("\r\n", "\\n").replace("\n", "\\n")


def unescape(line):
    return re.sub(r"\\(\\|n)", lambda m: "\n" if m.group(1) == "n" else "\\", line)


def frames(rid, kind, payload):
    """Frames for Nod: MORE parts, then the final one. Each frame <= FRAME_BYTES bytes."""
    room = FRAME_BYTES - len(f"NOD#{rid} DENIED ".encode())
    parts, cur, size = [], "", 0
    for ch in payload:
        n = len(ch.encode())
        if size + n > room:
            parts.append(cur)
            cur, size = "", 0
        cur += ch
        size += n
    parts.append(cur)
    out = [f"NOD#{rid} MORE {p}" for p in parts[:-1]]
    out.append(f"NOD#{rid} {kind} {parts[-1]}")
    return out


def fit_parts(rid, kind, text, limit=PART_CHARS, max_parts=MAX_PARTS):
    """Telegram messages for one answer: at most `max_parts` of them. An answer that would
    need more is cut with CUT_MARK, so a long page answers instead of failing the turn.
    Returns (parts, cut) where cut is the character count that was cut, or 0."""
    text = text or "(empty)"
    parts = split_request(rid, kind, text, limit, allow_reply=True)
    if len(parts) <= max_parts:
        return parts, 0
    budget = len(text)
    while budget > 0:
        parts = split_request(rid, kind, text[:budget].rstrip() + CUT_MARK, limit, allow_reply=True)
        if len(parts) <= max_parts:
            return parts, len(text) - budget
        budget = int(budget * 0.85)
    return split_request(rid, kind, CUT_MARK.strip(), limit, allow_reply=True), len(text)


class Adapter:
    def __init__(self, transport, emit, reply_timeout=REPLY_TIMEOUT,
                 append_window=APPEND_WINDOW, startup_error=None, env=None):
        """transport: send(text)/next_message(timeout) or None when Telegram is unusable
        (startup_error says why). emit(line): writes one frame line to Nod. env: the
        environment the transport was built from, so a login made after Nod started can
        be picked up without restarting Nod."""
        self.t, self.emit = transport, emit
        self.startup_error = startup_error
        self.env = env
        self.retry_at = 0.0
        self.reply_timeout, self.append_window = reply_timeout, append_window
        self.more = {}          # id -> parts of a multi-frame message from Nod
        self.active = {}        # id -> {"deadline", "first", "text"}, one per open question
        self.lock = threading.Lock()
        self.stop = False
        # One queue, one sender thread: every question and every answer goes out in the order
        # it was produced, and Nod's reader loop never waits on the Telegram socket. A flood
        # wait can hold a single send for minutes, and with the send inline it held every other
        # open question - and every answer Nod was waiting for - behind that one message.
        self.out = queue.Queue()
        self.sender = None
        if self.t:
            self._start_sender()
            threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._watch, daemon=True).start()

    def _start_sender(self):
        """Starts the one thread that owns the Telegram socket, once."""
        with self.lock:
            if self.sender is not None and self.sender.is_alive():
                return
            self.sender = threading.Thread(target=self._send_loop, daemon=True)
            self.sender.start()

    def _send_loop(self):
        """Sends queued work in order and reports each failure against its own id, so one
        message that cannot go out never fails a different question."""
        while not self.stop:
            try:
                kind, rid, payload, start_clock = self.out.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                if kind == "text":
                    self.t.send(payload)
                else:
                    self.t.send_file(payload)
            except Exception as e:  # send failure, flood limit, not logged in
                if kind == "photo":
                    # The text answer already told Instinct where the file is; a failed picture
                    # must not swallow the turn, but it must not be silent either.
                    log(f"photo failed id={rid} reason={e}")
                    continue
                if kind == "file":
                    self._fail(rid, f"could not send the file to Telegram: {e}")
                elif start_clock:
                    self._fail(rid, f"could not send to Telegram: {e}")
                else:
                    self._fail(rid, f"could not answer Instinct's file request: {e}")
                continue
            if kind == "photo":
                log(f"photo id={rid} sent=1")
            if start_clock:
                # The clock for the answer starts when the question has actually gone out, not
                # when it was queued, so a slow send cannot eat the question's own window.
                with self.lock:
                    entry = self.active.get(rid)
                    if entry is not None and entry["first"] is None:
                        entry["deadline"] = time.monotonic() + self.reply_timeout

    def _transport(self):
        """The transport, or a new attempt at one. Nod launches this adapter once, at
        startup, so a Telegram login finished afterwards only reaches it here. At most one
        attempt every RETRY_SECONDS: a bridge that stays logged out must not make every
        message wait on a fresh connect."""
        if self.t or not self.env:
            return self.t
        now = time.monotonic()
        if now < self.retry_at:
            return None
        self.retry_at = now + RETRY_SECONDS
        t, err = build_transport(self.env)
        if t is None:
            self.startup_error = err
            return None
        self.t, self.startup_error = t, None
        self._start_sender()
        threading.Thread(target=self._pump, daemon=True).start()
        return self.t

    def _say(self, rid, kind, text):
        log(f"emit id={rid} kind={kind} chars={len(text or '')}")
        try:
            for line in frames(rid, kind, text):
                self.emit(line)
        except Exception as e:
            # A frame that cannot be written must not vanish silently: Nod never sees it, and
            # without this line the only trace is a traceback Nod's log filter throws away.
            log(f"emit failed id={rid} kind={kind} reason={e}")

    def _fail(self, rid, why):
        with self.lock:
            self.active.pop(rid, None)
        self._say(rid, "TEXT", f"Instinct link failed: {why}")

    # -- from Nod ---------------------------------------------------------
    def handle_line(self, line):
        m = _FRAME.match(line.rstrip("\r\n"))
        if not m:
            return
        rid, kind, payload = m.group(1), m.group(2), m.group(3) or ""
        if kind == "MORE":
            self.more.setdefault(rid, []).append(payload)
            return
        payload = "".join(self.more.pop(rid, [])) + payload
        if kind == "ASK":
            return self._ask(rid, payload)
        if kind == "FILE":
            return self._file(rid, payload)
        if kind == "PHOTO":
            return self._photo(rid, payload)
        if kind in ("RESULT", "DENIED"):
            with self.lock:
                if rid in self.active:
                    self.active[rid]["deadline"] = time.monotonic() + self.reply_timeout
            return self._to_telegram(rid, kind.lower(), payload)
        if kind == "TEXT":
            return self._close(rid, payload)

    def _close(self, rid, payload):
        """Nod's own line closes the question it came from. The answer to the command has
        already gone to the chat, so the question is answered and Nod stops waiting on it:
        the frame goes back on the same id and the entry is dropped."""
        with self.lock:
            self.active.pop(rid, None)
        self._say(rid, "TEXT", payload or "Done.")

    def _file(self, rid, payload):
        """Nod answered a file request with a staged file: upload it to the chat, then send
        the caption that ties the upload to the request Instinct is waiting on."""
        if not self._transport():
            return self._fail(rid, self.startup_error or "Telegram is not available.")
        try:
            info = json.loads(payload)
            path = info["path"]
            name = info.get("name") or os.path.basename(path)
            if not isinstance(path, str) or not path:
                raise ValueError("no path")
        except Exception:
            return self._fail(rid, "Nod sent a malformed file frame.")
        try:
            size = os.path.getsize(path)
        except Exception as e:
            return self._fail(rid, f"could not send the file to Telegram: {e}")
        # The upload and its caption are queued together, so the caption can never overtake the
        # file it describes however many other questions are in flight.
        self.out.put(("file", rid, path, False))
        self._to_telegram(rid, "result", f"{name} ({size} bytes)")
        with self.lock:
            self.active.pop(rid, None)
        # The file itself and its caption have gone to the chat, so the question that asked for
        # it is answered: without this line Nod waits out its whole answer window for nothing.
        self._say(rid, "TEXT", f"{name} ({size} bytes)")

    def _photo(self, rid, path):
        """Nod took a screenshot and left it at `path`; the picture goes to the chat itself,
        because a frame can only carry text."""
        if not self._transport():
            return
        self.out.put(("photo", rid, path.strip(), False))

    def _ask(self, rid, text):
        if not self._transport():
            return self._fail(rid, self.startup_error or "Telegram is not available.")
        with self.lock:
            # No clock until the question is actually on the wire: it may sit in the queue behind
            # a flood wait for minutes, and that wait is not the answer's window. The sender sets
            # the real deadline, so a question cannot time out before it was ever sent.
            self.active[rid] = {"deadline": float("inf"), "first": None, "text": ""}
        # Queued, not sent: a second question asked while the first is still open goes into the
        # queue behind it and this call returns at once, so Nod is never left waiting to be read.
        self._to_telegram(rid, "chat", text, ask=True)

    def _to_telegram(self, rid, kind, text, ask=False):
        if not self._transport():
            return self._fail(rid, self.startup_error or "Telegram is not available.")
        try:
            parts, cut = fit_parts(rid, kind, text)
        except Exception as e:
            if ask:
                return self._fail(rid, f"could not send to Telegram: {e}")
            return self._fail(rid, f"could not answer Instinct's file request: {e}")
        if cut:
            log(f"cut id={rid} chars={cut} reason=telegram-limit")
        last = len(parts) - 1
        for index, part in enumerate(parts):
            # The question's answer window opens when its last part has gone out.
            self.out.put(("text", rid, part, ask and index == last))

    # -- from Instinct (Telegram) ------------------------------------------
    def _pump(self):
        while not self.stop:
            try:
                raw = self.t.next_message(0.2)
            except Exception as e:
                self._fail_all(f"Telegram connection lost: {e}")
                return
            if raw is None:
                continue
            rid = peek_id(raw)
            if rid is None:
                log("drop id=none reason=untagged")
                continue                       # ordinary conversation
            with self.lock:
                st = self.active.get(rid)
            if st is None:
                st = self._command(rid, raw)
                if st is None:
                    log(f"drop id={rid} reason=no-pending")
                    continue                   # id we are not waiting for (late/unknown)
            log(f"match id={rid}")
            self._reply(rid, st, raw)

    def _command(self, rid, raw):
        """An order Instinct sends on its own, not as the answer to a question.

        While a folder is shared the owner can ask for a read, an edit, a command or a file at
        any time, so an id nobody is waiting on is still an order: it goes to Nod and its answer
        comes back on the same id. Only the act kinds travel this way; anything else on an id we
        are not waiting for is dropped exactly as before, so an ordinary message in the chat is
        still only a message."""
        m = _REPLY.match(raw.strip())
        if not m or m.group(2).upper() not in ("READ", "EDIT", "RUN", "FILE") + _CONTROL:
            return None
        st = {"deadline": float("inf"), "first": None, "text": "", "command": True,
              "created": time.monotonic()}
        with self.lock:
            self.active[rid] = st
        log(f"command id={rid} kind={m.group(2).upper()}")
        return st

    def _reply(self, rid, st, raw):
        now = time.monotonic()
        if st["first"] is not None:            # continuation of an earlier reply
            if now - st["first"] <= self.append_window:
                st["text"] = (st["text"] + "\n" + strip_continuation(raw)).strip()
            return
        m = _REPLY.match(raw.strip())
        if not m:
            return self._fail(rid, "Instinct sent a malformed reply.")
        status, same, rest = m.group(2), m.group(3), m.group(4) or ""
        body = "\n".join(p for p in (same, rest) if p != "").strip()
        up = status.upper()
        if up in ("READ", "EDIT", "RUN", "FILE") + _CONTROL:  # a request for Nod to act: pass through, Nod decides
            st["deadline"] = float("inf")      # Nod owns the clock while it asks the user
            self.emit(f"NOD#{rid} {up} {body}")
            return
        if up == "TEXT":                       # Instinct answered in plain words: the same as OK
            up = "OK"
        if up not in ("OK", "ERR"):
            return self._fail(rid, f"Instinct sent an unknown status '{status}'.")
        st["first"] = now
        st["text"] = body if up == "OK" else f"Instinct reported an error: {body}"
        threading.Timer(self.append_window, self._finish, (rid,)).start()

    def _finish(self, rid):
        with self.lock:
            st = self.active.pop(rid, None)
        if st:
            self._say(rid, "TEXT", st["text"] or "Instinct answered with an empty message.")

    def _fail_all(self, why):
        with self.lock:
            ids = list(self.active)
        for rid in ids:
            self._fail(rid, why)

    def _watch(self):
        while not self.stop:
            time.sleep(0.2)
            now = time.monotonic()
            with self.lock:
                late = [r for r, s in self.active.items()
                        if s["first"] is None and now > s["deadline"]]
                stale = [r for r, s in self.active.items()
                         if s.get("command") and now - s.get("created", now) > COMMAND_TTL]
                for rid in stale:
                    self.active.pop(rid, None)
            for rid in stale:
                log(f"expire id={rid} reason=command-unanswered")
            for rid in late:
                self._fail(rid, f"no reply from Instinct in {self.reply_timeout:g}s. Send the message again.")


def build_transport(env):
    """Returns (transport or None, error). Never prompts: no terminal is available."""
    try:
        api_id, api_hash = int(env.get("NOD_TG_API_ID", "")), env.get("NOD_TG_API_HASH", "")
    except ValueError:
        api_id, api_hash = 0, ""
    if not api_id or not api_hash:
        return None, "Telegram app id/hash are not set (NOD_TG_API_ID, NOD_TG_API_HASH)."
    from .transport import TelethonTransport
    try:
        t = TelethonTransport(api_id, api_hash, env.get("NOD_TG_PEER", "@instinct_telegram_bot"),
                              session=env.get("NOD_TG_SESSION", "nod-bridge"), interactive=False)
    except Exception as e:
        return None, str(e)
    return t, None


def _utf8(stream):
    """Windows gives a piped stream the ANSI code page, not UTF-8. A reply in Arabic then fails
    to encode and the frame is never written, so both ends of the pipe are pinned to UTF-8."""
    reconfigure = getattr(stream, "reconfigure", None)
    if reconfigure is None:
        return stream
    try:
        reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    return stream


def main(stdin=None, stdout=None, env=None):
    import os
    stdin, stdout, env = stdin or sys.stdin, stdout or sys.stdout, env or os.environ
    stdin, stdout = _utf8(stdin), _utf8(stdout)
    out_lock = threading.Lock()

    def emit(line):
        with out_lock:
            stdout.write(escape(line) + "\n")
            stdout.flush()

    # A login finished while this bridge was running left its session beside ours; take it
    # now, before the bridge opens the real file.
    promote(env.get("NOD_TG_SESSION", "nod-bridge"))
    t, err = build_transport(env)
    a = Adapter(t, emit, startup_error=err, env=env)
    for line in stdin:
        a.handle_line(unescape(line))
    a.stop = True


if __name__ == "__main__":
    main()
