import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import desktop  # noqa: E402  (gi is imported lazily, never needed here)


class FakeBus:
    unique_name = ":1.42"

    def __init__(self, response=None, call_error=None):
        self.response, self.call_error, self.cb, self.path = response, call_error, None, None

    def subscribe(self, path, cb):
        self.path, self.cb = path, cb

    def call(self, token):
        if self.call_error:
            raise self.call_error

    def wait(self, timeout, done):
        self.timeout = timeout
        if self.response:
            self.cb(*self.response)


class Screenshot(unittest.TestCase):
    def test_path_from_uri(self):
        bus = FakeBus((0, {"uri": "file:///home/u/Pictures/a%20b.png"}))
        self.assertEqual(desktop.take_screenshot(bus), "/home/u/Pictures/a b.png")
        self.assertTrue(bus.path.startswith("/org/freedesktop/portal/desktop/request/1_42/tgr"))
        self.assertEqual(bus.timeout, 5)

    def test_timeout(self):
        with self.assertRaises(desktop.Fail) as c:
            desktop.take_screenshot(FakeBus())
        self.assertEqual((c.exception.reason, c.exception.code), ("timeout", 5))

    def test_denied(self):
        with self.assertRaises(desktop.Fail) as c:
            desktop.take_screenshot(FakeBus((1, {})))
        self.assertEqual((c.exception.reason, c.exception.code), ("denied", 4))

    def test_bad_response(self):
        with self.assertRaises(desktop.Fail) as c:
            desktop.take_screenshot(FakeBus((0, {})))
        self.assertEqual(c.exception.reason, "bad-response")

    def test_no_portal(self):
        err = desktop.Fail("no-portal", 3)
        with self.assertRaises(desktop.Fail) as c:
            desktop.take_screenshot(FakeBus(call_error=err))
        self.assertEqual((c.exception.reason, c.exception.code), ("no-portal", 3))

    def test_usage(self):
        self.assertEqual(desktop.main(["x", "bogus"]), 2)


class Watch(unittest.TestCase):
    def setUp(self):
        self.out, self.released, self.timers, self.cancelled, self.n = [], [], [], [], 0

        def take():
            self.n += 1
            return 100 + self.n

        def schedule(sec, fn):
            self.timers.append((sec, fn))
            return len(self.timers) - 1

        self.w = desktop.SleepWatch(take, self.released.append, self.out.append, schedule, self.cancelled.append)
        self.w.start()

    def test_ack_releases(self):
        self.w.on_prepare(True)
        self.assertEqual(self.out, ["sleep"])
        self.assertEqual(self.released, [])
        self.w.on_line("ack\n")
        self.assertEqual(self.released, [101])
        self.assertEqual(self.cancelled, [0])

    def test_timeout_releases(self):
        self.w.on_prepare(True)
        sec, fn = self.timers[0]
        self.assertEqual(sec, 4)
        fn()
        self.assertEqual(self.released, [101])
        self.w.on_line("ack")  # late ack: nothing left to release
        self.assertEqual(self.released, [101])

    def test_ack_without_sleep_ignored(self):
        self.w.on_line("ack")
        self.assertEqual(self.released, [])

    def test_resume_retakes(self):
        self.w.on_prepare(True)
        self.w.on_line("ack")
        self.w.on_prepare(False)
        self.assertEqual(self.out, ["sleep", "resume"])
        self.assertEqual(self.w.fd, 102)

    def test_non_ack_line_keeps_lock(self):
        self.w.on_prepare(True)
        for ln in ("nack", "ack now", "", "ACK"):
            self.w.on_line(ln)
        self.assertEqual(self.released, [])

    def test_resume_take_failure_reports_and_dies(self):
        died = []
        calls = []

        def take():
            calls.append(1)
            if len(calls) > 1:
                raise desktop.Fail("no-inhibitor", 3)
            return 7

        w = desktop.SleepWatch(take, lambda fd: None, self.out.append, lambda s, f: 0, lambda h: None, lambda: died.append(1))
        w.start()
        w.on_prepare(False)  # must not raise
        self.assertEqual(self.out, ["resume", "lock-lost"])
        self.assertEqual(died, [1])
        self.assertIsNone(w.fd)


if __name__ == "__main__":
    unittest.main()
