"""PermissionRequest hook for AskUserQuestion (question_wait protocol): decisions, retries, terminal-answer detection."""
import importlib.machinery, importlib.util, io, json, os, queue, shutil, signal, socket, subprocess, sys, tempfile, threading, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "telegram-mirror.py")
sys.path.insert(0, HERE)
import question_wait as qw

QS = [
    {"question": "Color?", "header": "Color", "multiSelect": False,
     "options": [{"label": "Red", "description": "r"}, {"label": "Green"}, {"label": "Blue"}]},
    {"question": "Toppings?", "header": "Top", "multiSelect": True,
     "options": [{"label": "Cheese"}, {"label": "Ham"}, {"label": "Olives"}]},
]
TEXTS = [q["question"] for q in QS]


def event(tool="AskUserQuestion", qs=QS, tp="/nonexistent"):
    return {"session_id": "s", "transcript_path": tp, "cwd": "/", "hook_event_name": "PermissionRequest",
            "tool_name": tool, "tool_input": {"questions": qs}}


def allow(answers, qs=QS):
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest",
            "decision": {"behavior": "allow", "updatedInput": {"questions": qs, "answers": answers}}}}


OPT = lambda *i: {"kind": "options", "idx": list(i)}
GOOD = {"type": "question_answer", "answers": [OPT(1), OPT(0, 2)]}
GOOD_OUT = allow({"Color?": "Green", "Toppings?": "Cheese, Olives"})
_dirs = []


def tmp():
    d = tempfile.mkdtemp(prefix="qw", dir="/tmp")  # unix socket paths are short-limited
    _dirs.append(d)
    return d


def tearDownModule():
    for d in _dirs:
        shutil.rmtree(d, ignore_errors=True)


class Conn:
    def __init__(self, s):
        self.s, self.buf = s, b""

    def get(self, timeout=10):
        self.s.settimeout(timeout)
        while b"\n" not in self.buf:
            d = self.s.recv(65536)
            if not d:
                return None
            self.buf += d
        ln, self.buf = self.buf.split(b"\n", 1)
        return json.loads(ln)

    def send(self, m):
        self.s.sendall(json.dumps(m).encode() + b"\n")

    def close(self):
        self.s.close()


class Router:
    def __init__(self, path):
        self.path, self.conns, self.srv, self.all = path, queue.Queue(), None, []
        self.start()

    def start(self):
        self.srv = srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(self.path)
        srv.listen(8)
        threading.Thread(target=self._accept, args=(srv,), daemon=True).start()

    def _accept(self, srv):
        while True:
            try:
                s, _ = srv.accept()
            except OSError:
                return
            self.all.append(s)
            self.conns.put(Conn(s))

    def accept(self, timeout=10):
        return self.conns.get(timeout=timeout)

    def stop(self):
        self.srv.close()
        os.unlink(self.path)

    def close(self):
        for s in self.all:
            s.close()


class RunCase(unittest.TestCase):
    def setUp(self):
        self.path = os.path.join(tmp(), "r.sock")
        self.router = Router(self.path)
        self.addCleanup(self.router.close)
        self.addCleanup(lambda: os.path.exists(self.path) and self.router.stop())
        self.flags = {"ended": False, "alive": True}
        self.connects = 0

    def start(self, ev=None, ended=None):
        ev = ev or event()
        self.out, self.err = io.StringIO(), []
        inner = qw.unix_connect(self.path)

        def connect():
            self.connects += 1
            return inner()

        def go():
            try:
                qw.run({"type": "question_wait", "v": 1, "claudePid": 7, "questions": []}, ev, self.out, connect,
                       ended or (lambda: self.flags["ended"]), lambda: self.flags["alive"],
                       period=0.05, lo=0.01, hi=0.04, sleep=lambda t: threading.Event().wait(min(t, 0.01)))
            except BaseException as e:
                self.err.append(e)

        self.t = threading.Thread(target=go, daemon=True)
        self.t.start()

    def finish(self):
        self.t.join(10)
        self.assertFalse(self.t.is_alive())

    def out_json(self):
        return json.loads(self.out.getvalue()) if self.out.getvalue() else None


class Decisions(RunCase):
    def test_answer_single_multi_printed_then_taken(self):
        self.start()
        c = self.router.accept()
        self.assertEqual(c.get()["type"], "question_wait")
        c.send(GOOD)
        self.assertEqual(c.get(), {"type": "question_taken", "v": 1})
        self.finish()
        self.assertEqual(self.out_json(), GOOD_OUT)
        self.assertEqual(self.err, [])

    def test_multi_labels_in_option_order(self):
        self.start()
        c = self.router.accept(); c.get()
        c.send({"type": "question_answer", "answers": [OPT(2), OPT(2, 0, 1)]})
        c.get(); self.finish()
        self.assertEqual(self.out_json(), allow({"Color?": "Blue", "Toppings?": "Cheese, Ham, Olives"}))

    def test_free_text(self):
        self.start()
        c = self.router.accept(); c.get()
        c.send({"type": "question_answer", "answers": [{"kind": "other", "text": "Purple, ok"}, OPT(1)]})
        c.get(); self.finish()
        self.assertEqual(self.out_json(), allow({"Color?": "Purple, ok", "Toppings?": "Ham"}))

    def test_deny(self):
        self.start()
        c = self.router.accept(); c.get()
        c.send({"type": "question_deny"})
        self.assertEqual(c.get(), {"type": "question_taken", "v": 1})
        self.finish()
        d = self.out_json()["hookSpecificOutput"]["decision"]
        self.assertEqual((d["behavior"], d["interrupt"]), ("deny", True))
        self.assertTrue(d["message"])

    def test_invalid_answers_ignored_until_a_valid_one(self):
        self.start()
        c = self.router.accept(); c.get()
        bad = [
            [OPT(1)],  # count
            [OPT(1), OPT(0), OPT(0)],
            [OPT(3), OPT(0)],  # out of range
            [OPT(-1), OPT(0)],
            [OPT(True), OPT(0)],
            [{"kind": "options", "idx": ["1"]}, OPT(0)],
            [OPT(0, 1), OPT(0)],  # two for single
            [OPT(), OPT(0)],
            [OPT(1), OPT()],  # none for multi
            [OPT(1), OPT(0, 0)],  # duplicates
            [OPT(1), {"kind": "other", "text": ""}],
            [OPT(1), {"kind": "other", "text": 5}],
            [OPT(1), {"kind": "weird"}],
            [OPT(1), "x"],
            "nope",
        ]
        for a in bad:
            c.send({"type": "question_answer", "answers": a})
        c.s.sendall(b"not json\n[]\n{\"type\":\"other\"}\n")
        c.send(GOOD)
        self.assertEqual(c.get()["type"], "question_taken")
        self.finish()
        self.assertEqual(self.out_json(), GOOD_OUT)

    def test_close_prints_nothing(self):
        self.start()
        c = self.router.accept(); c.get()
        c.send({"type": "question_close"})
        self.finish()
        self.assertEqual((self.out.getvalue(), self.err), ("", []))

    def test_other_tool_never_prints(self):
        self.start(event("Bash"))
        c = self.router.accept(); c.get()
        c.send(GOOD)
        self.finish()
        self.assertEqual(self.out.getvalue(), "")
        self.assertEqual(len(self.err), 1)

    def test_emit_refuses_other_tools(self):
        out = io.StringIO()
        for tool in ("Bash", "askuserquestion", None, "AskUserQuestion "):
            with self.assertRaises(RuntimeError):
                qw.emit(out, tool, {"behavior": "allow"})
        self.assertEqual(out.getvalue(), "")


class Retry(RunCase):
    def test_router_restart_then_answer(self):
        self.start()
        c = self.router.accept(); c.get()
        self.router.stop()
        c.close()
        self.router.start()
        c2 = self.router.accept()
        self.assertEqual(c2.get()["type"], "question_wait")
        c2.send(GOOD)
        self.assertEqual(c2.get()["type"], "question_taken")
        self.finish()
        self.assertEqual(self.out_json(), GOOD_OUT)

    def test_router_never_up_keeps_trying_until_terminal_answer(self):
        self.router.stop()
        self.start()
        while self.connects < 3:  # still waiting after several failures
            threading.Event().wait(0.01)
        self.assertTrue(self.t.is_alive())
        self.flags["ended"] = True
        self.finish()
        self.assertEqual(self.out.getvalue(), "")

    def test_never_connects_once_ended(self):
        self.router.stop()
        self.flags["ended"] = True
        self.start()
        self.finish()
        self.assertEqual(self.connects, 0)

    def test_ended_while_connected_and_idle(self):
        self.start()
        c = self.router.accept(); c.get()
        self.flags["ended"] = True
        self.finish()
        self.assertEqual(self.out.getvalue(), "")

    def test_parent_gone_exits(self):
        self.start()
        c = self.router.accept(); c.get()
        self.flags["alive"] = False
        self.finish()
        self.assertEqual(self.out.getvalue(), "")

    def test_oversized_line_drops_connection_and_reconnects(self):
        self.start()
        c = self.router.accept(); c.get()
        try:
            c.s.sendall(b"x" * (qw.MAX_LINE + 10))
        except OSError:
            pass
        c2 = self.router.accept()
        self.assertEqual(c2.get()["type"], "question_wait")
        c2.send(GOOD); c2.get(); self.finish()
        self.assertEqual(self.out_json(), GOOD_OUT)


class FakeClock:
    def __init__(self):
        self.t = 0.0
        self.sleeps = []

    def now(self):
        return self.t

    def sleep(self, d):
        self.sleeps.append(d)
        self.t += d


class FakeSock:
    """One end of a socketpair whose peer is already closed (EOF at once); `lag` fake seconds pass before the EOF is seen."""

    def __init__(self, clock, lag=0):
        self.a, b = socket.socketpair()
        b.close()
        self.clock, self.lag = clock, lag

    def fileno(self):
        return self.a.fileno()

    def recv(self, n):
        self.clock.t += self.lag
        return self.a.recv(n)

    def sendall(self, d):
        pass

    def close(self):
        self.a.close()


def run_fake(clock, connect, ended, alive=lambda: True, end_msg=lambda r: {"type": "question_end", "v": 1, "id": r["id"]}):
    out = io.StringIO()
    qw.run({"type": "question_wait", "v": 1}, event(), out, connect, ended, alive, now=clock.now, sleep=clock.sleep, end_msg=end_msg)
    return out.getvalue()


class Backoff(unittest.TestCase):
    def attempts(self, lags, n):
        clock, times, socks = FakeClock(), [], []

        def connect():
            times.append(clock.t)
            socks.append(FakeSock(clock, lags[min(len(times) - 1, len(lags) - 1)]))
            return socks[-1]

        out = run_fake(clock, connect, lambda: len(times) >= n)
        self.assertEqual(out, "")
        return [b - a for a, b in zip(times, times[1:])]

    def test_accept_and_close_at_once_keeps_doubling_up_to_hi(self):
        self.assertEqual(self.attempts([0], 7), [1, 2, 4, 8, 15, 15])

    def test_a_connection_that_lasted_hi_resets_the_delay(self):
        gaps = self.attempts([0, 0, 0, 20, 0], 7)
        self.assertEqual(gaps[:3], [1, 2, 4])
        self.assertEqual(gaps[3] - 20, 1)  # the 20 s connection resets to lo
        self.assertEqual(gaps[4], 2)


class SendFails(FakeSock):
    def sendall(self, d):
        raise OSError("broken pipe")


class SinceAtConnect(unittest.TestCase):
    def test_a_failed_first_send_does_not_inherit_the_previous_connection_time(self):
        clock, times = FakeClock(), []

        def connect():
            times.append(clock.t)
            return FakeSock(clock, 20) if len(times) == 1 else SendFails(clock)

        out = run_fake(clock, connect, lambda: len(times) >= 4)
        self.assertEqual(out, "")
        gaps = [b - a for a, b in zip(times, times[1:])]
        self.assertEqual(gaps[1:], [2, 4])  # not reset to 1 by the 20 s connection before


class Deliver(RunCase):
    END = {"id": "toolu_1", "answers": {"Color?": "Red"}}

    def start_end(self, results):
        self.out = io.StringIO()
        it = iter(results)
        self.sent = []

        def go():
            try:
                qw.run({"type": "question_wait", "v": 1, "claudePid": 7, "questions": []}, event(), self.out, qw.unix_connect(self.path),
                       lambda: next(it, results[-1]), lambda: True, period=0.05, lo=0.01, hi=0.04,
                       sleep=lambda t: threading.Event().wait(min(t, 0.01)), end_msg=lambda r: {"type": "question_end", "v": 1, "toolUseId": r["id"]})
            except BaseException as e:
                self.err.append(e)

        self.err = []
        self.t = threading.Thread(target=go, daemon=True)
        self.t.start()

    def test_terminal_answer_while_router_down_is_delivered_once_it_is_back(self):
        self.router.stop()
        self.start_end([self.END])
        threading.Event().wait(0.1)  # a few failed attempts
        self.assertTrue(self.t.is_alive())
        self.router.start()
        c = self.router.accept()
        self.assertEqual(c.get(), {"type": "question_end", "v": 1, "toolUseId": "toolu_1", "late": True})
        self.finish()
        self.assertEqual((self.out.getvalue(), self.err), ("", []))

    def test_connected_when_answered_exits_without_sending(self):
        self.start_end([False, self.END])
        c = self.router.accept()
        self.assertEqual(c.get()["type"], "question_wait")
        self.finish()
        self.assertIsNone(c.get())  # closed, nothing else sent
        self.assertEqual(self.out.getvalue(), "")

    def test_gives_up_after_30_minutes(self):
        clock, tries = FakeClock(), []

        def connect():
            tries.append(clock.t)
            raise OSError("down")

        self.assertEqual(run_fake(clock, connect, lambda: {"id": "t", "answers": {}}), "")
        self.assertGreaterEqual(clock.t, 1800)
        self.assertLess(clock.t, 1800 + 16)
        self.assertLessEqual(tries[-1], 1800)

    def test_gives_up_when_claude_is_gone(self):
        clock, alive = FakeClock(), iter([True, True, False])

        def connect():
            raise OSError("down")

        self.assertEqual(run_fake(clock, connect, lambda: {"id": "t", "answers": {}}, lambda: next(alive, False)), "")
        self.assertLess(clock.t, 60)

    def test_unbuildable_end_message_exits_silently(self):
        def connect():
            raise AssertionError("no connection for nothing to send")

        self.assertEqual(run_fake(FakeClock(), connect, lambda: {"id": "t", "answers": {}}, end_msg=lambda r: None), "")


def U(content, **kw):
    return json.dumps({"type": "user", "message": {"role": "user", "content": content}, **kw}) + "\n"


TERMINAL = U([{"type": "tool_result", "tool_use_id": "t", "content": "ok"}],
             toolUseResult={"questions": QS, "answers": {"Color?": "Red"}})
typed = lambda t: not t.startswith("<")


class TailCase(unittest.TestCase):
    def setUp(self):
        self.p = os.path.join(tmp(), "t.jsonl")

    def append(self, text):
        with open(self.p, "ab") as f:
            f.write(text.encode())

    def tail(self, texts=TEXTS):
        return qw.Tail(self.p, texts, typed)

    def test_old_entries_ignored_new_terminal_answer_seen(self):
        self.append(TERMINAL)
        t = self.tail()
        self.assertFalse(t.ended())
        self.append(TERMINAL)
        self.assertTrue(t.ended())

    def test_other_questions_and_sidechain_do_not_end(self):
        t = self.tail()
        self.append(U([{"type": "tool_result"}], toolUseResult={"questions": [{"question": "Else?"}]}))
        self.append(U([{"type": "tool_result"}], toolUseResult={"questions": QS}, isSidechain=True))
        self.append(U("<channel>hi"))
        self.append(U("meta", isMeta=True))
        self.append(U([{"type": "tool_result", "content": "x"}]))
        self.assertFalse(t.ended())

    def test_typed_prompt_ends(self):
        t = self.tail()
        self.append(U([{"type": "text", "text": "go on"}]))
        self.assertTrue(t.ended())

    def test_partial_last_line(self):
        t = self.tail()
        half = len(TERMINAL) // 2
        self.append(TERMINAL[:half])
        self.assertFalse(t.ended())
        self.append(TERMINAL[half:])
        self.assertTrue(t.ended())

    def test_missing_then_created(self):
        t = self.tail()
        self.assertFalse(t.ended())
        self.append(TERMINAL)
        self.assertTrue(t.ended())

    def test_truncation(self):
        self.append(U("old " * 100))
        t = self.tail()
        with open(self.p, "wb") as f:
            f.write(b"")
        self.assertFalse(t.ended())
        self.append(TERMINAL)
        self.assertTrue(t.ended())

    def test_reads_only_appended_bytes(self):
        self.append("x" * 5_000_000 + "\n")
        t = self.tail()
        self.append(TERMINAL)
        with mock.patch("builtins.open", wraps=open) as o:
            self.assertTrue(t.ended())
        self.assertEqual(t.pos, os.path.getsize(self.p))
        self.assertLess(t.pos - 5_000_001, len(TERMINAL) + 1)


class TailResult(unittest.TestCase):
    setUp, append, tail = TailCase.setUp, TailCase.append, TailCase.tail

    def test_result_carries_tool_use_id_and_answers(self):
        t = self.tail()
        self.append(U([{"type": "tool_result", "tool_use_id": "toolu_9", "content": "ok"}],
                      toolUseResult={"questions": QS, "answers": {"Color?": "Red"}}))
        self.assertEqual(t.ended(), {"id": "toolu_9", "answers": {"Color?": "Red"}})

    def test_error_or_malformed_result_is_a_plain_exit(self):
        for blocks, ans in (([{"type": "tool_result", "tool_use_id": "t", "is_error": True}], {"a": "b"}),
                            ([{"type": "text", "text": "x"}], {"a": "b"}),
                            ([{"type": "tool_result", "tool_use_id": "t"}], "no"),
                            ([{"type": "tool_result", "tool_use_id": "t"}], None)):
            t = self.tail()
            self.append(U(blocks, toolUseResult={"questions": QS, **({} if ans is None else {"answers": ans})}))
            self.assertIs(t.ended(), True)
            os.unlink(self.p)

    def test_typed_prompt_is_a_plain_exit(self):
        t = self.tail()
        self.append(U("go on"))
        self.assertIs(t.ended(), True)


class Duplicates(unittest.TestCase):
    def test_duplicate_question_text_returns_at_once(self):
        qs = [QS[0], {**QS[1], "question": "Color?"}]
        with mock.patch.object(qw, "run") as run, mock.patch.object(qw.signal, "signal") as sig:
            qw.serve(7, event(qs=qs), {}, "/nonexistent", typed, None)
        run.assert_not_called()
        sig.assert_not_called()


class Subprocess(unittest.TestCase):
    PARENT = ("import subprocess,sys;p=subprocess.Popen([sys.executable,'-I',sys.argv[2]]);"
              "open(sys.argv[3],'w').write(str(p.pid));sys.exit(p.wait())")

    def setUp(self):
        self.d = tmp()
        self.router = Router(os.path.join(self.d, "telegram-router.sock"))
        self.addCleanup(self.router.close)
        self.addCleanup(self.router.stop)

    def spawn(self, ev, marker="plugin:tgrouter@inline"):
        pidfile = os.path.join(self.d, "pid")
        p = subprocess.Popen([sys.executable, "-c", self.PARENT, marker, HOOK, pidfile], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**os.environ, "XDG_RUNTIME_DIR": self.d})
        self.addCleanup(lambda: (p.poll() is None and p.kill(), p.wait(), p.stdout.close(), p.stderr.close()))
        p.stdin.write(json.dumps(ev).encode())
        p.stdin.close()
        p.stdin = None
        return p, pidfile

    def test_answer_end_to_end(self):
        p, _ = self.spawn(event())
        c = self.router.accept()
        w = c.get()
        self.assertEqual((w["type"], w["v"], [q["question"] for q in w["questions"]]), ("question_wait", 1, TEXTS))
        self.assertNotIn("toolUseId", w)
        c.send(GOOD)
        self.assertEqual(c.get(), {"type": "question_taken", "v": 1})
        out, err = p.communicate(timeout=10)
        self.assertEqual((p.returncode, err), (0, b""))
        self.assertEqual(json.loads(out), GOOD_OUT)

    def silent(self, ev, marker="plugin:tgrouter@inline"):
        p, _ = self.spawn(ev, marker)
        out, err = p.communicate(timeout=10)
        self.assertEqual((p.returncode, out), (0, b""))
        self.assertTrue(self.router.conns.empty())

    def test_other_tool_official_mode_and_bad_questions_print_nothing(self):
        self.silent(event("Bash"))
        self.silent(event(), "plugin:telegram@claude-plugins-official")
        self.silent(event(qs=[{"question": "q", "header": "h", "multiSelect": False, "options": []}]))
        self.silent(event(qs=[QS[0], {**QS[1], "question": "Color?"}]))  # duplicates: terminal only

    def test_sigterm_exits_zero_silently(self):
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            p, pidfile = self.spawn(event())
            c = self.router.accept()
            c.get()
            with open(pidfile) as f:
                os.kill(int(f.read()), sig)
            out, err = p.communicate(timeout=10)
            self.assertEqual((p.returncode, out, err), (0, b"", b""), sig)
            c.close()

    def test_exception_one_stderr_line_no_stdout(self):
        p, _ = self.spawn({"hook_event_name": "PermissionRequest", "tool_name": "AskUserQuestion", "tool_input": {"questions": 5}})
        out, err = p.communicate(timeout=10)
        self.assertEqual((p.returncode, out), (0, b""))
        self.assertLessEqual(err.count(b"\n"), 1)


if __name__ == "__main__":
    unittest.main()
