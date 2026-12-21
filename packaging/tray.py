#!/usr/bin/python3
"""Top-bar indicator and launcher for the Telegram router (system Python, gi + AyatanaAppIndicator3).

Pure state logic lives at module level (no gi import) so tests run without gi.
The tray never reads .env or any token: it only talks to the router socket.
"""

import json
import os
import socket
import subprocess
import sys
import time

UNIT = "telegram-router"


def tray_state(is_active, socket_exists):
    """`systemctl --user is-active` stdout + socket -> active|stopped|error.

    "activating" counts as stopped (grey): the next 5 s refresh shows the result.
    """
    s = is_active.strip()
    if s == "active":
        return "active" if socket_exists else "error"
    if s == "failed":
        return "error"
    return "stopped"


def menu_title(state):
    return "Telegram router · " + {"active": "attivo", "stopped": "spento"}.get(state, "errore")


def chats_label(n):
    if n is None:
        return "chat: router non raggiungibile"
    return "1 chat aperta" if n == 1 else f"{n} chat aperte"


def group_link(group_chat_id):
    s = str(group_chat_id)
    if isinstance(group_chat_id, int) and s.startswith("-100") and s[4:].isdigit():
        return "https://t.me/c/" + s[4:]
    return None


def socket_path(env=None):
    env = os.environ if env is None else env
    x = env.get("XDG_RUNTIME_DIR", "")
    d = x if x.startswith("/") else f"/run/user/{os.getuid()}"
    return d + "/telegram-router.sock"


def state_dir(env=None):
    env = os.environ if env is None else env
    d = env.get("TELEGRAM_ROUTER_STATE_DIR")
    if d:
        return d if d.startswith("/") else None
    return env["HOME"] + "/.claude/channels/telegram" if env.get("HOME") else None


def read_group_chat_id(env=None):
    d = state_dir(env)
    if d is None:
        return None
    try:
        with open(d + "/router.json") as f:
            v = json.load(f)["groupChatId"]
        return v if isinstance(v, int) else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def admin_status(sock_path, timeout=2.0):
    """One admin_status round trip; None on any error or timeout."""
    try:
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(timeout)
            s.connect(sock_path)
            s.sendall(b'{"type":"admin_status","v":1}\n')
            buf = b""
            while b"\n" not in buf:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
        r = json.loads(buf.split(b"\n")[0])
        return r if isinstance(r, dict) and r.get("type") == "admin_status_result" else None
    except (OSError, ValueError):
        return None


def live_chats(status):
    if status is None:
        return None
    sessions = status.get("sessions")
    if not isinstance(sessions, list):
        return 0
    return sum(1 for x in sessions if isinstance(x, dict) and x.get("live"))


def is_active():
    try:
        r = subprocess.run(["systemctl", "--user", "is-active", UNIT], capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return "failed"  # unreadable state shows as error
    return r.stdout


def systemctl(verb, block=True):
    cmd = ["systemctl", "--user"] + ([] if block else ["--no-block"]) + [verb, UNIT]
    try:
        return subprocess.run(cmd, capture_output=True, timeout=10).returncode
    except (OSError, subprocess.SubprocessError):
        return 1


def restart():
    """Restart the service like the toggle does (no-block); False when systemctl failed."""
    return systemctl("restart", block=False) == 0


def notify(title, body=""):
    try:
        subprocess.run(["notify-send", "-i", ICON_DIR + "/telegram-router.svg", title, body], timeout=5)
    except (OSError, subprocess.SubprocessError):
        pass


def cli_bin():
    here = os.path.dirname(os.path.abspath(__file__))
    for p in (os.path.expanduser("~/.local/bin/telegram-router"), here + "/../bin/telegram-router"):
        if os.path.exists(p):
            return p
    return None


ICON_DIR = os.path.dirname(os.path.abspath(__file__)) + "/icons"


def launch():
    """Start the unit, wait <= 5 s for the socket, notify."""
    systemctl("start")
    sp = socket_path()
    for _ in range(25):
        if os.path.exists(sp):
            break
        time.sleep(0.2)
    n = live_chats(admin_status(sp)) if os.path.exists(sp) else None
    if n is None:
        notify("Telegram router non raggiunto", "Avvio non riuscito: controlla `telegram-router status`.")
    else:
        notify("Telegram router attivo", chats_label(n))


def main():
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import AyatanaAppIndicator3 as AI
    from gi.repository import Gio, GLib, Gtk

    if "--launch" in sys.argv:
        launch()  # before app.run: also works when a running tray takes over this launch
    app = Gtk.Application(application_id="local.telegram_router.Tray")
    quit_action = Gio.SimpleAction.new("quit", None)  # scripts stop the tray over D-Bus (rollback.sh, uninstall.sh)
    quit_action.connect("activate", lambda *_a: app.quit())
    app.add_action(quit_action)

    def on_activate(_app):
        if getattr(app, "_running", False):
            return  # second launch handed over: the tray keeps going
        app._running = True
        app.hold()
        ind = AI.Indicator.new("telegram-router", "telegram-router-stopped", AI.IndicatorCategory.APPLICATION_STATUS)
        ind.set_icon_theme_path(ICON_DIR)
        ind.set_status(AI.IndicatorStatus.ACTIVE)
        menu = Gtk.Menu()

        def item(label, cb=None):
            i = Gtk.MenuItem(label=label)
            if cb:
                i.connect("activate", cb)
            else:
                i.set_sensitive(False)
            menu.append(i)
            return i

        title = item("")
        chats = item("")
        menu.append(Gtk.SeparatorMenuItem())
        toggle = item("", lambda _i: on_toggle())
        restart_item = item("Riavvia", lambda _i: on_restart())
        link = item("Apri gruppo Telegram", lambda _i: Gio.AppInfo.launch_default_for_uri(link.url, None))
        item("Stato dettagliato…", lambda _i: detail())
        item("Esci", lambda _i: app.quit())
        menu.show_all()
        ind.set_menu(menu)

        def on_toggle():
            verb = "stop" if toggle.state == "active" else "start"
            if systemctl(verb, block=False) != 0:
                notify("Telegram router", "Comando non riuscito: " + ("arresto" if verb == "stop" else "avvio"))
            refresh()

        def on_restart():
            if not restart():
                notify("Telegram router", "Comando non riuscito: riavvio")
            refresh()

        def detail():
            b = cli_bin()
            try:
                out = subprocess.run([b, "status"], capture_output=True, text=True, timeout=5).stdout if b else ""
            except (OSError, subprocess.SubprocessError):
                out = ""
            notify("Telegram router", out.strip()[:600] or "stato non disponibile")

        # shortcut: systemctl + router query run on the GTK loop (menu can stall ≤ 2.5 s with a hung router), move to a thread if it bites
        def refresh():
            try:
                sp = socket_path()
                st = tray_state(is_active(), os.path.exists(sp))
                toggle.state = st
                ind.set_icon_full("telegram-router-" + st, menu_title(st))
                title.set_label(menu_title(st))
                chats.set_label(chats_label(live_chats(admin_status(sp, 0.5)) if st == "active" else None))
                restart_item.set_sensitive(st == "active")
                toggle.set_label("Ferma" if st == "active" else "Avvia")
                link.url = group_link(read_group_chat_id()) or ""
                link.set_sensitive(bool(link.url))
            except Exception:  # noqa: BLE001 - an exception would drop the GLib timer
                pass
            return True

        refresh()
        GLib.timeout_add_seconds(5, refresh)

    app.connect("activate", on_activate)
    sys.exit(app.run([sys.argv[0]]))


if __name__ == "__main__":
    main()
