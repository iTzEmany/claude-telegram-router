import json
import os
import shutil
import socket
import tempfile
import threading
import unittest
from unittest import mock

import tray


class Pure(unittest.TestCase):
    def test_state(self):
        for out, sock, want in [
            ("active\n", True, "active"), ("active", False, "error"), ("failed", False, "error"),
            ("activating", True, "stopped"), ("inactive", False, "stopped"), ("unknown", False, "stopped"),
        ]:
            self.assertEqual(tray.tray_state(out, sock), want, (out, sock))

    def test_labels(self):
        self.assertEqual(tray.menu_title("active"), "Telegram router · attivo")
        self.assertEqual(tray.menu_title("stopped"), "Telegram router · spento")
        self.assertEqual(tray.menu_title("error"), "Telegram router · errore")
        self.assertEqual(tray.chats_label(1), "1 chat aperta")
        self.assertEqual(tray.chats_label(3), "3 chat aperte")
        self.assertEqual(tray.chats_label(0), "0 chat aperte")
        self.assertIn("non raggiungibile", tray.chats_label(None))

    def test_group_link(self):
        self.assertEqual(tray.group_link(-1001234567890), "https://t.me/c/1234567890")
        for bad in (-123, 5, 0, "x", None):
            self.assertIsNone(tray.group_link(bad))

    def test_paths(self):
        self.assertEqual(tray.socket_path({"XDG_RUNTIME_DIR": "/run/x"}), "/run/x/telegram-router.sock")
        self.assertEqual(tray.socket_path({"XDG_RUNTIME_DIR": "rel"}), f"/run/user/{os.getuid()}/telegram-router.sock")
        self.assertEqual(tray.state_dir({"TELEGRAM_ROUTER_STATE_DIR": "/s"}), "/s")
        self.assertIsNone(tray.state_dir({"TELEGRAM_ROUTER_STATE_DIR": "rel"}))
        self.assertEqual(tray.state_dir({"HOME": "/h"}), "/h/.claude/channels/telegram")

    def test_group_chat_id(self):
        d = tempfile.mkdtemp()
        try:
            env = {"TELEGRAM_ROUTER_STATE_DIR": d}
            self.assertIsNone(tray.read_group_chat_id(env))
            with open(d + "/router.json", "w") as f:
                json.dump({"groupChatId": -1009}, f)
            self.assertEqual(tray.read_group_chat_id(env), -1009)
        finally:
            shutil.rmtree(d)


class Admin(unittest.TestCase):
    def serve(self, reply, hang=False):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        path = d + "/s.sock"
        srv = socket.socket(socket.AF_UNIX)
        self.addCleanup(srv.close)
        srv.bind(path)
        srv.listen(1)

        def run():
            c, _ = srv.accept()
            with c:
                self.got = c.recv(1024)
                if hang:
                    threading.Event().wait(1)
                else:
                    c.sendall(reply)

        threading.Thread(target=run, daemon=True).start()
        return path

    def test_ok(self):
        r = {"type": "admin_status_result", "sessions": [{"live": True}, {"live": False}]}
        p = self.serve(json.dumps(r).encode() + b"\n")
        st = tray.admin_status(p)
        self.assertEqual(self.got, b'{"type":"admin_status","v":1}\n')
        self.assertEqual(tray.live_chats(st), 1)

    def test_garbage(self):
        self.assertIsNone(tray.admin_status(self.serve(b"nope\n")))

    def test_timeout(self):
        self.assertIsNone(tray.admin_status(self.serve(b"", hang=True), timeout=0.2))

    def test_no_socket(self):
        self.assertIsNone(tray.admin_status("/tmp/does-not-exist.sock"))


class Restart(unittest.TestCase):
    def test_argv_no_shell(self):
        with mock.patch.object(tray.subprocess, "run", return_value=mock.Mock(returncode=0)) as r:
            self.assertTrue(tray.restart())
        self.assertEqual(r.call_args[0][0], ["systemctl", "--user", "--no-block", "restart", tray.UNIT])
        self.assertNotIn("shell", r.call_args[1])

    def test_failure(self):
        with mock.patch.object(tray.subprocess, "run", return_value=mock.Mock(returncode=1)):
            self.assertFalse(tray.restart())
        with mock.patch.object(tray.subprocess, "run", side_effect=OSError):
            self.assertFalse(tray.restart())

    def test_menu_item_wired(self):
        src = open(tray.__file__).read()
        self.assertIn('item("Riavvia"', src)
        self.assertIn('restart_item.set_sensitive(st == "active")', src)


class Launch(unittest.TestCase):
    def run_launch(self, exists, status):
        with mock.patch.object(tray, "systemctl"), mock.patch.object(tray, "notify") as n, \
            mock.patch.object(tray.time, "sleep") as sl, mock.patch.object(tray.os.path, "exists", side_effect=exists), \
            mock.patch.object(tray, "admin_status", return_value=status):
            tray.launch()
        return n, sl

    def test_ok(self):
        n, _ = self.run_launch(lambda p: True, {"sessions": [{"live": True}]})
        n.assert_called_once_with("Telegram router attivo", "1 chat aperta")

    def test_never_appears(self):
        n, sl = self.run_launch(lambda p: False, None)
        self.assertEqual(sl.call_count, 25)  # 25 x 0.2 s = 5 s
        self.assertIn("non raggiunto", n.call_args[0][0])

    def test_malformed_sessions(self):
        self.assertEqual(tray.live_chats({"sessions": None}), 0)
        self.assertEqual(tray.live_chats({"sessions": [None, 3, {"live": True}]}), 1)
        self.assertIsNone(tray.live_chats(None))

    def test_partial_reply(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        path = d + "/s.sock"
        srv = socket.socket(socket.AF_UNIX)
        self.addCleanup(srv.close)
        srv.bind(path)
        srv.listen(1)

        def run():
            c, _ = srv.accept()
            with c:
                c.recv(1024)
                c.sendall(b'{"type":"admin_status_result",')  # cut off, no newline
        threading.Thread(target=run, daemon=True).start()
        self.assertIsNone(tray.admin_status(path, timeout=0.5))


if __name__ == "__main__":
    unittest.main()
