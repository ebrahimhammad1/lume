import json, os, sys, threading, time, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.protocol import peek_id
from nodbridge.stdio_adapter import (CUT_MARK, MAX_PARTS, Adapter, escape, fit_parts,
                                     frames, unescape)
from nodbridge.transport import MockTransport

RID = "a1b2c3d4"


class Out:
    def __init__(self):
        self.lines, self.ev = [], threading.Event()
    def __call__(self, line):
        self.lines.append(line); self.ev.set()
    def wait(self, pred, t=3):
        end = time.time() + t
        while time.time() < end:
            if any(pred(l) for l in self.lines):
                return True
            time.sleep(0.02)
        return False


def make(responder, **kw):
    out = Out()
    kw.setdefault("reply_timeout", 1.0); kw.setdefault("append_window", 0.15)
    t = MockTransport(responder)
    return Adapter(t, out, **kw), t, out


class AdapterTests(unittest.TestCase):
    def test_chat_round_trip_tag_stripped(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\nhello from Instinct"])
        a.handle_line(f"NOD#{RID} ASK hi there")
        self.assertTrue(out.wait(lambda l: l.startswith(f"NOD#{RID} TEXT ")))
        self.assertIn(f"NOD#{RID} TEXT hello from Instinct", out.lines)
        self.assertEqual(t.sent, [f"#nod:{RID} chat\nhi there"])

    def test_untagged_and_unknown_ids_ignored(self):
        a, t, out = make(lambda s: ["just chatting", "#nod:deadbeef OK\nnot yours",
                                    f"#nod:{peek_id(s)} OK\nreal"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual([l for l in out.lines if " TEXT " in l], [f"NOD#{RID} TEXT real"])

    def test_err_reply_is_shown_as_error(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} ERR memory is empty"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: "Instinct reported an error: memory is empty" in l))

    def test_continuation_appended(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\npart one", f"#nod:{peek_id(s)} cont\npart two"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual(out.lines[-1], f"NOD#{RID} TEXT part one\npart two".replace("\n", "\n"))

    def test_multi_frame_ask_is_joined(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\nok"])
        a.handle_line(f"NOD#{RID} MORE first ")
        a.handle_line(f"NOD#{RID} ASK second")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual(t.sent, [f"#nod:{RID} chat\nfirst second"])

    def test_long_answer_chunked_under_3500_bytes(self):
        long = "ا" * 5000   # 2 bytes each
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\n{long}"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertTrue(all(len(l.encode()) <= 3500 for l in out.lines))
        self.assertTrue(out.lines[0].startswith(f"NOD#{RID} MORE "))
        joined = "".join(l.split(" ", 2)[2] for l in out.lines)
        self.assertEqual(joined, long)

    def test_file_request_passes_through_and_result_goes_back_not_executed(self):
        step = {"n": 0}
        def responder(s):
            rid = peek_id(s)
            if s.startswith(f"#nod:{rid} chat"):
                return [f'#nod:{rid} READ notes.txt']
            return []
        a, t, out = make(responder)
        a.handle_line(f"NOD#{RID} ASK read my notes")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} READ notes.txt"))
        a.handle_line(f"NOD#{RID} RESULT file body")
        time.sleep(0.1)
        self.assertEqual(t.sent[-1], f"#nod:{RID} result\nfile body")
        a.handle_line(f"NOD#{RID} DENIED user said no")
        time.sleep(0.1)
        self.assertEqual(t.sent[-1], f"#nod:{RID} denied\nuser said no")
        t.inject(f"#nod:{RID} OK\ndone")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} TEXT done"))

    def test_control_requests_pass_through_and_the_answer_goes_back(self):
        for verb, body in (("SETTINGS", '{"op":"get","key":"temperature"}'),
                           ("MODELS", '{"op":"list"}'),
                           ("BROWSER", '{"op":"state"}'),
                           ("TOOLS", '{"op":"list"}')):
            def responder(s, verb=verb, body=body):
                rid = peek_id(s)
                return [f"#nod:{rid} {verb}\n{body}"] if s.startswith(f"#nod:{rid} chat") else []
            a, t, out = make(responder)
            a.handle_line(f"NOD#{RID} ASK do the thing")
            self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} {verb} {body}"), out.lines)
            a.handle_line(f"NOD#{RID} RESULT ok")
            time.sleep(0.1)
            self.assertEqual(t.sent[-1], f"#nod:{RID} result\nok")
            a.handle_line(f"NOD#{RID} DENIED no")
            time.sleep(0.1)
            self.assertEqual(t.sent[-1], f"#nod:{RID} denied\nno")

    def test_photo_frame_sends_the_picture_to_the_chat(self):
        a, t, out = make(lambda s: [])
        a.handle_line("NOD#a1b2c3d4 PHOTO C:\\Temp\\lume-screenshots\\screen-1.png")
        time.sleep(0.1)
        self.assertEqual(t.files, ["C:\\Temp\\lume-screenshots\\screen-1.png"])
        self.assertEqual(t.sent, [])          # a picture is not a text message
        a.handle_line("NOD#a1b2c3d4 PHOTO C:\\Temp\\screen-2.png")
        time.sleep(0.1)
        self.assertEqual(len(t.files), 2)

    def test_a_failed_photo_is_swallowed_and_invents_no_frame(self):
        a, t, out = make(lambda s: [])
        def boom(path):
            raise RuntimeError("no such file")
        t.send_file = boom
        a.handle_line("NOD#a1b2c3d4 PHOTO C:\\gone.png")
        time.sleep(0.1)
        self.assertEqual([l for l in out.lines if " TEXT " in l], [])
        self.assertEqual(t.files, [])

    def test_edit_payload_with_newlines_survives_escape_round_trip(self):
        raw = 'NOD#a1b2c3d4 EDIT {"path":"a","edits":[{"oldText":"x\\ny","newText":"z"}]}'
        self.assertEqual(unescape(escape(raw)), raw)
        self.assertNotIn("\n", escape("a\r\nb\nc"))

    def test_no_reply_fails_visibly_with_resend_hint(self):
        a, t, out = make(lambda s: [], reply_timeout=0.4)
        a.handle_line(f"NOD#{RID} ASK anyone there")
        self.assertTrue(out.wait(lambda l: "no reply from Instinct" in l and "Send the message again" in l))

    def test_no_transport_fails_immediately_with_reason(self):
        out = Out()
        a = Adapter(None, out, startup_error="Telegram is not logged in.")
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertEqual(out.lines, [f"NOD#{RID} TEXT Instinct link failed: Telegram is not logged in."])

    def test_login_after_start_is_picked_up_without_a_restart(self):
        import nodbridge.stdio_adapter as adapter
        out = Out()
        a = Adapter(None, out, startup_error="Telegram is not logged in.", env={"NOD_TG_API_ID": "1"},
                    reply_timeout=1.0, append_window=0.15)
        t = MockTransport(lambda s: [f"#nod:{peek_id(s)} OK\nhello from Instinct"])
        original = adapter.build_transport
        adapter.build_transport = lambda env: (t, None)
        try:
            a.handle_line(f"NOD#{RID} ASK hi there")
            self.assertTrue(out.wait(lambda l: l.startswith(f"NOD#{RID} TEXT ")))
            self.assertIn(f"NOD#{RID} TEXT hello from Instinct", out.lines)
            self.assertEqual(t.sent, [f"#nod:{RID} chat\nhi there"])
        finally:
            adapter.build_transport = original

    def test_send_failure_fails_visibly(self):
        class Broken(MockTransport):
            def send(self, text): raise OSError("network is down")
        out = Out(); a = Adapter(Broken(lambda s: []), out)
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertTrue(out.wait(lambda l: "could not send to Telegram: network is down" in l))

    def test_connection_lost_fails_pending(self):
        class Dies(MockTransport):
            def next_message(self, timeout):
                time.sleep(0.1)
                raise ConnectionError("session dropped")
        out = Out(); a = Adapter(Dies(lambda s: []), out)
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertTrue(out.wait(lambda l: "Telegram connection lost" in l))

    def test_a_question_too_long_for_telegram_is_cut_not_failed(self):
        # 30,000 characters need 8 Telegram messages; the chat carries 6.
        a, t, out = make(lambda s: [])
        a.handle_line(f"NOD#{RID} ASK " + "x" * 30000)
        time.sleep(0.2)
        self.assertEqual(len(t.sent), MAX_PARTS)
        self.assertTrue(all(len(p) <= 4000 for p in t.sent))
        self.assertIn("cut:", t.sent[-1])
        self.assertFalse(any("too long for Telegram" in l for l in out.lines))

    def test_a_result_too_long_for_telegram_is_cut_and_the_turn_survives(self):
        # The bug the owner hit: a browser snapshot came back as 11 parts and the whole
        # answer was thrown away as "Instinct link failed".
        a, t, out = make(lambda s: [])
        a.handle_line(f"NOD#{RID} RESULT " + "x" * 40000)
        time.sleep(0.2)
        self.assertEqual(len(t.sent), MAX_PARTS)
        self.assertTrue(all(len(p) <= 4000 for p in t.sent))
        self.assertIn("cut:", t.sent[-1])
        self.assertTrue(t.sent[0].startswith(f"#nod:{RID} result"))
        self.assertFalse(any("could not answer" in l for l in out.lines))

    def test_fit_parts_leaves_a_fitting_answer_alone(self):
        parts, cut = fit_parts(RID, "result", "short answer")
        self.assertEqual(parts, [f"#nod:{RID} result\nshort answer"])
        self.assertEqual(cut, 0)

    def test_fit_parts_cuts_to_six_messages_and_says_how_much(self):
        parts, cut = fit_parts(RID, "result", "y" * 40000)
        self.assertEqual(len(parts), MAX_PARTS)
        self.assertGreater(cut, 0)
        self.assertTrue(parts[-1].endswith(CUT_MARK.strip()))

    def test_unknown_status_and_malformed_reply_fail(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} MAYBE\nx"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: "unknown status" in l))

    def test_cannot_reach_local_exec(self):
        import nodbridge.stdio_adapter as m
        src = open(m.__file__).read()
        for bad in ("subprocess", "os.system", "open(", "from .bridge", "import bridge"):
            self.assertNotIn(bad, src)

    def test_arabic_reply_survives_a_windows_code_page_stdout(self):
        # Windows gives a piped stdout the ANSI code page (cp1252 on an English install), so a
        # reply in Arabic used to fail to encode and the frame was never written: Nod saw
        # "match, emit, then nothing" and the turn timed out. main() pins the pipe to UTF-8.
        import io
        from nodbridge.stdio_adapter import _utf8
        raw = io.BytesIO()
        out = _utf8(io.TextIOWrapper(raw, encoding="cp1252", newline=""))
        self.assertEqual(out.encoding, "utf-8")
        reply = "OK وصلت. الرد ظهر في لومي؟"
        a = Adapter(MockTransport(lambda s: [f"#nod:{peek_id(s)} {reply}"]),
                    lambda line: (out.write(line + "\n"), out.flush()), append_window=0.05)
        a.handle_line(f"NOD#{RID} ASK hi")
        end = time.time() + 3
        while time.time() < end and b"TEXT" not in raw.getvalue():
            time.sleep(0.02)
        self.assertIn(f"NOD#{RID} TEXT وصلت. الرد ظهر في لومي؟",
                      raw.getvalue().decode("utf-8"))

    def test_a_windows_code_page_would_have_lost_that_frame(self):
        import io
        out = io.TextIOWrapper(io.BytesIO(), encoding="cp1252", newline="")
        with self.assertRaises(UnicodeEncodeError):
            out.write(f"NOD#{RID} TEXT وصلت\n")

    def test_a_failed_write_is_logged_instead_of_vanishing(self):
        import contextlib, io
        def emit(line):
            raise OSError("broken pipe")
        a = Adapter(MockTransport(lambda s: [f"#nod:{peek_id(s)} OK\nhello"]), emit,
                    append_window=0.05)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            a.handle_line(f"NOD#{RID} ASK hi")
            time.sleep(0.4)
        self.assertIn(f"emit failed id={RID} kind=TEXT reason=broken pipe", errors.getvalue())

    def test_main_runs_over_pipes_without_telegram(self):
        import io
        from nodbridge.stdio_adapter import main
        buf = io.StringIO()
        main(stdin=io.StringIO(f"NOD#{RID} ASK hi\n"), stdout=buf, env={})
        time.sleep(0.2)
        self.assertIn("not set (NOD_TG_API_ID", buf.getvalue())
        self.assertTrue(buf.getvalue().startswith(f"NOD#{RID} TEXT Instinct link failed"))

    def test_nods_own_text_frame_closes_the_question_it_came_from(self):
        a, t, out = make(lambda s: [])          # Instinct never answers
        a.handle_line(f"NOD#{RID} ASK open example.com")
        a.handle_line(f"NOD#{RID} TEXT Opened example.com.")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} TEXT Opened example.com."))
        self.assertNotIn(RID, a.active)

    def test_instinct_text_is_an_answer_not_an_unknown_status(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} TEXT\nOpened example.com."])
        a.handle_line(f"NOD#{RID} ASK open example.com")
        self.assertTrue(out.wait(lambda l: l.startswith(f"NOD#{RID} TEXT ")))
        self.assertIn(f"NOD#{RID} TEXT Opened example.com.", out.lines)
        self.assertFalse(any("unknown status" in l for l in out.lines))


    def test_a_file_answer_closes_the_question_it_came_from(self):
        import tempfile, os
        path = os.path.join(tempfile.mkdtemp(), "notes.txt")
        open(path, "w").write("hi")
        a, t, out = make(lambda s: [])
        a.handle_line(f"NOD#{RID} ASK send me the notes")
        a.handle_line(f"NOD#{RID} FILE " + json.dumps({"path": path, "name": "notes.txt", "size": 2}))
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} TEXT notes.txt (2 bytes)"))
        self.assertNotIn(RID, a.active)


class ConcurrentQuestionTests(unittest.TestCase):
    """Two questions open at the same time: every reply is matched by its own id, and a send
    that is slow (a Telegram flood wait) never holds the next question or its answer."""

    def test_two_questions_are_open_at_once_and_answered_by_id(self):
        t = MockTransport(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=5.0, append_window=0.1)
        a.handle_line("NOD#aaaaaaaa ASK first question")
        a.handle_line("NOD#bbbbbbbb ASK second question")
        end = time.time() + 3                      # sends are queued, so give the sender a moment
        while time.time() < end and len(t.sent) < 2:
            time.sleep(0.02)
        self.assertEqual(t.sent, ["#nod:aaaaaaaa chat\nfirst question",
                                  "#nod:bbbbbbbb chat\nsecond question"])
        self.assertEqual(sorted(a.active), ["aaaaaaaa", "bbbbbbbb"])
        t.inject("#nod:bbbbbbbb OK answer for B")
        self.assertTrue(out.wait(lambda l: l == "NOD#bbbbbbbb TEXT answer for B"))
        self.assertIn("aaaaaaaa", a.active)          # the first question is still open
        t.inject("#nod:aaaaaaaa OK answer for A")
        self.assertTrue(out.wait(lambda l: l == "NOD#aaaaaaaa TEXT answer for A"))
        self.assertEqual(out.lines, ["NOD#bbbbbbbb TEXT answer for B",
                                     "NOD#aaaaaaaa TEXT answer for A"])

    def test_a_slow_send_does_not_hold_the_next_question(self):
        sent_at, started = [], time.monotonic()

        class Slow(MockTransport):
            def send(self, text):
                time.sleep(0.3)
                sent_at.append(round(time.monotonic() - started, 2))
                self.sent.append(text)

        t = Slow(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=5.0, append_window=0.1)
        began = time.monotonic()
        a.handle_line("NOD#aaaaaaaa ASK first question")
        a.handle_line("NOD#bbbbbbbb ASK second question")
        self.assertLess(time.monotonic() - began, 0.2)   # neither call waited on a send
        self.assertEqual(sorted(a.active), ["aaaaaaaa", "bbbbbbbb"])
        end = time.time() + 3
        while time.time() < end and len(t.sent) < 2:
            time.sleep(0.02)
        self.assertEqual(len(t.sent), 2)
        self.assertGreaterEqual(sent_at[1] - sent_at[0], 0.25)   # sent in order, one at a time

    def test_a_send_slower_than_the_answer_window_does_not_time_the_question_out(self):
        class VerySlow(MockTransport):
            def send(self, text):
                time.sleep(0.9)
                self.sent.append(text)

        t = VerySlow(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=0.6, append_window=0.1)
        a.handle_line("NOD#aaaaaaaa ASK slow question")
        time.sleep(0.75)                       # past the answer window, send still in flight
        self.assertEqual(out.lines, [])        # nothing failed while it was only queued
        self.assertIn("aaaaaaaa", a.active)
        t.inject("#nod:aaaaaaaa OK finally")
        self.assertTrue(out.wait(lambda l: l == "NOD#aaaaaaaa TEXT finally"))

    def test_a_failed_send_fails_only_its_own_question(self):
        class Flaky(MockTransport):
            def __init__(self, responder):
                super().__init__(responder)
                self.calls = 0

            def send(self, text):
                self.calls += 1
                if self.calls == 1:
                    raise OSError("network is down")
                self.sent.append(text)

        t = Flaky(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=5.0, append_window=0.1)
        a.handle_line("NOD#aaaaaaaa ASK first")
        a.handle_line("NOD#bbbbbbbb ASK second")
        self.assertTrue(out.wait(lambda l: "network is down" in l))
        self.assertEqual([l for l in out.lines if "network is down" in l],
                         ["NOD#aaaaaaaa TEXT Instinct link failed: could not send to "
                          "Telegram: network is down"])
        self.assertIn("bbbbbbbb", a.active)    # the other question is untouched
        t.inject("#nod:bbbbbbbb OK still here")
        self.assertTrue(out.wait(lambda l: l == "NOD#bbbbbbbb TEXT still here"))

    def test_a_file_and_its_caption_keep_their_order(self):
        order = []

        class Recording(MockTransport):
            def send(self, text):
                order.append(("text", text.split("\n")[0]))
                self.sent.append(text)

            def send_file(self, path):
                order.append(("file", os.path.basename(path)))
                self.files.append(path)

        t = Recording(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=5.0, append_window=0.1)
        import tempfile
        handle = tempfile.NamedTemporaryFile(delete=False, suffix=".txt")
        handle.write(b"hi")
        handle.close()
        a.handle_line("NOD#aaaaaaaa FILE " + json.dumps({"path": handle.name, "name": "notes.txt"}))
        self.assertTrue(out.wait(lambda l: "notes.txt" in l))
        time.sleep(0.2)
        self.assertEqual([k for k, _ in order], ["file", "text"])
        self.assertEqual(order[1][1], "#nod:aaaaaaaa result")


class UnpromptedCommandTests(unittest.TestCase):
    """Orders Instinct sends while no question is open: the id is not a reply, it is an order."""

    OTHER = "b2c3d4e5"

    def test_a_read_with_no_question_open_still_reaches_nod(self):
        a, t, out = make(lambda s: [])
        t.inject(f"#nod:{RID} READ\nnotes.txt")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} READ notes.txt"))

    def test_the_answer_comes_back_on_the_same_id(self):
        a, t, out = make(lambda s: [])
        t.inject(f"#nod:{RID} RUN\necho hi")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} RUN echo hi"))
        a.handle_line(f"NOD#{RID} RESULT exit 0: hi")
        end = time.time() + 3
        while time.time() < end and not any(x.startswith(f"#nod:{RID} result") for x in t.sent):
            time.sleep(0.02)              # sends are queued, so give the sender a moment
        self.assertTrue(any(x.startswith(f"#nod:{RID} result") for x in t.sent))
        self.assertIn("hi", "\n".join(t.sent))

    def test_a_plain_message_with_no_question_is_still_dropped(self):
        a, t, out = make(lambda s: [])
        t.inject(f"#nod:{RID} OK\nhello")
        t.inject("just a message")
        time.sleep(0.3)
        self.assertEqual(out.lines, [])
        self.assertEqual(a.active, {})

    def test_an_order_does_not_disturb_an_open_question(self):
        a, t, out = make(lambda s: [])
        a.handle_line(f"NOD#{RID} ASK what is in notes.txt")
        self.assertIn(RID, a.active)
        t.inject(f"#nod:{self.OTHER} READ\nnotes.txt")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{self.OTHER} READ notes.txt"))
        self.assertIn(RID, a.active)
        self.assertIn(self.OTHER, a.active)

    def test_a_second_message_does_not_wait_for_the_first_answer(self):
        class Slow(MockTransport):
            def send(self, text):
                time.sleep(0.4)
                self.sent.append(text)

        t = Slow(lambda s: [])
        out = Out()
        a = Adapter(t, out, reply_timeout=5.0, append_window=0.1)
        t.inject(f"#nod:{RID} READ\none.txt")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} READ one.txt"))
        a.handle_line(f"NOD#{RID} RESULT exit 0: one")     # a slow send is now in flight
        time.sleep(0.05)
        began = time.monotonic()
        t.inject(f"#nod:{self.OTHER} READ\ntwo.txt")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{self.OTHER} READ two.txt", 0.35))
        self.assertLess(time.monotonic() - began, 0.35)     # it did not queue behind the send
        a.handle_line(f"NOD#{self.OTHER} RESULT exit 0: two")
        end = time.time() + 3
        while time.time() < end and len(t.sent) < 2:
            time.sleep(0.02)
        self.assertEqual([x.split("\n")[0] for x in t.sent],
                         [f"#nod:{RID} result", f"#nod:{self.OTHER} result"])

    def test_a_dead_order_is_forgotten_without_a_failure_line(self):
        from nodbridge import stdio_adapter as sa
        keep, sa.COMMAND_TTL = sa.COMMAND_TTL, 0.1
        try:
            a, t, out = make(lambda s: [], reply_timeout=30.0)
            t.inject(f"#nod:{RID} READ\nnotes.txt")
            self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} READ notes.txt"))
            end = time.time() + 2.0
            while time.time() < end and RID in a.active:
                time.sleep(0.05)
            self.assertNotIn(RID, a.active)
            self.assertFalse(any("Instinct link failed" in l for l in out.lines))
        finally:
            sa.COMMAND_TTL = keep


if __name__ == "__main__":
    unittest.main()
