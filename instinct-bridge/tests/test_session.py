import os, sys, tempfile, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge import session as session_module
from nodbridge.session import login_path, promote


class SessionFiles(unittest.TestCase):
    def test_relative_names_are_left_alone(self):
        self.assertEqual(login_path("nod-bridge"), "nod-bridge")
        self.assertFalse(promote("nod-bridge"))

    def test_the_login_keeps_its_own_file_beside_the_bridges(self):
        self.assertEqual(login_path("/home/u/lume/nod-bridge"), "/home/u/lume/nod-bridge.login")

    def test_a_finished_login_is_moved_into_place(self):
        with tempfile.TemporaryDirectory() as d:
            real = os.path.join(d, "nod-bridge")
            with open(login_path(real) + ".session", "wb") as f:
                f.write(b"new")
            with open(real + ".session", "wb") as f:
                f.write(b"old")
            self.assertTrue(promote(real))
            with open(real + ".session", "rb") as f:
                self.assertEqual(f.read(), b"new")
            self.assertFalse(os.path.exists(login_path(real) + ".session"))

    def test_a_locked_target_is_left_for_the_next_start(self):
        with tempfile.TemporaryDirectory() as d:
            real = os.path.join(d, "nod-bridge")
            source = login_path(real) + ".session"
            with open(source, "wb") as f:
                f.write(b"new")
            with open(real + ".session", "wb") as f:
                f.write(b"old")
            original = session_module.os.replace

            def locked(a, b):
                raise PermissionError("the bridge holds the file")

            session_module.os.replace = locked
            try:
                self.assertFalse(promote(real))
            finally:
                session_module.os.replace = original
            self.assertTrue(os.path.exists(source))
            with open(real + ".session", "rb") as f:
                self.assertEqual(f.read(), b"old")


if __name__ == "__main__":
    unittest.main()
