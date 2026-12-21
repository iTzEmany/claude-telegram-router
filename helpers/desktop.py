"""Desktop helper for the router (run as `python3 -I helpers/desktop.py <cmd>`; stdlib + gi only).

screenshot   stdout: file path of the PNG; stderr: one reason word; exit 0 ok, 2 usage,
             3 no-session-bus / no-portal / no-gi, 4 denied, 5 timeout, 6 bad-response
sleep-watch  holds a logind delay inhibitor; stdout lines `sleep` (PrepareForSleep true) and
             `resume` (false); stdin line `ack` releases the lock early; the lock is
             released after 4 s anyway; re-taken on resume (if that fails: `resume` then
             `lock-lost`, exit 3 so the router restarts the helper). exit 0 on stdin EOF,
             3 no-system-bus / no-inhibitor / no-gi
"""

import os
import secrets
import sys
import urllib.parse

SCREENSHOT_TIMEOUT = 5
ACK_TIMEOUT = 4
EXIT_USAGE, EXIT_NO_BUS, EXIT_DENIED, EXIT_TIMEOUT, EXIT_BAD = 2, 3, 4, 5, 6


class Fail(Exception):
    def __init__(self, reason, code):
        super().__init__(reason)
        self.reason, self.code = reason, code


# ---- screenshot -------------------------------------------------------------


def take_screenshot(bus):
    """bus: unique_name, subscribe(path, cb(code, results)), call(token), wait(timeout, done)."""
    token = "tgr" + secrets.token_hex(8)
    sender = bus.unique_name.lstrip(":").replace(".", "_")
    got = []
    bus.subscribe(f"/org/freedesktop/portal/desktop/request/{sender}/{token}", lambda c, r: got.append((c, r)))
    bus.call(token)
    bus.wait(SCREENSHOT_TIMEOUT, lambda: bool(got))
    if not got:
        raise Fail("timeout", EXIT_TIMEOUT)
    code, results = got[0]
    if code != 0:
        raise Fail("denied", EXIT_DENIED)
    uri = results.get("uri", "")
    if not uri.startswith("file://"):
        raise Fail("bad-response", EXIT_BAD)
    return urllib.parse.unquote(urllib.parse.urlparse(uri).path)


class PortalBus:
    def __init__(self):
        from gi.repository import Gio, GLib

        self.Gio, self.GLib = Gio, GLib
        try:
            self.conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        except GLib.Error:
            raise Fail("no-session-bus", EXIT_NO_BUS) from None
        self.unique_name = self.conn.get_unique_name()

    def subscribe(self, path, cb):
        def on_signal(_c, _s, _p, _i, _n, params):
            code, results = params.unpack()
            cb(code, results)

        self.conn.signal_subscribe(
            "org.freedesktop.portal.Desktop",
            "org.freedesktop.portal.Request",
            "Response",
            path,
            None,
            self.Gio.DBusSignalFlags.NONE,
            on_signal,
        )

    def call(self, token):
        V = self.GLib.Variant
        opts = {"interactive": V("b", False), "handle_token": V("s", token)}
        try:
            self.conn.call_sync(
                "org.freedesktop.portal.Desktop",
                "/org/freedesktop/portal/desktop",
                "org.freedesktop.portal.Screenshot",
                "Screenshot",
                V("(sa{sv})", ("", opts)),
                None,
                self.Gio.DBusCallFlags.NONE,
                SCREENSHOT_TIMEOUT * 1000,
                None,
            )
        except self.GLib.Error as e:
            if "ServiceUnknown" in e.message or "NameHasNoOwner" in e.message:
                raise Fail("no-portal", EXIT_NO_BUS) from None
            raise Fail("denied", EXIT_DENIED) from None

    def wait(self, timeout, done):
        ctx = self.GLib.MainContext.default()
        end = self.GLib.get_monotonic_time() + timeout * 1_000_000
        while not done() and self.GLib.get_monotonic_time() < end:
            ctx.iteration(False)
            self.GLib.usleep(10_000)


# ---- sleep-watch ------------------------------------------------------------


class SleepWatch:
    """Lock logic. take() -> fd, release(fd), emit(str), schedule(sec, fn) -> handle, cancel(handle)."""

    def __init__(self, take, release, emit, schedule, cancel, die=lambda: None):
        self.die = die
        self.take, self.release_fd, self.emit = take, release, emit
        self.schedule, self.cancel = schedule, cancel
        self.fd = self.timer = None
        self.pending = False

    def start(self):
        self.fd = self.take()

    def release(self):
        if self.timer is not None:
            self.cancel(self.timer)
            self.timer = None
        self.pending = False
        if self.fd is not None:
            self.release_fd(self.fd)
            self.fd = None

    def on_prepare(self, going_to_sleep):
        if going_to_sleep:
            self.pending = True
            self.emit("sleep")
            self.timer = self.schedule(ACK_TIMEOUT, self._timeout)
        else:
            self.release()
            try:
                self.fd = self.take()
            except Exception:  # must not escape the GLib callback
                self.emit("resume")
                self.emit("lock-lost")
                self.die()
                return
            self.emit("resume")

    def _timeout(self):
        self.timer = None
        self.release()

    def on_line(self, line):
        if line.strip() == "ack" and self.pending:
            self.release()


def sleep_watch():
    from gi.repository import Gio, GLib

    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    except GLib.Error:
        raise Fail("no-system-bus", EXIT_NO_BUS) from None

    def take():
        try:
            _, fds = bus.call_with_unix_fd_list_sync(
                "org.freedesktop.login1",
                "/org/freedesktop/login1",
                "org.freedesktop.login1.Manager",
                "Inhibit",
                GLib.Variant("(ssss)", ("sleep", "telegram-router", "pre-suspend alert", "delay")),
                GLib.VariantType("(h)"),
                Gio.DBusCallFlags.NONE,
                2000,
                None,
                None,
            )
        except GLib.Error:
            raise Fail("no-inhibitor", EXIT_NO_BUS) from None
        return fds.get(0)

    def schedule(sec, fn):
        def once():
            fn()
            return False

        return GLib.timeout_add_seconds(sec, once)

    loop = GLib.MainLoop()
    lost = []

    def die():
        lost.append(1)
        loop.quit()

    watch = SleepWatch(take, os.close, lambda w: print(w, flush=True), schedule, GLib.source_remove, die)
    watch.start()
    bus.signal_subscribe(
        "org.freedesktop.login1",
        "org.freedesktop.login1.Manager",
        "PrepareForSleep",
        "/org/freedesktop/login1",
        None,
        Gio.DBusSignalFlags.NONE,
        lambda _c, _s, _p, _i, _n, params: watch.on_prepare(params.unpack()[0]),
    )
    buf = b""

    def on_stdin(fd, _cond):
        nonlocal buf
        data = os.read(fd, 4096)
        if not data:  # parent gone: drop the lock and leave
            loop.quit()
            return False
        *lines, buf = (buf + data).split(b"\n")
        for ln in lines:
            watch.on_line(ln.decode("utf-8", "replace"))
        return True

    GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP, on_stdin)
    loop.run()
    watch.release()
    if lost:
        raise Fail("lock-lost", EXIT_NO_BUS)


def main(argv):
    if len(argv) != 2 or argv[1] not in ("screenshot", "sleep-watch"):
        print("usage", file=sys.stderr)
        return EXIT_USAGE
    try:
        if argv[1] == "screenshot":
            print(take_screenshot(PortalBus()), flush=True)
        else:
            sleep_watch()
    except ImportError:
        print("no-gi", file=sys.stderr)
        return EXIT_NO_BUS
    except Fail as e:
        print(e.reason, file=sys.stderr)
        return e.code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
