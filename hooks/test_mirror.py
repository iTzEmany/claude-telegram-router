import sys, subprocess, importlib.machinery, shutil, urllib.parse, importlib.util, json, os, socket, tempfile, threading, time, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
_loader = importlib.machinery.SourceFileLoader("mirror", os.path.join(HERE, "telegram-mirror.py"))
mirror = importlib.util.module_from_spec(importlib.util.spec_from_loader("mirror", _loader))
_loader.exec_module(mirror)
sys.path.insert(0, HERE)
import transcript


def S(d):
    return transcript.summarize(transcript.parse(d))


def mkdtemp(prefix, **kw):
    d = tempfile.mkdtemp(prefix=prefix, **kw)
    _dirs.append(d)
    return d


def tearDownModule():
    for d in _dirs:
        shutil.rmtree(d, ignore_errors=True)


_dirs = []


def write(path, data):
    with open(path, "wb" if isinstance(data, bytes) else "w") as f:
        f.write(data)


def fake_proc(tree):
    """tree: {pid: (ppid, cmdline)} -> a /proc-like directory."""
    root = mkdtemp("p")
    for pid, (ppid, cmd) in tree.items():
        d = os.path.join(root, str(pid))
        os.makedirs(d)
        with open(os.path.join(d, "cmdline"), "wb") as f:
            f.write(cmd.replace(" ", "\0").encode())
        write(os.path.join(d, "stat"), f"{pid} (x y) S {ppid} 0 0")
    return root


class Detect(unittest.TestCase):
    def test_modes(self):
        official = fake_proc({10: (5, "bash"), 5: (1, "claude --channels plugin:telegram@claude-plugins-official")})
        ours = fake_proc({10: (5, "bash"), 5: (1, "claude --dev plugin:tgrouter@inline")})
        none = fake_proc({10: (5, "bash"), 5: (1, "claude")})
        self.assertEqual(mirror.find_mode(10, official), ("official", 5))
        self.assertEqual(mirror.find_mode(10, ours), ("ours", 5))
        self.assertIsNone(mirror.find_mode(10, none))
        self.assertIsNone(mirror.find_mode(10, "/nonexistent"))

    def test_whole_argv_element_only(self):
        mention = fake_proc({10: (5, "bash"), 5: (1, "bash -c grep-plugin:tgrouter@inline")})
        self.assertIsNone(mirror.find_mode(10, mention))
        mention = fake_proc({10: (5, "bash"), 5: (1, "bash -c x=plugin:telegram@claude-plugins-official")})
        self.assertIsNone(mirror.find_mode(10, mention))
        eq = fake_proc({10: (5, "bash"), 5: (1, "claude --channels=plugin:tgrouter@inline")})
        self.assertEqual(mirror.find_mode(10, eq), ("ours", 5))
        dev = fake_proc({10: (5, "bash"), 5: (1, "claude --dangerously-load-development-channels plugin:tgrouter@inline")})
        self.assertEqual(mirror.find_mode(10, dev), ("ours", 5))

    def test_comma_separated_channel_list(self):
        for cmd, want in [
            ("claude --channels plugin:a,plugin:tgrouter@inline", ("ours", 5)),
            ("claude --channels=plugin:tgrouter@inline,plugin:b", ("ours", 5)),
            ("claude --channels=plugin:b,plugin:telegram@claude-plugins-official", ("official", 5)),
            ("claude --channels plugin:tgrouter@inline-evil", None),
        ]:
            self.assertEqual(mirror.find_mode(10, fake_proc({10: (5, "bash"), 5: (1, cmd)})), want, cmd)

    def test_nearest_wins(self):
        t = fake_proc({10: (7, "bash"), 7: (5, "claude plugin:tgrouter@inline"), 5: (1, "claude plugin:telegram@claude-plugins-official")})
        self.assertEqual(mirror.find_mode(10, t), ("ours", 7))


class TypedPrompt(unittest.TestCase):
    def test_harness_prompts_skipped(self):
        for p in ('<channel source="x">hi</channel>', "<task-notification>\n<task-id>1</task-id>",
                  "Another Claude session sent a message:\n<agent-message from=a>x</agent-message>",
                  '<agent-message from="a161e8f3904994999">\n[Subagent hand-back] x', ""):
            self.assertFalse(mirror.is_typed_prompt(p), p)

    def test_user_prompts_kept(self):
        for p in ("fix the bug", "/pilot", "a < b and <b> ok", "<div class=\"x\"> why?"):
            self.assertTrue(mirror.is_typed_prompt(p), p)


class Build(unittest.TestCase):
    def test_final(self):
        m = mirror.build_mirror(4242, "final", "Which?\n\n1. A\n2. B", True)
        self.assertEqual(m["claudePid"], 4242)
        self.assertEqual((m["type"], m["v"], m["kind"]), ("mirror", 1, "final"))
        self.assertNotIn("options", m)
        self.assertEqual(m["parts"], [{"html": "Which?\n\n1. A\n2. B", "plain": "Which?\n\n1. A\n2. B"}])

    def test_progress_has_no_options_and_html(self):
        m = mirror.build_mirror(1, "progress", "**hi** <x>\n\n1. A\n2. B")
        self.assertNotIn("options", m)
        self.assertEqual(m["parts"][0]["html"], "<b>hi</b> &lt;x&gt;\n\n1. A\n2. B")
        self.assertEqual(m["parts"][0]["plain"], "**hi** <x>\n\n1. A\n2. B")

    def test_final_without_question_omits_options(self):
        self.assertNotIn("options", mirror.build_mirror(1, "final", "Done.", True))

    def test_prompt(self):
        m = mirror.build_mirror(1, "prompt", "hello")
        self.assertEqual((m["kind"], m["text"], m["parts"]), ("prompt", "hello", []))

    def test_long_text_chunks(self):
        m = mirror.build_mirror(1, "final", "\n".join(["x" * 3000] * 2))
        self.assertGreater(len(m["parts"]), 1)
        self.assertTrue(all(len(p["plain"]) <= 4000 for p in m["parts"]))


class Threshold(unittest.TestCase):
    def test_parts_up_to_12000(self):
        for n, has in ((4001, True), (12000, True), (12001, False)):
            m = mirror.build_mirror(1, "final", "x" * n, True)
            self.assertEqual(bool(m["parts"]), has, n)

    def test_chunks_fit_one_message(self):
        m = mirror.build_mirror(1, "final", "\n".join(["y" * 99] * 90), True)
        self.assertEqual(len(m["parts"]), 3)
        self.assertTrue(all(len(p["plain"]) <= 4000 for p in m["parts"]))


class Limits(unittest.TestCase):
    def check(self, m):
        self.assertNotIn("options", m)
        self.assertLessEqual(len(m["parts"]), 100)
        self.assertLessEqual(len(m["text"]), 200_000)
        for p in m["parts"]:
            self.assertLessEqual(len(p["plain"]), 4000)
            self.assertLessEqual(len(p["html"]), 16_384)
        self.assertLess(len(mirror.line(m)), 1 << 20)

    def test_many_long_list_items(self):
        text = "Which?\n\n" + "\n".join(f"{i}. " + "o" * 100 for i in range(1, 15))
        m = mirror.build_mirror(1, "final", text, True)
        self.check(m)

    def test_huge_texts(self):
        for text in ("\U0001F600\n" * 60000, "\u4e2d" * 190_000, "x\n" * 150_000):
            m = mirror.build_mirror(1, "final", text, True)
            self.assertEqual((m["parts"], m.get("options")), ([], None))
            self.check(m)

    def test_text_cut_to_fit_line(self):
        m = mirror.build_mirror(1, "prompt", "\U0001F600" * 190_000)
        self.assertLess(len(mirror.line(m)), 1_000_000)
        self.assertGreater(len(m["text"]), 0)

    def test_escaping_growth_splits_into_fitting_parts(self):
        m = mirror.build_mirror(1, "progress", "&" * 4000)
        self.assertGreater(len(m["parts"]), 1)
        self.assertEqual("".join(p["plain"] for p in m["parts"]), "&" * 4000)
        self.assertTrue(all(len(p["html"]) <= 4096 for p in m["parts"]))
        self.check(m)

    def test_link_regex_bounded(self):
        t = time.time()
        mirror.to_html("[" * 40000)
        self.assertLess(time.time() - t, 0.5)
        self.assertEqual(mirror.to_html("[a](https://x.y)"), '<a href="https://x.y">a</a>')

    def test_inline_link_ampersand(self):
        self.assertEqual(mirror.inline_html("[l](http://e.x/?a=1&b=2)"), '<a href="http://e.x/?a=1&amp;b=2">l</a>')


def A(*blocks, **kw):
    return json.dumps({"type": "assistant", "isSidechain": False, "message": {"role": "assistant", "content": list(blocks)}, **kw}) + "\n"


def U(c, **kw):
    return json.dumps({"type": "user", "isSidechain": False, "message": {"role": "user", "content": c}, **kw}) + "\n"


T = lambda s: {"type": "text", "text": s}
TH = {"type": "thinking", "thinking": "p", "signature": "s"}
TU = {"type": "tool_use", "id": "1", "name": "Bash", "input": {}}
TR = [{"type": "tool_result", "tool_use_id": "1", "content": "o"}]
ASK = {"type": "tool_use", "id": "a1", "name": "mcp__plugin_tgrouter_tgrouter__ask", "input": {"questions": [{"question": "1a copy", "options": ["yes", "no"]}]}}
ASK_RES = U([{"type": "tool_result", "tool_use_id": "a1", "content": "x"}])


def relay_run(content, late=None, pos=None, event="Stop", send=None, late_at=1, ours=False):
    """Run relay on a transcript; late is appended at sleep number late_at. Returns (sent, sleeps, pos file)."""
    tp = os.path.join(mkdtemp("t"), "t.jsonl")
    write(tp, content)
    st = mkdtemp("s")
    if pos is not None:
        write(os.path.join(st, "t.jsonl.pos"), str(pos))
    sent, sleeps = [], []

    def sleep(x):
        sleeps.append(x)
        if late and len(sleeps) == late_at:
            with open(tp, "a") as f:
                f.write(late)
    with mock.patch.object(mirror, "STATE", st), mock.patch.object(mirror.time, "sleep", sleep):
        try:
            mirror.relay({"transcript_path": tp, "hook_event_name": event}, send or (lambda t, f: sent.append((t, f))), ours)
        finally:
            with open(os.path.join(st, "t.jsonl.pos")) as f:
                p = f.read()
    return sent, sleeps, p


class Turn(unittest.TestCase):
    def test_prompt_utente(self):
        P = lambda **kw: transcript.is_prompt(json.loads(U("go", **kw)))
        self.assertTrue(P())
        for k in ("isSidechain", "isMeta", "isCompactSummary"):
            self.assertFalse(P(**{k: True}), k)
        self.assertFalse(transcript.is_prompt(json.loads(U(TR))))
        self.assertTrue(transcript.is_prompt(json.loads(U([T("hi")]))))
        self.assertFalse(transcript.is_prompt({"type": "user", "message": "x"}))

    def test_fine_turno(self):
        f = lambda s: S(s.encode()).ended_on_text
        P = U("go")
        self.assertTrue(f(P + A(TH) + A(T("F"))))
        self.assertTrue(f(P + A(TU) + U(TR) + A(T("F"))))
        self.assertFalse(f(P + A(T("pre")) + A(TU)))
        self.assertFalse(f(P + A(T("pre")) + A(TU) + U(TR)))
        self.assertFalse(f(P + A(T("x"), TU)))
        self.assertFalse(f(P + A(T(""))))
        self.assertFalse(f(P + A(T("  \n"))))
        self.assertFalse(f(P + A(T("x"), TH)))
        self.assertFalse(f(P))
        self.assertFalse(f(P + A(T("F")).rstrip("\n")))  # incomplete last line
        # sidechain activity after the final does not count, nor does it count as the final
        self.assertTrue(f(P + A(TU) + U(TR) + A(T("F")) + A(T("S"), isSidechain=True) + U(TR, isSidechain=True)))
        self.assertFalse(f(P + A(TU) + U(TR) + A(T("S"), isSidechain=True)))
        # meta / summary after the final do not hide it; a real prompt after it does (new turn, reply pending)
        self.assertTrue(f(P + A(T("F")) + U("m", isMeta=True) + U("s", isCompactSummary=True)))
        self.assertFalse(f(P + A(T("F")) + U("next")))

    def test_malformed_entries_skipped(self):
        bad = json.dumps({"type": "assistant", "message": {"content": "str"}}) + "\n" + json.dumps({"type": "assistant", "message": {"content": ["x", 3, {"type": "text", "text": 5}]}}) + "\n" + json.dumps({"type": "user", "message": "s"}) + "\n[1]\n"
        sent, _, pos = relay_run(U("go") + bad + A(T("F")), event="Stop")
        self.assertEqual(sent, [("F", True)])

    def test_last_prompt_offset(self):
        d = (U("a") + A(T("x")) + U("b") + A(T("y")) + U("q")).encode()
        n = len(U("a") + A(T("x")) + U("b"))
        self.assertEqual(S(d).last_prompt, len(d))
        self.assertEqual(transcript.summarize(transcript.parse(d, 0, len(d) - len(U("q")))).last_prompt, n)
        self.assertEqual(S(A(T("x")).encode()).last_prompt, 0)
        self.assertEqual(S((U("a") + U("m", isMeta=True)).encode()).last_prompt, len(U("a")))

    def test_meta_and_sidechain_users_are_not_turn_start(self):
        c = U("go") + A(T("old")) + U("m", isMeta=True) + U("s", isSidechain=True) + A(T("F"))
        sent, _, _ = relay_run(c)
        self.assertEqual(sent, [("old\n\nF", True)])

    def test_channel_message_is_a_prompt(self):
        ch = lambda t="b", srv="plugin:tgrouter:tgrouter": U(t, isMeta=True, origin={"kind": "channel", "server": srv})
        self.assertTrue(transcript.is_prompt(json.loads(ch())))
        self.assertFalse(transcript.is_prompt(json.loads(U("m", isMeta=True, origin={"kind": "task"}))))
        self.assertFalse(transcript.is_prompt(json.loads(ch().replace('"isSidechain": false', '"isSidechain": true'))))
        for srv in ("plugin:tgrouter:tgrouter", "plugin:telegram:telegram"):  # ours and official: same shape
            t1 = U("a") + A(T("one"))
            self.assertFalse(S((t1 + ch(srv=srv)).encode()).ended_on_text)  # turn 2 started, reply pending
            d = (t1 + ch(srv=srv) + A(T("two"))).encode()
            self.assertTrue(S(d).ended_on_text)
            self.assertEqual(S(d).last_prompt, len(t1 + ch(srv=srv)))

    def test_meta_after_final_no_wait(self):
        sent, sleeps, _ = relay_run(U("go") + A(T("F")) + U("m", isMeta=True) + U("s", isCompactSummary=True))
        self.assertEqual((sent, sleeps), ([("F", True)], []))

    def test_no_sleep_when_text_present(self):
        _, sleeps, _ = relay_run(U("go") + A(T("F")))
        self.assertEqual(sleeps, [])

    def test_timeout_single_send(self):
        sent, sleeps, pos = relay_run(U("go") + A(T("pre")) + A(TU))
        self.assertEqual(len(sleeps), 9)
        self.assertEqual(sent, [("pre", True)])

    def test_first_run_uses_turn_start(self):
        sent, _, _ = relay_run(A(T("ancient")) + U("go") + A(T("F")))
        self.assertEqual(sent, [("F", True)])

    def test_leftover_then_final_official_same_relay(self):
        c = A(T("old")) + U("go")
        sent, sleeps, pos = relay_run(c, late=A(T("NEW")), pos=0)
        self.assertEqual(sent, [("old", False), ("NEW", True)])
        self.assertEqual(len(sleeps), 1)

    def test_send_failure_after_leftover_keeps_boundary(self):
        c = A(T("old")) + U("go") + A(T("NEW"))
        calls = []

        def send(t, f):
            calls.append((t, f))
            if f:
                raise OSError("down")
        with self.assertRaises(OSError):
            relay_run(c, pos=0, send=send)
        # position is the leftover boundary: a retry sends only the final
        sent, _, pos = relay_run(c, pos=len(A(T("old")) + U("go")))
        self.assertEqual(calls, [("old", False), ("NEW", True)])
        self.assertEqual(sent, [("NEW", True)])
        self.assertEqual(pos, str(len(c)))

    def test_failure_pos_value(self):
        c = A(T("old")) + U("go") + A(T("NEW"))
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, c)
        st = mkdtemp("s")
        write(os.path.join(st, "t.jsonl.pos"), "0")

        def send(t, f):
            if f:
                raise OSError("down")
        with mock.patch.object(mirror, "STATE", st):
            with self.assertRaises(OSError):
                mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, send)
        with open(os.path.join(st, "t.jsonl.pos")) as f:
            self.assertEqual(f.read(), str(len(A(T("old")) + U("go"))))


def tl(*entries):
    return "".join(json.dumps(e) + "\n" for e in entries).encode()


def asst(i, inp, cw, cr, out, model="claude-opus-5-5", **extra):
    u = {"input_tokens": inp, "cache_creation_input_tokens": cw, "cache_read_input_tokens": cr, "output_tokens": out}
    return {"type": "assistant", "message": {"id": i, "model": model, "usage": u, "content": [{"type": "text", "text": "x"}]}, **extra}


PROMPT = {"type": "user", "message": {"content": "go"}}


class OursFinals(unittest.TestCase):
    """Ours mode no longer computes or sends usage (the status line does, D-103)."""

    def run_stop(self, entries):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, "".join(json.dumps(e) + "\n" for e in entries))
        calls = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            mirror.relay({"hook_event_name": "Stop", "transcript_path": tp}, lambda *a: calls.append(a), True)
        return calls

    def test_tool_only_turn_sends_empty_final(self):
        tool = {"type": "assistant", "message": {"id": "t", "model": "m", "usage": {"input_tokens": 1, "output_tokens": 2},
                                                   "content": [{"type": "tool_use", "id": "x", "name": "Bash", "input": {}}]}}
        self.assertEqual(self.run_stop([PROMPT, tool]), [("", True)])
        m = mirror.build_mirror(1, "final", "", True)
        self.assertEqual((m["text"], m["parts"], "usage" in m), ("", [], False))

    def test_interrupted_turn_nothing_new_sends_empty_final(self):
        self.assertEqual(self.run_stop([PROMPT]), [("", True)])

    def test_final_with_text_sends_two_args(self):
        e = asst("a", 1, 2, 3, 4)
        e["message"]["content"][0]["text"] = "Done."
        self.assertEqual(self.run_stop([PROMPT, e]), [("Done.", True)])


class OfficialPayload(unittest.TestCase):
    """Rollback guard: what the hook posts to the Bot API in official mode, byte for byte."""
    URL = "https://api.telegram.org/botTOK/sendMessage"
    LP = "link_preview_options=%7B%22is_disabled%22%3Atrue%7D"

    def posts(self, text, fine):
        out = []
        with mock.patch.object(mirror.urllib.request, "urlopen", lambda u, d, timeout: out.append((u, d, timeout))):
            mirror.post_official("TOK", 7, text, fine)
        return out

    def test_progress_message(self):
        self.assertEqual(self.posts("Working **on** it <now>", False), [(
            self.URL,
            b"chat_id=7&text=Working+%3Cb%3Eon%3C%2Fb%3E+it+%26lt%3Bnow%26gt%3B&parse_mode=HTML&" + self.LP.encode(),
            10)])

    def test_final_with_numbered_list_has_keyboard(self):
        kb = ("reply_markup=%7B%22keyboard%22%3A+%5B%5B%7B%22text%22%3A+%221.+A%22%7D%5D%2C+%5B%7B%22text%22%3A+%222.+B+x%22%7D%5D%5D%2C+"
              "%22one_time_keyboard%22%3A+true%2C+%22resize_keyboard%22%3A+true%2C+%22input_field_placeholder%22%3A+%22Scegli+o+scrivi%22%7D")
        self.assertEqual(self.posts("Which?\n\n1. A\n2. B *x*\n3. Altro: scrivi tu", True), [(
            self.URL,
            b"chat_id=7&text=Which%3F%0A%0A1.+A%0A2.+B+%3Ci%3Ex%3C%2Fi%3E%0A3.+Altro%3A+scrivi+tu&parse_mode=HTML&" + self.LP.encode() + b"&" + kb.encode(),
            10)])

    def test_long_text_chunks_only_last_has_markup(self):
        posts = self.posts("\n".join(["x" * 2000] * 3), True)
        self.assertEqual(len(posts), 3)
        fields = [urllib.parse.parse_qsl(d.decode()) for _, d, _ in posts]
        head = [("chat_id", "7"), ("text", "x" * 2000), ("parse_mode", "HTML"), ("link_preview_options", '{"is_disabled":true}')]
        self.assertEqual([f[:4] for f in fields], [head] * 3)
        self.assertEqual([len(f) for f in fields], [4, 4, 5])
        self.assertEqual(fields[2][4], ("reply_markup", '{"remove_keyboard": true}'))
        self.assertTrue(all(u == self.URL and t == 10 for u, _, t in posts))


class OursWire(unittest.TestCase):
    """Ours-mode wire message as of today (no usage field since D-103)."""

    def test_progress(self):
        self.assertEqual(mirror.build_mirror(5, "progress", "Working **on** it <now>"), {
            "type": "mirror", "v": 1, "claudePid": 5, "kind": "progress", "text": "Working **on** it <now>",
            "parts": [{"html": "Working <b>on</b> it &lt;now&gt;", "plain": "Working **on** it <now>"}]})

    def test_final_with_list(self):
        t = "Which?\n\n1. A\n2. B *x*\n3. Altro: scrivi tu"
        self.assertEqual(mirror.build_mirror(5, "final", t, True), {
            "type": "mirror", "v": 1, "claudePid": 5, "kind": "final", "text": t,
            "parts": [{"html": "Which?\n\n1. A\n2. B <i>x</i>\n3. Altro: scrivi tu", "plain": t}]})

    def test_long_final_parts(self):
        m = mirror.build_mirror(5, "final", "\n".join(["x" * 3000] * 2), True)
        self.assertEqual([p["plain"] for p in m["parts"]], ["x" * 3000, "x" * 3000])
        self.assertEqual(set(m), {"type", "v", "claudePid", "kind", "text", "parts"})


class Socket(unittest.TestCase):
    def setUp(self):
        self.dir = mkdtemp("m", dir="/tmp")

    def test_socket_path(self):
        self.assertEqual(mirror.socket_path({"XDG_RUNTIME_DIR": "/a/b"}), "/a/b/telegram-router.sock")
        self.assertEqual(mirror.socket_path({"XDG_RUNTIME_DIR": "rel"}), f"/run/user/{os.getuid()}/telegram-router.sock")
        self.assertEqual(mirror.socket_path({}), f"/run/user/{os.getuid()}/telegram-router.sock")

    def test_round_trip(self):
        path = os.path.join(self.dir, "telegram-router.sock")
        srv = socket.socket(socket.AF_UNIX)
        srv.bind(path)
        srv.listen(1)
        got = []

        def serve():
            c, _ = srv.accept()
            with c, c.makefile("rb") as f:
                got.append(f.read())

        th = threading.Thread(target=serve)
        th.start()
        with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": self.dir}):
            self.assertTrue(mirror.send_mirror(mirror.socket_path(), mirror.build_mirror(9, "prompt", "é")))
        th.join(3)
        srv.close()
        self.assertEqual(json.loads(got[0]), {"type": "mirror", "v": 1, "claudePid": 9, "kind": "prompt", "text": "é", "parts": []})
        self.assertTrue(got[0].endswith(b"\n"))

    def test_router_down(self):
        t = time.time()
        self.assertFalse(mirror.send_mirror(os.path.join(self.dir, "none.sock"), {"a": 1}))
        self.assertLess(time.time() - t, 1.5)


class ReplyAndStatus(unittest.TestCase):
    def ch(self, tag, **kw):
        return U(tag + "hi</channel>", isMeta=True, origin={"kind": "channel", "server": "plugin:tgrouter:tgrouter"}, **kw)

    def reply(self, content):
        d = (content + A(T("ok"))).encode()
        return S(d).reply_to

    def test_reply_to(self):
        good = '<channel source="plugin:tgrouter:tgrouter" chat_id="1" message_id="42" user="u" user_id="9" ts="2026-01-01T00:00:00Z">\n'
        self.assertEqual(self.reply(self.ch(good)), 42)
        self.assertEqual(self.reply(self.ch('<channel message_id="7" source="plugin:tgrouter:tgrouter">')), 7)
        for bad in ('<channel source="plugin:tgrouter:tgrouter" message_id="x1">', '<channel source="plugin:tgrouter:tgrouter">',
                    '<channel source="plugin:tgrouter:tgrouter" message_id="0">', '<channel source="plugin:telegram:telegram" message_id="5">',
                    '<channel source="plugin:tgrouter:tgrouter" message_id="5" router_notice="x">', "no tag "):
            self.assertIsNone(self.reply(self.ch(bad)), bad)
        self.assertIsNone(self.reply(U(good + "hi")))  # typed
        off = json.dumps({"type": "user", "isSidechain": False, "isMeta": True, "origin": {"kind": "channel", "server": "plugin:telegram:telegram"},
                          "message": {"role": "user", "content": good + "hi</channel>"}}) + "\n"
        self.assertIsNone(self.reply(off))  # official server
        self.assertIsNone(self.reply(U("x", isMeta=True, origin={"kind": "peer"})))
        self.assertEqual(self.reply(U("a") + A(T("b")) + self.ch(good)), 42)
        self.assertIsNone(self.reply(self.ch(good) + A(T("b")) + U("typed")))
        meta = lambda k: U("m", isMeta=True, origin={"kind": k})
        for k in ("peer", "task-notification"):  # later turn started by a non-channel record must not quote the old message
            self.assertIsNone(self.reply(self.ch(good) + A(T("a")) + meta(k)), k)
        self.assertIsNone(self.reply(self.ch(good) + A(T("a")) + U("Another Claude session sent a message: x", isMeta=True, origin={"kind": "peer"})))
        self.assertEqual(self.reply(self.ch(good) + A(TU) + U(TR)), 42)  # tool results do not start a turn
        self.assertIsNone(self.reply(self.ch(good.replace("42", "\u0664\u0662"))))  # Arabic-Indic digits

    def test_reply_to_edges(self):
        good = '<channel source="plugin:tgrouter:tgrouter" message_id="42">'
        ch = self.ch(good)
        filler = "".join(A(T("x")) + A(TU) + U(TR) for _ in range(300))
        self.assertEqual(self.reply(ch + filler), 42)  # user record far back
        self.assertEqual(self.reply(ch + "\n\n" + A(T("a")) + "\n"), 42)  # blank lines
        d = (ch + A(T("ok"))).encode()
        self.assertEqual(S(d + b'{"type": "assistant", "mess').reply_to, 42)  # truncated last line is ignored
        self.assertEqual(transcript.summarize(transcript.parse(d, 0, len(d) - 5)).reply_to, 42)  # `end` inside the last line

    def test_final_carries_reply_to_only_in_ours(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, self.ch('<channel source="plugin:tgrouter:tgrouter" message_id="42">') + A(T("Done.")))
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror, "send_mirror", return_value=True) as sm:
            mirror.relay({"hook_event_name": "Stop", "transcript_path": tp}, mirror.send_ours(5), True)
        self.assertEqual(sm.call_args[0][1]["replyTo"], 42)
        sent = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")):
            mirror.relay({"hook_event_name": "Stop", "transcript_path": tp}, lambda t, f: sent.append((t, f)))
        self.assertEqual(sent, [("Done.", True)])

    def test_status_on_posttooluse_ours_only(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, A(T("Hm")))
        for mode, ev, n in ((("ours", 5), "PostToolUse", 1), (("ours", 5), "Stop", 0), (("official", 5), "PostToolUse", 0)):
            with mock.patch.object(mirror, "find_mode", return_value=mode), \
                 mock.patch.object(mirror.json, "load", return_value={"hook_event_name": ev, "tool_name": "Ba\x00sh", "transcript_path": tp}), \
                 mock.patch.object(mirror, "send_mirror", return_value=True) as sm, mock.patch.object(mirror, "post_official"), \
                 mock.patch.object(mirror, "send_official"), mock.patch.object(mirror, "config", return_value=("T", 1)), \
                 mock.patch.object(mirror, "STATE", mkdtemp("s")):
                mirror.main()
            st = [c[0][1] for c in sm.call_args_list if c[0][1]["kind"] == "status"]
            self.assertEqual(len(st), n, (mode, ev))
            if n:
                self.assertEqual((st[0]["tool"], st[0]["text"], st[0]["parts"]), ("Bash", "", []))

    def test_status_cut_and_stripped(self):
        with mock.patch.object(mirror, "send_mirror") as sm:
            mirror.send_status(1, "x" * 70)
            mirror.send_status(1, "a\x80\x9fb")
        self.assertEqual([c[0][1]["tool"] for c in sm.call_args_list], ["x" * 64, "ab"])

    def test_status_best_effort(self):
        with mock.patch.object(mirror, "send_mirror", side_effect=RuntimeError):
            mirror.send_status(1, "Bash")
        with mock.patch.object(mirror, "send_mirror") as sm:
            mirror.send_status(1, None); mirror.send_status(1, "\x01")
            sm.assert_not_called()


class Main(unittest.TestCase):
    def run_main(self, mode, event):
        with mock.patch.object(mirror, "find_mode", return_value=mode), \
             mock.patch.object(mirror.json, "load", return_value=event), \
             mock.patch.object(mirror, "send_mirror", return_value=True) as sm, \
             mock.patch.object(mirror, "post_official") as inv, \
             mock.patch.object(mirror, "config", return_value=("T", 1)), \
             mock.patch.object(mirror, "STATE", mkdtemp("s")):
            mirror.main()
        return sm, inv

    def transcript(self, text):
        p = os.path.join(mkdtemp("t"), "t.jsonl")
        line = {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}
        write(p, json.dumps(line) + "\n")
        return p

    def test_none_does_nothing(self):
        sm, inv = self.run_main(None, {})
        sm.assert_not_called(); inv.assert_not_called()

    def test_ours_stop_sends_final_never_bot_api(self):
        sm, inv = self.run_main(("ours", 77), {"hook_event_name": "Stop", "transcript_path": self.transcript("Done.")})
        inv.assert_not_called()
        msg = sm.call_args[0][1]
        self.assertEqual((msg["claudePid"], msg["kind"], msg["text"]), (77, "final", "Done."))

    def test_stop_waits_for_last_text_with_leftover(self):
        def ent(k, **c):
            return json.dumps({"type": k, "message": {"content": c["c"]}}) + "\n"
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, ent("assistant", c=[{"type": "text", "text": "old"}]) + ent("user", c="Reply PONG"))
        def later():
            time.sleep(0.5)
            with open(tp, "a") as f:
                f.write(ent("assistant", c=[{"type": "text", "text": "PONG"}]))
        th = threading.Thread(target=later); th.start()
        with mock.patch.object(mirror, "find_mode", return_value=("ours", 7)), \
             mock.patch.object(mirror.json, "load", return_value={"hook_event_name": "Stop", "transcript_path": tp}), \
             mock.patch.object(mirror, "send_mirror", return_value=True) as sm, \
             mock.patch.object(mirror, "STATE", mkdtemp("s")) as state:
            os.makedirs(state, exist_ok=True)
            write(os.path.join(state, "t.jsonl.pos"), "0")
            mirror.main()
        th.join()
        self.assertEqual([(c[0][1]["kind"], c[0][1]["text"]) for c in sm.call_args_list], [("progress", "old"), ("final", "PONG")])

    def test_ours_posttooluse_progress(self):
        sm, _ = self.run_main(("ours", 77), {"hook_event_name": "PostToolUse", "transcript_path": self.transcript("Hm")})
        self.assertEqual(sm.call_args[0][1]["kind"], "progress")

    def test_ours_prompt_and_channel_skip(self):
        sm, _ = self.run_main(("ours", 5), {"hook_event_name": "UserPromptSubmit", "prompt": "ls"})
        self.assertEqual(sm.call_args[0][1]["kind"], "prompt")
        for p in ("", "<channel source=x>hi</channel>"):
            sm, _ = self.run_main(("ours", 5), {"hook_event_name": "UserPromptSubmit", "prompt": p})
            sm.assert_not_called()

    def test_router_down_keeps_position(self):
        tp = self.transcript("Done.")
        with mock.patch.object(mirror, "find_mode", return_value=("ours", 7)), \
             mock.patch.object(mirror.json, "load", return_value={"hook_event_name": "Stop", "transcript_path": tp}), \
             mock.patch.object(mirror, "send_mirror", return_value=False), \
             mock.patch.object(mirror, "STATE", mkdtemp("s")) as state:
            with self.assertRaises(OSError):
                mirror.main()
            pos = os.path.join(state, "t.jsonl.pos")
            with open(pos) as f:
                self.assertEqual(f.read(), "")

    def test_official_uses_bot_api_only(self):
        sm, inv = self.run_main(("official", 5), {"hook_event_name": "Stop", "transcript_path": self.transcript("Done.")})
        sm.assert_not_called()
        self.assertEqual(inv.call_args[0][:3], ("T", 1, "Done."))

    def test_official_leftover_then_final(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, A(T("old")) + U("go") + A(T("NEW")))
        with mock.patch.object(mirror, "find_mode", return_value=("official", 5)), \
             mock.patch.object(mirror.json, "load", return_value={"hook_event_name": "Stop", "transcript_path": tp}), \
             mock.patch.object(mirror, "post_official") as inv, mock.patch.object(mirror, "config", return_value=("T", 1)), \
             mock.patch.object(mirror, "STATE", mkdtemp("s")) as st:
            write(os.path.join(st, "t.jsonl.pos"), "0")
            mirror.main()
        self.assertEqual([(c[0][2], c[0][3] if len(c[0]) > 3 else c[1].get("final")) for c in inv.call_args_list], [("old", False), ("NEW", True)])

    def test_official_ignores_prompt_submit(self):
        sm, inv = self.run_main(("official", 5), {"hook_event_name": "UserPromptSubmit", "prompt": "x"})
        sm.assert_not_called(); inv.assert_not_called()


def PEER_IN(**o):
    return U("hi", isMeta=True, turnOrigin="peer", origin={"kind": "peer", "from": "uds:/run/user/1000/cc-socks/9.sock", "name": "beta", "body": "ping", "msg_id": "m", **o})


def SEND(i, to="beta [22bcff]", **inp):
    return A({"type": "tool_use", "id": i, "name": "SendMessage",
              "input": {"to": to, "message": "hello", "recipient_kind": "name", **inp}})


def RES(i, r):
    return U([{"type": "tool_result", "tool_use_id": i, "content": [{"type": "text", "text": "ok"}]}], toolUseResult=r)


class Peer(unittest.TestCase):
    """Chat-to-chat copies (R-55) and peer-started turns (D-121), ours mode only."""

    def run_relay(self, content, ours=True, event="PostToolUse"):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, content)
        sent, peers = [], []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            mirror.relay({"transcript_path": tp, "hook_event_name": event}, lambda *a: sent.append(a), ours,
                         (lambda *a: peers.append(a)) if ours else None)
        return sent, peers

    def test_in_and_out(self):
        _, peers = self.run_relay(PEER_IN() + SEND("t1") + RES("t1", {"success": True, "message": "s", "msg_id": "x"}))
        self.assertEqual(peers, [("in", "beta", "ping"), ("out", "beta", "hello")])

    def test_failed_copy_without_text_keeps_the_position(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, PEER_IN())
        st = mkdtemp("s")
        with mock.patch.object(mirror, "STATE", st):
            mirror.relay({"transcript_path": tp, "hook_event_name": "PostToolUse"}, lambda *a: None, True, lambda *a: False)
        with open(os.path.join(st, "t.jsonl.pos")) as f:
            self.assertEqual(f.read(), "")

    def test_failed_copy_not_marked_seen(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, PEER_IN() + A({"type": "text", "text": "ok"}))
        got = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")):
            ev = {"transcript_path": tp, "hook_event_name": "PostToolUse"}
            def boom(*a):
                raise OSError("down")
            with self.assertRaises(OSError):  # the final fails too: position kept, hook retried
                mirror.relay(ev, boom, True, lambda *a: (got.append(a), False)[1])
            mirror.relay(ev, lambda *a: None, True, lambda *a: got.append(a))
            self.assertEqual(len(got), 2)  # retried after the failure
            self.assertEqual(os.listdir(mirror.STATE).count("t.jsonl.peers.tmp"), 0)

    def test_prune_state(self):
        st = mkdtemp("s")
        old, new = os.path.join(st, "a.pos"), os.path.join(st, "b.pos")
        for p in (old, new):
            write(p, "1")
        os.utime(old, (1, 1))
        with mock.patch.object(mirror, "STATE", st):
            mirror.prune_state()
            self.assertEqual(sorted(os.listdir(st)), [".pruned", "b.pos"])
            write(old, "1")
            os.utime(old, (1, 1))
            mirror.prune_state()  # stamped today: no second pass
            self.assertIn("a.pos", os.listdir(st))

    def test_result_in_a_later_hook_still_pairs(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, SEND("t1"))
        peers = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")):
            ev = {"transcript_path": tp, "hook_event_name": "PostToolUse"}
            mirror.relay(ev, lambda *a: None, True, lambda *a: peers.append(a))
            self.assertEqual(peers, [])
            with open(tp, "a") as f:
                f.write(RES("t1", {"success": True, "msg_id": "x"}))
            mirror.relay(ev, lambda *a: None, True, lambda *a: peers.append(a))
        self.assertEqual(peers, [("out", "beta", "hello")])

    def test_never_copied(self):
        for c in (
            PEER_IN(senderTaskId="a1"),
            PEER_IN(senderTaskId=""),
            PEER_IN(senderTaskId=None),
            PEER_IN(**{"from": "aab9303c"}),
            PEER_IN(handback=True, handbackReportText="r"),
            SEND("t1", "a9", recipient_kind="agent") + RES("t1", {"success": True, "message": "s", "resumedAgentId": "a9"}),
            SEND("t1") + RES("t1", {"success": False, "message": "no"}),
            SEND("t1") + RES("t1", {"success": True, "msg_id": "x", "resumedAgentId": "a9"}),
        ):
            self.assertEqual(self.run_relay(c)[1], [], c)

    def test_reply_to_uds_uses_sender_name(self):
        sock = "uds:/run/user/1000/cc-socks/9.sock"
        ok = {"success": True, "msg_id": "x"}
        _, p = self.run_relay(PEER_IN() + SEND("t1", sock, recipient_kind="session") + RES("t1", ok))
        self.assertEqual(p[-1], ("out", "beta", "hello"))
        _, p = self.run_relay(SEND("t1", sock, recipient_kind="session") + RES("t1", ok))
        self.assertEqual(p, [("out", "un'altra chat", "hello")])

    def test_peer_turn_rule(self):
        f = lambda c: self.run_relay(c, event="Stop")[0]
        done = A(T("Done."))
        self.assertEqual(f(U("real") + A(T("x"), TU) + U(TR) + PEER_IN() + done), [("x\n\nDone.", True)])  # mid typed turn
        self.assertEqual(f(PEER_IN() + PEER_IN(body="two") + done), [("Done.", True, True)])
        self.assertEqual(f(PEER_IN() + done + U("<task-notification>x", isMeta=True) + A(T("Ok."))), [("Done.\n\nOk.", True)])
        self.assertEqual(f(PEER_IN() + done + PEER_IN() + A(T("Again."))), [("Done.\n\nAgain.", True, True)])

    def test_copies_not_repeated_on_retry(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, PEER_IN() + SEND("t1") + RES("t1", {"success": True, "msg_id": "x"}) + A(T("Done.")))
        peers = []
        ev = {"transcript_path": tp, "hook_event_name": "Stop"}
        def boom(*a):
            raise OSError("down")
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            with self.assertRaises(OSError):
                mirror.relay(ev, boom, True, lambda *a: peers.append(a))
            mirror.relay(ev, lambda *a: None, True, lambda *a: peers.append(a))
        self.assertEqual(len(peers), 2)

    def _failed_copy(self, content, event):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, content)
        peers, sent = [], []
        ev = {"transcript_path": tp, "hook_event_name": event}
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            mirror.relay(ev, lambda *a: sent.append(a), True, lambda *a: peers.append(a) or False)
            mirror.relay(ev, lambda *a: sent.append(a), True, lambda *a: peers.append(a))
        return peers, sent

    def test_failed_copy_with_final_sent_does_not_resend(self):
        peers, sent = self._failed_copy(PEER_IN() + A(T("Done.")), "Stop")
        self.assertEqual(len(peers), 1)
        self.assertEqual([a for a in sent if a[0]], [("Done.", True, True)])  # 2nd run: only the empty typing-end

    def test_failed_copy_with_nothing_else_retries_once(self):
        peers, sent = self._failed_copy(PEER_IN(), "PostToolUse")
        self.assertEqual(len(peers), 2)
        self.assertEqual(sent, [])

    def test_prune_state_skips_bad_entry(self):
        st = mkdtemp("s")
        os.symlink(os.path.join(st, "nowhere"), os.path.join(st, "a.dangling"))
        old = os.path.join(st, "b.pos")
        write(old, "1")
        os.utime(old, (1, 1))
        with mock.patch.object(mirror, "STATE", st):
            mirror.prune_state()
        self.assertNotIn("b.pos", os.listdir(st))

    def test_hostile_ids_and_results_do_not_raise(self):
        c = SEND("t1") + SEND("t1") + RES("t1", "weird") + RES("t1", None)
        c += U([{"type": "tool_result", "tool_use_id": ["x"]}, {"type": "tool_result", "tool_use_id": {"a": 1}}],
               toolUseResult={"success": True, "msg_id": "x"})
        self.assertEqual(self.run_relay(c)[1], [])

    def test_send_message_guards(self):
        ok = {"success": True, "msg_id": "x"}
        cases = [({"success": True}, {}), ({"success": 1, "msg_id": "x"}, {}), (ok, {"message": " "}), (ok, {"message": 3}),
                 (ok, {"to": " [ab]"})]
        for r, inp in cases:
            self.assertEqual(self.run_relay(SEND("t1", **inp) + RES("t1", r))[1], [], (r, inp))
        sc = json.loads(SEND("t1") + "")
        sc["isSidechain"] = True
        self.assertEqual(self.run_relay(json.dumps(sc) + "\n" + RES("t1", ok))[1], [])
        other = A({"type": "tool_use", "id": "t1", "name": "Other", "input": {"to": "beta", "message": "m"}})
        self.assertEqual(self.run_relay(other + RES("t1", ok))[1], [])
        self.assertEqual(self.run_relay(SEND("t1") + RES("t1", ok))[1], [("out", "beta", "hello")])

    def test_main_ours_sends_copies(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, PEER_IN() + A(TU))
        with mock.patch.object(mirror, "find_mode", return_value=("ours", 7)), \
             mock.patch.object(mirror.json, "load", return_value={"hook_event_name": "PostToolUse", "transcript_path": tp}), \
             mock.patch.object(mirror, "send_mirror", return_value=True) as sm, mock.patch.object(mirror, "STATE", mkdtemp("s")):
            mirror.main()
        self.assertEqual([c[0][1]["kind"] for c in sm.call_args_list], ["peer"])

    def test_wire_caps(self):
        with mock.patch.object(mirror, "send_mirror") as sm, mock.patch.object(mirror, "socket_path", lambda: "p"):
            mirror.send_peer(7)("in", "n" * 300, "x" * 300_000)
        m = sm.call_args[0][1]
        self.assertEqual((len(m["name"]), len(m["text"])), (200, 200_000))
        with mock.patch.object(mirror, "send_mirror") as sm, mock.patch.object(mirror, "socket_path", lambda: "p"):
            mirror.send_peer(7)("in", "n", "é" * 200_000)  # 2 bytes each: over 1 MB until shrunk
        self.assertLessEqual(len(mirror.line(sm.call_args[0][1])), 1_000_000)

    def test_odd_fields_skipped(self):
        bad = PEER_IN(name=None) + PEER_IN(body=3) + PEER_IN(name="") + U("x", isMeta=True, origin="peer")
        bad += A({"type": "tool_use", "id": "t1", "name": "SendMessage", "input": {"to": 5, "message": None}})
        bad += A({"type": "tool_use", "id": "t2", "name": "SendMessage", "input": "x"})
        bad += RES("t1", {"success": True, "msg_id": "x"}) + RES("t2", {"success": True, "msg_id": "x"}) + RES("t3", "weird")
        self.assertEqual(self.run_relay(bad)[1], [])

    def test_official_mode_unchanged(self):
        sent, peers = self.run_relay(PEER_IN() + A(T("Done.")), ours=False, event="Stop")
        self.assertEqual((sent, peers), ([("Done.", True)], []))

    def test_peer_started_final_flagged(self):
        sent, _ = self.run_relay(PEER_IN() + A(T("Done.")), event="Stop")
        self.assertEqual(sent, [("Done.", True, True)])
        sent, _ = self.run_relay(PEER_IN() + A(TU) + U(TR) + A(T("Done.")), event="Stop")
        self.assertEqual(sent, [("Done.", True, True)])

    def test_typed_prompt_final_not_flagged(self):
        sent, _ = self.run_relay(PEER_IN() + U("real") + A(T("Done.")), event="Stop")
        self.assertEqual(sent, [("Done.", True)])

    def _edited(self, content, ours=True):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, content)
        sent = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda *a, **k: sent.append((a, k)), ours, (lambda *a: None) if ours else None)
        return sent

    def test_edited_final_flag(self):
        for name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
            tu = {"type": "tool_use", "id": "1", "name": name, "input": {}}
            self.assertEqual(self._edited(U("go") + A(tu) + U(TR) + A(T("Done."))), [(("Done.", True), {"edited": True})], name)
        self.assertEqual(self._edited(U("go") + A(TU) + U(TR) + A(T("Done."))), [(("Done.", True), {})])  # Bash only
        old = {"type": "tool_use", "id": "1", "name": "Edit", "input": {}}
        self.assertEqual(self._edited(U("a") + A(old) + U(TR) + A(T("x")) + U("b") + A(T("Done."))), [(("Done.", True), {})])  # earlier turn
        side = A({"type": "tool_use", "id": "1", "name": "Write", "input": {}}, isSidechain=True)
        self.assertEqual(self._edited(U("go") + side + A(T("Done."))), [(("Done.", True), {})])
        ed = A({"type": "tool_use", "id": "1", "name": "Edit", "input": {}})
        self.assertEqual(self._edited(U("go") + ed + U(TR) + A(T("Done.")), ours=False), [(("Done.", True), {})])  # official: unchanged

    def test_edited_ignores_the_turn_before_a_peer_started_one(self):
        ed = A({"type": "tool_use", "id": "1", "name": "Edit", "input": {}})
        self.assertEqual(self._edited(U("go") + ed + U(TR) + A(T("a")) + PEER_IN() + A(T("Done."))), [(("a\n\nDone.", True, True), {})])
        self.assertEqual(self._edited(U("go") + A(T("a")) + PEER_IN() + ed + U(TR) + A(T("Done."))), [(("a\n\nDone.", True, True), {"edited": True})])

    def test_edited_wire(self):
        with mock.patch.object(mirror, "send_mirror") as sm, mock.patch.object(mirror, "socket_path", lambda: "p"):
            mirror.send_ours(7)("t", True, edited=True)
            self.assertTrue(sm.call_args[0][1]["edited"])
            mirror.send_ours(7)("t", True)
            self.assertNotIn("edited", sm.call_args[0][1])

    def test_wire(self):
        with mock.patch.object(mirror, "send_mirror") as sm, mock.patch.object(mirror, "socket_path", lambda: "p"):
            mirror.send_peer(7)("out", "beta", "hi")
        self.assertEqual(sm.call_args[0][1], {"type": "mirror", "v": 1, "claudePid": 7, "kind": "peer",
                                              "dir": "out", "name": "beta", "text": "hi", "parts": []})
        with mock.patch.object(mirror, "send_mirror") as sm, mock.patch.object(mirror, "socket_path", lambda: "p"):
            mirror.send_ours(7)("t", True, True)
        self.assertTrue(sm.call_args[0][1]["peerTurn"])


class Subagents(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(mirror, "STATE", mkdtemp("s"))
        patch.start()
        self.addCleanup(patch.stop)

    def tp(self, *lines):
        p = os.path.join(mkdtemp("t"), "t.jsonl")
        write(p, "\n".join(json.dumps(x) for x in lines) + "\n")
        return p

    def use(self, i, d):
        return {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": i, "name": "Agent", "input": {"description": d, "prompt": "SECRET prompt"}}]}}

    def res(self, i, agent, d):
        return {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": i, "content": "x"}]},
                "toolUseResult": {"isAsync": True, "agentId": agent, "description": d, "prompt": "SECRET prompt"}}

    def send(self, mode, name, ev):
        with mock.patch.object(mirror, "find_mode", return_value=mode), \
             mock.patch.object(mirror.json, "load", return_value={"hook_event_name": name, **ev}), \
             mock.patch.object(mirror, "send_mirror", return_value=True) as sm, mock.patch.object(mirror, "post_official") as inv, \
             mock.patch.object(mirror, "send_official") as so:
            mirror.main()
        return [c[0][1] for c in sm.call_args_list], inv, so

    def test_description_by_agent_id_with_parallel_calls(self):
        p = self.tp(self.use("a", "first"), self.use("b", "second"), self.res("a", "A1", "first"), self.res("b", "B1", "second"))
        self.assertEqual(mirror.agent_description(p, "A1", "general-purpose"), "first")
        self.assertEqual(mirror.agent_description(p, "B1", "general-purpose"), "second")

    def test_description_falls_back_to_pending_call_then_type(self):
        self.assertEqual(mirror.agent_description(self.tp(self.use("a", "old"), self.res("a", "X", "old"), self.use("b", "new")), "Z", "t"), "new")
        self.assertEqual(mirror.agent_description(self.tp(self.use("a", "done"), self.res("a", "X", "done")), "Z", "explorer"), "explorer")
        self.assertEqual(mirror.agent_description("/no/such", "Z", ""), "agent")

    def test_description_cut_and_cleaned(self):
        self.assertEqual(mirror.agent_description(self.tp(self.use("a", "x\ny" + "z" * 100)), "Z", "t"), ("x y" + "z" * 100)[:60])

    def test_description_oldest_pending_call_with_parallel_calls(self):
        self.assertEqual(mirror.agent_description(self.tp(self.use("a", "first"), self.use("b", "second")), "Z", "t"), "first")

    def test_parallel_starts_get_different_pending_calls(self):
        p = self.tp(self.use("a", "first"), self.use("b", "second"))
        self.assertEqual(mirror.agent_description(p, "Z1", "t"), "first")
        self.assertEqual(mirror.agent_description(p, "Z2", "t"), "second")
        self.assertEqual(mirror.agent_description(p, "Z1", "t"), "first")  # same agent again: same call
        self.assertEqual(mirror.agent_description(p, "Z3", "t"), "t")  # no call left: the type

    def test_claim_cap_and_state_failure(self):
        p = self.tp(self.use("a", "first"))
        mirror.agent_description(p, "Z0", "t")
        f = os.path.join(mirror.STATE, "t.jsonl.agents")
        write(f, "\n".join(json.dumps([f"A{i}", f"u{i}"]) for i in range(300)))
        mirror.agent_description(p, "Z1", "t")  # a pending call is free (claims are for other ids): claim written, capped
        with open(f) as r:
            lines = r.read().splitlines()
        self.assertEqual(len(lines), 200)
        self.assertEqual(json.loads(lines[-1]), ["Z1", "a"])  # the newest claims survive
        self.assertEqual(json.loads(lines[0]), ["A101", "u101"])
        self.assertFalse(os.path.exists(f + ".tmp"))
        with mock.patch.object(mirror.os, "makedirs", side_effect=OSError):
            self.assertEqual(mirror.agent_description(p, "Z9", "t"), "first")  # no state: old behaviour

    def test_claims_with_odd_ids_and_unreadable_file(self):
        p = self.tp(self.use("a b", "first"), self.use("c=d", "second"), self.use("e", "third"))
        self.assertEqual([mirror.agent_description(p, i, "t") for i in ("x y", "p=q", "r")], ["first", "second", "third"])
        self.assertEqual(mirror.agent_description(p, "p=q", "t"), "second")
        f = os.path.join(mirror.STATE, "t.jsonl.agents")
        with open(f, "wb") as w:
            w.write(b"\xff\xfe\x00garbage")
        self.assertEqual(mirror.agent_description(p, "n1", "t"), "first")  # unreadable = empty, rewritten
        self.assertEqual(mirror.agent_description(p, "n2", "t"), "second")

    def test_call_without_id_is_not_claimed_and_stale_claim_does_not_starve(self):
        noid = self.use(None, "anon")
        self.assertEqual(mirror.agent_description(self.tp(noid), "Z", "t"), "t")
        p = self.tp(self.use("a", "first"), self.use("b", "second"))
        self.assertEqual(mirror.agent_description(p, "Z1", "t"), "first")
        p = self.tp(self.use("a", "first"), self.use("b", "second"), self.res("a", "Z1", "first"))
        self.assertEqual(mirror.agent_description(p, "Z1", "t"), "first")  # now by agentId
        self.assertEqual(mirror.agent_description(p, "Z2", "t"), "second")

    def test_agent_id_match_wins_over_claims(self):
        p = self.tp(self.use("a", "first"), self.use("b", "second"), self.res("b", "B1", "second"))
        self.assertEqual(mirror.agent_description(p, "Z1", "t"), "first")
        self.assertEqual(mirror.agent_description(p, "B1", "t"), "second")

    def test_description_cut_to_60_utf16_units(self):
        d = mirror.agent_description(self.tp(self.use("a", "\U0001F600" * 40)), "Z", "t")
        self.assertEqual(d, "\U0001F600" * 30)
        self.assertEqual(len(d.encode("utf-16-le")) // 2, 60)

    def test_description_reads_only_the_tail_of_a_huge_transcript(self):
        import time
        p = os.path.join(mkdtemp("t"), "big.jsonl")
        filler = json.dumps({"type": "user", "message": {"content": "x" * 1000}}) + "\n"
        with open(p, "w") as f:
            for _ in range(50_000):
                f.write(filler)
            f.write(json.dumps(self.use("a", "tail call")) + "\n")
        t = time.time()
        self.assertEqual(mirror.agent_description(p, "Z", "t"), "tail call")
        self.assertLess(time.time() - t, 1.0)  # a whole-file parse of 50 MB takes ~1.5 s; 0.2 failed under load

    def test_ours_wire_has_ids_and_description_only(self):
        p = self.tp(self.use("a", "scan repo"), self.res("a", "A1", "scan repo"))
        out, inv, so = self.send(("ours", 7), "SubagentStart", {"agent_id": "A1", "agent_type": "general-purpose", "transcript_path": p})
        self.assertEqual(out, [{"type": "mirror", "v": 1, "claudePid": 7, "kind": "agent_start", "agentId": "A1", "text": "", "parts": [], "description": "scan repo"}])
        self.assertNotIn("SECRET", json.dumps(out))
        out, _, _ = self.send(("ours", 7), "SubagentStop", {"agent_id": "A1", "agent_transcript_path": p, "transcript_path": p})
        self.assertEqual(out, [{"type": "mirror", "v": 1, "claudePid": 7, "kind": "agent_stop", "agentId": "A1", "text": "", "parts": []}])

    def test_official_and_no_mode_ignore_both_events(self):
        p = self.tp(self.use("a", "d"))
        for mode in (("official", 7), None):
            for name in ("SubagentStart", "SubagentStop"):
                out, inv, so = self.send(mode, name, {"agent_id": "A1", "transcript_path": p})
                self.assertEqual(out, [])
                inv.assert_not_called(); so.assert_not_called()

    def test_bad_id_and_dead_router_are_silent(self):
        self.assertEqual(self.send(("ours", 7), "SubagentStart", {"agent_id": "", "transcript_path": "/x"})[0], [])
        self.assertEqual(self.send(("ours", 7), "SubagentStop", {"agent_id": 5})[0], [])
        with mock.patch.object(mirror, "send_mirror", side_effect=RuntimeError):
            mirror.send_agent(7, {"agent_id": "A1"}, False)


GOLD = (U("one") + A(T("Leggo il file."), TU) + U(TR) + A(T("Fatto uno.")) + U("two") + A(TU) + U(TR) + A(T("Fatto due.")))


ASK_NAME = "AskUserQuestion"
FIX = os.path.join(HERE, "fixtures")


def fixture(name):
    with open(os.path.join(FIX, name)) as f:
        return json.load(f)


class NativeAsk(unittest.TestCase):
    """Phase 34: PreToolUse / PostToolUse / Esc of a native AskUserQuestion dialog (real stdin of Claude Code 2.1.347)."""

    def setUp(self):
        patch = mock.patch.object(mirror, "STATE", mkdtemp("s"))
        patch.start()
        self.addCleanup(patch.stop)

    def run_hook(self, mode, ev, ok=True):
        with mock.patch.object(mirror, "find_mode", return_value=mode), \
             mock.patch.object(mirror.json, "load", return_value=ev), \
             mock.patch.object(mirror, "send_mirror", return_value=ok) as sm, \
             mock.patch.object(mirror, "post_official") as inv, mock.patch.object(mirror, "send_official") as so, \
             mock.patch("sys.stdout") as out:
            mirror.main()
        return [c[0][1] for c in sm.call_args_list], inv, so, out

    def test_pre_sends_the_exact_shape_and_prints_nothing(self):
        ev = fixture("ask-PreToolUse-multi.json")
        sent, inv, so, out = self.run_hook(("ours", 7), ev)
        self.assertEqual(sent, [{"type": "question", "v": 1, "claudePid": 7, "toolUseId": "toolu_fixture_multi", "questions": [
            {"question": "Pick toppings?", "header": "Toppings", "multiSelect": True, "options": [
                {"label": "Cheese", "description": "Classic mozzarella"}, {"label": "Ham", "description": "Cooked ham slices"},
                {"label": "Olives", "description": "Black olives"}, {"label": "Basil", "description": "Fresh basil leaves"}]},
            {"question": "Pick size?", "header": "Size", "multiSelect": False, "options": [
                {"label": "Small", "description": "Single serving"}, {"label": "Medium", "description": "Two servings"},
                {"label": "Large", "description": "Sharing size"}]}]}])
        out.write.assert_not_called()
        inv.assert_not_called()
        so.assert_not_called()

    def test_pre_official_and_other_tools_do_nothing(self):
        ev = fixture("ask-PreToolUse-single.json")
        for mode in (("official", 7), None):
            sent, inv, so, _ = self.run_hook(mode, ev)
            self.assertEqual((sent, inv.called, so.called), ([], False, False))
        self.assertEqual(self.run_hook(("ours", 7), {**ev, "tool_name": "Bash"})[0], [])

    def test_pre_oversized_or_malformed_is_dropped(self):
        ev = fixture("ask-PreToolUse-single.json")
        for bad in ({"questions": []}, {"questions": [{"question": "x" * 2001, "header": "h", "multiSelect": False, "options": [{"label": "a"}]}]},
                    {"questions": [{"question": "q", "header": "h", "multiSelect": False, "options": []}]}, {"questions": "no"}, {}):
            self.assertEqual(self.run_hook(("ours", 7), {**ev, "tool_input": bad})[0], [])
        self.assertEqual(self.run_hook(("ours", 7), {**ev, "tool_use_id": "x" * 129})[0], [])

    def test_router_down_exits_quietly_and_fast(self):
        ev = fixture("ask-PreToolUse-single.json")
        t0 = time.monotonic()
        with mock.patch.object(mirror, "find_mode", return_value=("ours", 7)), mock.patch.object(mirror.json, "load", return_value=ev), \
             mock.patch.object(mirror, "socket_path", return_value="/nonexistent/telegram-router.sock"), mock.patch("sys.stdout") as out:
            mirror.main()
        self.assertLess(time.monotonic() - t0, 1)
        out.write.assert_not_called()

    def test_post_answers_single_multi_and_free_text(self):
        for name, answers in (("single", {"Pick a color?": "Green"}), ("multi", {"Pick toppings?": "Cheese, Olives", "Pick size?": "Medium"}),
                              ("free", {"Pick a fruit?": "hello world"})):
            ev = fixture(f"ask-PostToolUse-{name}.json")
            tp = os.path.join(mkdtemp("t"), "t.jsonl")
            write(tp, U("go"))
            sent = self.run_hook(("ours", 7), {**ev, "transcript_path": tp})[0]
            end = [m for m in sent if m["type"] == "question_end"]
            self.assertEqual(end, [{"type": "question_end", "v": 1, "claudePid": 7, "toolUseId": ev["tool_use_id"], "answers": answers}])

    def test_post_without_answers_sends_nothing(self):
        ev = fixture("ask-PostToolUse-single.json")
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, U("go"))
        sent = self.run_hook(("ours", 7), {**ev, "transcript_path": tp, "tool_response": {"answers": {"q": 5}}})[0]
        self.assertEqual([m for m in sent if m["type"] == "question_end"], [])

    ESC = "The user doesn't want to proceed with this tool use. The tool use was rejected."

    def esc_transcript(self):
        use = {"type": "tool_use", "id": "toolu_esc", "name": ASK_NAME, "input": {}}
        res = U([{"type": "tool_result", "content": self.ESC, "is_error": True, "tool_use_id": "toolu_esc"}], toolUseResult="User rejected tool use")
        return U("go") + A(use), res

    def test_esc_rejected_once_at_stop_and_post(self):
        head, res = self.esc_transcript()
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, head + res + A(T("ok")))
        got = []
        mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: None, True, None, got.append)
        self.assertEqual(got, ["toolu_esc"])
        mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: None, True, None, got.append)
        self.assertEqual(got, ["toolu_esc"])  # the position moved on: nothing new, no duplicate
        with open(tp, "a") as f:
            f.write(A(T("more")))
        mirror.relay({"transcript_path": tp, "hook_event_name": "PostToolUse"}, lambda t, f: None, True, None, got.append)
        self.assertEqual(got, ["toolu_esc"])

    def test_esc_through_main_sends_question_end_rejected(self):
        head, res = self.esc_transcript()
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, head + res + A(T("ok")))
        sent = self.run_hook(("ours", 7), {"hook_event_name": "Stop", "transcript_path": tp})[0]
        self.assertEqual([m for m in sent if m["type"] == "question_end"],
                         [{"type": "question_end", "v": 1, "claudePid": 7, "toolUseId": "toolu_esc", "rejected": True}])

    def test_other_tool_errors_are_not_rejections(self):
        bash = {"type": "tool_use", "id": "b1", "name": "Bash", "input": {}}
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, U("go") + A(bash) + U([{"type": "tool_result", "content": "boom", "is_error": True, "tool_use_id": "b1"}]) + A(T("ok")))
        got = []
        mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: None, True, None, got.append)
        self.assertEqual(got, [])

    def test_build_question_limits_boundary(self):
        def ev(**kw):
            q = {"question": "q", "header": "h", "multiSelect": False, "options": [{"label": "a", "description": "d"}]}
            q.update(kw.pop("q", {}))
            return {"tool_use_id": kw.pop("id", "i"), "tool_input": {"questions": kw.pop("qs", [q])}}
        ok = lambda e: mirror.build_question(7, e) is not None
        for good, bad in ((ev(id="x" * 128), ev(id="x" * 129)), (ev(q={"question": "x" * 2000}), ev(q={"question": "x" * 2001})),
                          (ev(q={"header": "x" * 200}), ev(q={"header": "x" * 201})),
                          (ev(q={"options": [{"label": "x" * 500}]}), ev(q={"options": [{"label": "x" * 501}]})),
                          (ev(q={"options": [{"label": "a", "description": "x" * 2000}]}), ev(q={"options": [{"label": "a", "description": "x" * 2001}]})),
                          (ev(q={"options": [{"label": "a"}] * 8}), ev(q={"options": [{"label": "a"}] * 9})),
                          (ev(qs=[{"question": "q", "options": [{"label": "a"}]}] * 8), ev(qs=[{"question": "q", "options": [{"label": "a"}]}] * 9))):
            self.assertTrue(ok(good))
            self.assertFalse(ok(bad))

    def test_build_question_end_limits_boundary(self):
        ok = lambda a, i="i": mirror.build_question_end(7, {"tool_use_id": i, "tool_response": {"answers": a}}) is not None
        self.assertTrue(ok({"k" * 2000: "v" * 20_000}))
        self.assertFalse(ok({"k" * 2001: "v"}))
        self.assertFalse(ok({"k": "v" * 20_001}))
        self.assertTrue(ok({str(n): "v" for n in range(8)}))
        self.assertFalse(ok({str(n): "v" for n in range(9)}))
        self.assertTrue(ok({}, "x" * 128))
        self.assertFalse(ok({}, "x" * 129))

    def test_post_of_another_tool_sends_no_question_end(self):
        ev = fixture("ask-PostToolUse-single.json")
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, U("go"))
        sent = self.run_hook(("ours", 7), {**ev, "tool_name": "Bash", "transcript_path": tp})[0]
        self.assertEqual([m for m in sent if m["type"] == "question_end"], [])

    def test_failing_on_rejected_leaves_the_text_relay_working(self):
        head, res = self.esc_transcript()
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, head + res + A(T("the text")))
        sent = []

        def boom(i):
            raise OSError("x")
        mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: sent.append((t, f)), True, None, boom)
        self.assertEqual(sent, [("the text", True)])

    def test_rejected_asks_dedupes_and_skips_sidechains(self):
        use = lambda i: A({"type": "tool_use", "id": i, "name": ASK_NAME, "input": {}})
        err = lambda i, **kw: U([{"type": "tool_result", "content": "no", "is_error": True, "tool_use_id": i}], **kw)
        data = (use("a") + err("a") + err("a") + use("b") + err("b", isSidechain=True)).encode()
        entries = transcript.parse(data)
        self.assertEqual(mirror.rejected_asks(entries, 0, len(data), data), ["a"])

    def test_official_mode_pre_tool_use_never_relays(self):
        ev = fixture("ask-PreToolUse-single.json")
        _, inv, so, _ = self.run_hook(("official", 7), ev)
        self.assertFalse(so.called or inv.called)


class Golden(unittest.TestCase):
    """Safety net (Phase 17): exact send sequences of relay on a multi-turn transcript, every mode."""

    def test_sequences(self):
        for ev, pos, want in (
            ("Stop", None, [("Fatto due.", True)]),
            ("Stop", 0, [("Leggo il file.\n\nFatto uno.", False), ("Fatto due.", True)]),
            ("PostToolUse", None, [("Fatto due.", False)]),
            ("PostToolUse", 0, [("Leggo il file.\n\nFatto uno.\n\nFatto due.", False)]),
        ):
            sent, sleeps, p = relay_run(GOLD, event=ev, pos=pos)
            self.assertEqual((sent, sleeps, p), (want, [], str(len(GOLD))), (ev, pos))

    def test_ours_wire_sequence(self):
        msgs = []
        with mock.patch.object(mirror, "send_mirror", lambda path, m: msgs.append(m) or True), mock.patch.object(mirror, "socket_path", lambda: "/s"):
            relay_run(GOLD, pos=0, send=mirror.send_ours(9))
        self.assertEqual(msgs, [
            {"type": "mirror", "v": 1, "claudePid": 9, "kind": "progress", "text": "Leggo il file.\n\nFatto uno.",
             "parts": [{"html": "Leggo il file.\n\nFatto uno.", "plain": "Leggo il file.\n\nFatto uno."}]},
            {"type": "mirror", "v": 1, "claudePid": 9, "kind": "final", "text": "Fatto due.",
             "parts": [{"html": "Fatto due.", "plain": "Fatto due."}]}])

    def test_official_bot_api_bytes(self):
        posts = []
        with mock.patch.object(mirror.urllib.request, "urlopen", lambda u, d, timeout: posts.append((u, d, timeout))), \
             mock.patch.object(mirror, "config", lambda: ("TOK", 7)):
            relay_run(GOLD, pos=0, send=mirror.send_official)
        url = "https://api.telegram.org/botTOK/sendMessage"
        lp = b"&parse_mode=HTML&link_preview_options=%7B%22is_disabled%22%3Atrue%7D"
        self.assertEqual(posts, [
            (url, b"chat_id=7&text=Leggo+il+file.%0A%0AFatto+uno." + lp, 10),
            (url, b"chat_id=7&text=Fatto+due." + lp + b"&reply_markup=%7B%22remove_keyboard%22%3A+true%7D", 10)])


class Framing(unittest.TestCase):
    C = U("go") + A(T("one")) + U("go2") + A(T("F"))

    def test_crlf(self):
        sent, sleeps, p = relay_run(self.C.replace("\n", "\r\n"), pos=0)
        self.assertEqual((sent, sleeps, p), ([("one", False), ("F", True)], [], str(len(self.C) + 4)))

    def test_official_stop_with_nothing_new_sends_nothing(self):
        sent, _, p = relay_run(self.C, pos=len(self.C))
        self.assertEqual((sent, p), ([], str(len(self.C))))

    def test_missing_last_newline_is_incomplete(self):
        sent, sleeps, p = relay_run(self.C.rstrip("\n"), pos=0)
        self.assertEqual((sent, len(sleeps), p), ([("one", False)], 9, str(len(U("go") + A(T("one")) + U("go2")))))

    def test_non_utf8_byte_at_the_cut(self):
        bad = json.dumps({"type": "assistant", "message": {"content": [T("a\u00e9b")]}}, ensure_ascii=False).encode().replace("é".encode(), b"\xff") + b"\n"
        sent, _, _ = relay_run(U("go").encode() + bad + U("go2").encode() + A(T("F")).encode(), pos=0)
        self.assertEqual(sent, [("a�b", False), ("F", True)])
        # a stray invalid line is skipped, the rest still goes
        sent, _, _ = relay_run(U("go").encode() + b"\xff\xfe\n" + A(T("F")).encode())
        self.assertEqual(sent, [("F", True)])

    def test_final_on_retry_k(self):
        for k in (1, 5, 9):
            sent, sleeps, _ = relay_run(U("go") + A(T("pre")) + A(TU), late=A(T("NEW")), late_at=k)
            self.assertEqual((sent, len(sleeps)), ([("pre\n\nNEW", True)], k), k)

    def test_final_after_last_retry_is_missed(self):
        sent, sleeps, _ = relay_run(U("go") + A(T("pre")) + A(TU), late=A(T("NEW")), late_at=10)
        self.assertEqual((sent, len(sleeps)), ([("pre", True)], 9))


class IncrementalWait(unittest.TestCase):
    """The Stop wait loop reads and parses only the appended bytes on a retry."""
    BASE = U("go") + A(T("pre")) + A(TU)

    def run_wait(self, rewrite=None):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, self.BASE)
        st, calls, reads, sleeps, sent = mkdtemp("s"), [], [], [], []
        real = transcript.parse
        add = [A(TU), A(TU), A(T("NEW"))]

        def sleep(x):
            sleeps.append(x)
            if len(sleeps) <= len(add):
                if rewrite and len(sleeps) == 2:
                    write(tp, rewrite)
                else:
                    with open(tp, "a") as f:
                        f.write(add[len(sleeps) - 1])
        with mock.patch.object(transcript, "parse", lambda d, *a: calls.append((len(d),) + a) or real(d, *a)), \
                mock.patch.object(mirror, "STATE", st), mock.patch.object(mirror.time, "sleep", sleep):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: sent.append((t, f)))
        return calls, sent

    def test_retries_parse_only_the_tail(self):
        calls, sent = self.run_wait()
        n0 = len(self.BASE)
        ends = [n0]
        for a in (A(TU), A(TU), A(T("NEW"))):
            ends.append(ends[-1] + len(a))
        self.assertEqual(calls, [(ends[0], 0, ends[0]), (ends[1], ends[0], ends[1]), (ends[2], ends[1], ends[2]), (ends[3], ends[2], ends[3])])
        self.assertEqual(sent, [("pre\n\nNEW", True)])

    def test_rewritten_file_is_read_again_in_full(self):
        new = U("go") + A(T("other")) + A(TU) + A(TU) + A(TU)
        calls, sent = self.run_wait(rewrite=new)
        self.assertIn((len(new), 0, len(new)), calls)
        self.assertEqual(sent[-1][1], True)

    def waited(self, base, *actions):
        """Stop on `base`; action k (a function of the path) runs at sleep k+1. Returns (sent, sleeps, pos file)."""
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, base)
        st, sent, sleeps = mkdtemp("s"), [], []

        def sleep(x):
            sleeps.append(x)
            if len(sleeps) <= len(actions):
                actions[len(sleeps) - 1](tp)
        with mock.patch.object(mirror, "STATE", st), mock.patch.object(mirror.time, "sleep", sleep):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda t, f: sent.append((t, f)))
        with open(os.path.join(st, "t.jsonl.pos")) as f:
            return sent, sleeps, f.read()

    def test_rewrite_keeping_a_newline_at_the_old_end_is_read_again(self):
        n = len(self.BASE)
        new = next(c for k in range(300) for c in [U("go") + A(T("REWRITTEN " + "x" * k)) + A(T("tail"))]
                   if len(c) > n and c[n - 1] == "\n")
        sent, _, _ = self.waited(self.BASE, lambda tp: write(tp, new))
        self.assertEqual(sent, [("\n\n".join(transcript.texts(transcript.parse(new.encode()))), True)])
        self.assertIn("REWRITTEN", sent[0][0])

    def test_file_shrinking_to_the_final_text(self):
        short = U("go") + A(T("SHORT"))
        self.assertLess(len(short), len(self.BASE))
        sent, sleeps, pos = self.waited(self.BASE, lambda tp: write(tp, short))
        self.assertEqual((sent, len(sleeps), pos), ([("SHORT", True)], 1, str(len(short))))

    def test_half_line_completed_on_a_later_retry(self):
        line = A(T("F"))
        h = len(line) // 2
        sent, sleeps, pos = self.waited(U("go") + A(TU), lambda tp: write(tp, U("go") + A(TU) + line[:h]),
                                        lambda tp: write(tp, U("go") + A(TU) + line))
        self.assertEqual((sent, len(sleeps)), ([("F", True)], 2))


class PeerNet(unittest.TestCase):
    def started(self, c):
        d = c.encode()
        return S(d).peer_started

    def test_peer_started_over_turns(self):
        done = A(T("Done."))
        self.assertFalse(self.started(U("real") + done + PEER_IN() + done + U("typed") + done))
        self.assertTrue(self.started(U("real") + done + PEER_IN() + done + U("typed") + done + PEER_IN(body="b")))
        self.assertFalse(self.started(U("real") + done + PEER_IN() + done + U("typed") + A(T("x"), TU) + U(TR) + PEER_IN(body="b") + done))
        self.assertTrue(self.started(PEER_IN() + done + PEER_IN(body="2") + done))
        self.assertFalse(self.started(PEER_IN() + done + U("typed") + done))

    def test_peer_out_span_use_beats_stale_duplicate_on_earlier_line(self):
        # t1 and t2 share an earlier line only for t2; the stale t1 use there must not replace the newer one in the span
        old = A({"type": "tool_use", "id": "t1", "name": "SendMessage", "input": {"to": "old", "message": "stale", "recipient_kind": "name"}},
                {"type": "tool_use", "id": "t2", "name": "SendMessage", "input": {"to": "gamma", "message": "two", "recipient_kind": "name"}})
        pre = old + U("go")
        d = (pre + SEND("t1", to="beta") + RES("t1", {"success": True, "msg_id": "x"}) + RES("t2", {"success": True, "msg_id": "y"})).encode()
        st = len(pre.encode())
        r = transcript.peer_out(transcript.parse(d, st), st, lambda n: transcript.lines_before(d, st, n))
        self.assertEqual(r, [("t1", "beta", "hello"), ("t2", "gamma", "two")])

    def _reply_names(self, pre, to="uds:/run/a.sock"):
        tail = SEND("t1", to=to) + RES("t1", {"success": True, "msg_id": "x"})
        d = (pre + U("go") + tail).encode()
        start = len(d) - len(tail.encode())
        return transcript.peer_out(transcript.parse(d, start), start, lambda n: transcript.lines_before(d, start, n))

    def test_peer_out_uds_name_newest_wins_and_exact_address(self):
        pi = lambda frm, name: PEER_IN(**{"from": frm, "name": name})
        self.assertEqual(self._reply_names(pi("uds:/run/a.sock", "old") + pi("uds:/run/a.sock", "new"))[0][1], "new")
        self.assertEqual(self._reply_names(pi("uds:/run/a.sock", "right") + pi("uds:/run/a.sock.x", "wrong"))[0][1], "right")
        self.assertEqual(self._reply_names(pi("uds:/run/a.sock.x", "wrong"))[0][1], "un'altra chat")
        a = 'uds:/run/\u00e8"q.sock'
        raw = json.dumps(json.loads(pi(a, "uni")), ensure_ascii=False) + "\n"  # Claude Code writes raw UTF-8
        self.assertEqual(self._reply_names(raw, to=a)[0][1], "uni")

    def test_peer_out_tool_use_before_start_offset(self):
        pre = SEND("t1") + U("go")
        d = (pre + RES("t1", {"success": True, "msg_id": "x"})).encode()
        self.assertEqual(transcript.peer_out(transcript.parse(d), len(pre.encode())), [("t1", "beta", "hello")])
        self.assertEqual(transcript.peer_out(transcript.parse(d), len(d)), [])

    def test_one_parse_per_stop(self):
        c = U("go") + PEER_IN() + A(T("x"), TU) + SEND("t1") + RES("t1", {"success": True, "msg_id": "x"}) + A(T("Done."))
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, c)
        real, n = transcript.parse, [0]

        def counting(*a, **k):
            n[0] += 1
            return real(*a, **k)
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"), mock.patch.object(transcript, "parse", counting):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda *a: None, True, lambda *a: None)
        self.assertEqual(n[0], 1)  # no retry: one parse per Stop
        n[0] = 0
        write(tp, U("go") + A(T("ctx"), ASK) + ASK_RES + A(T("1a copy")))
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"), mock.patch.object(transcript, "parse", counting):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda *a: None, True, lambda *a: None)
        self.assertEqual(n[0], 1)  # first run starts at 0: no window


class AgentDescriptionBig(unittest.TestCase):
    def test_parallel_calls_over_512kb(self):
        s = Subagents()
        filler = json.dumps({"type": "user", "message": {"content": "x" * 1000}}) + "\n"
        lines = [s.use("a", "first")] + [None] * 600 + [s.use("b", "second"), s.use("c", "third"), s.res("c", "C1", "third")]
        p = os.path.join(mkdtemp("t"), "big.jsonl")
        with open(p, "w") as f:
            for x in lines:
                f.write(filler if x is None else json.dumps(x) + "\n")
        self.assertGreater(os.path.getsize(p), 524288)
        self.assertEqual(mirror.agent_description(p, "C1", "t"), "third")
        # pinned: not-yet-resulted agent gets the OLDEST pending call in the tail (known defect); "first" is out of the window
        self.assertEqual(mirror.agent_description(p, "B1", "t"), "second")


class TranscriptParse(unittest.TestCase):
    def test_framing(self):
        a, b = '{"a": 1}', '{"b": 2}'
        self.assertEqual(transcript.parse((a + "\r\n" + b + "\n").encode()), [(len(a) + 2, {"a": 1}), (len(a) + len(b) + 3, {"b": 2})])
        self.assertEqual(transcript.parse((a + "\n" + b).encode()), [(len(a) + 1, {"a": 1})])  # incomplete last line
        self.assertEqual(transcript.parse(b'[1]\n"x"\nnot json\n{"c": "\xff"}\n'), [(len(b'[1]\n"x"\nnot json\n{"c": "\xff"}\n'), {"c": "\ufffd"})])
        self.assertEqual(transcript.parse((a + "\n" + b + "\n").encode(), len(a) + 1), [(len(a) + len(b) + 2, {"b": 2})])
        self.assertEqual(transcript.parse((a + "\n" + b + "\n").encode(), 0, len(a) + 1), [(len(a) + 1, {"a": 1})])

    def test_fast_path_matches_json_loads_on_odd_lines(self):
        d = b'{"a": 1} \n {"b": 2}\n{"c": 3} x\n{"d": 4}{"e": 5}\n{"f": \n{"g": 7}\t\n'
        self.assertEqual([e for _, e in transcript.parse(d)], [{"a": 1}, {"b": 2}, {"g": 7}])

    def test_u2028_inside_a_json_string_does_not_drop_the_entry(self):
        sent, _, _ = relay_run(U("go") + A(T("one\u2028two")), event="Stop")
        self.assertEqual(sent, [("one\u2028two", True)])

    def test_texts_not_filtered(self):
        en, it = T("Let me check the file."), T("Controllo il file.")
        tx = lambda *c: transcript.texts(transcript.parse("".join(c).encode()))
        self.assertEqual(tx(A(en), A(TU)), ["Let me check the file."])  # no narration filter
        self.assertEqual(tx(A(en, TU)), ["Let me check the file."])
        self.assertEqual(tx(A(it), A(TU)), ["Controllo il file."])
        self.assertEqual(tx(A(T("Everything green: 47 passed, 0 failed."), TU)), ["Everything green: 47 passed, 0 failed."])

    def test_broken_transcript_module_only_stops_relay(self):
        d = mkdtemp("h")
        shutil.copy(os.path.join(HERE, "telegram-mirror.py"), d)
        write(os.path.join(d, "transcript.py"), "raise RuntimeError('boom')\n")
        r = subprocess.run([sys.executable, "-I", os.path.join(d, "telegram-mirror.py")], input=b"{}", capture_output=True, timeout=20)
        self.assertEqual((r.returncode, r.stdout), (0, b""))
        self.assertIn(r.stderr, (b"", b"telegram-mirror: boom\n"))  # the latter only when this test itself runs inside a mirrored chat
        with mock.patch.object(mirror, "transcript", None), mock.patch.object(mirror, "_import_error", RuntimeError("boom"), create=True):
            with self.assertRaisesRegex(RuntimeError, "boom"):  # main()'s top-level handler prints it
                mirror.relay({"transcript_path": "/nonexistent", "hook_event_name": "Stop"}, lambda *a: None)
            sent = []
            with mock.patch.object(mirror, "find_mode", return_value=("ours", 5)), mock.patch.object(mirror, "socket_path", return_value="x"), \
                    mock.patch.object(mirror, "send_mirror", lambda path, msg: sent.append(msg["kind"])), \
                    mock.patch.object(mirror.sys, "stdin", __import__("io").StringIO('{"hook_event_name": "UserPromptSubmit", "prompt": "hi"}')):
                mirror.main()
            self.assertEqual(sent, ["prompt"])

    def test_hook_reached_through_a_symlink_finds_its_sibling_module(self):
        real, link = mkdtemp("r"), mkdtemp("l")
        shutil.copy(os.path.join(HERE, "telegram-mirror.py"), real)
        mark = os.path.join(real, "imported")
        write(os.path.join(real, "transcript.py"), "open(%r, 'w').close()\n" % mark)
        os.symlink(os.path.join(real, "telegram-mirror.py"), os.path.join(link, "telegram-mirror.py"))
        subprocess.run([sys.executable, "-I", os.path.join(link, "telegram-mirror.py")], input=b"{}", capture_output=True, timeout=20)
        self.assertTrue(os.path.exists(mark))  # fails with dirname(__file__): the link folder has no transcript.py

    def test_agent_start_still_sent_without_transcript_module(self):
        sent = []
        with mock.patch.object(mirror, "transcript", None), mock.patch.object(mirror, "socket_path", return_value="x"), \
                mock.patch.object(mirror, "send_mirror", lambda path, msg: sent.append(msg)):
            mirror.send_agent(7, {"agent_id": "A1", "agent_type": "Explore", "transcript_path": __file__}, True)
        self.assertEqual([m["description"] for m in sent], ["Explore"])


class RelayParseCost(unittest.TestCase):
    """PostToolUse must not parse the whole transcript (39 MB took ~2 s under the flock)."""

    def parses(self, content, pos, event="PostToolUse"):
        calls = []
        real = transcript.parse
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, content)
        st = mkdtemp("s")
        if pos is not None:
            write(os.path.join(st, "t.jsonl.pos"), str(pos))
        with mock.patch.object(transcript, "parse", lambda *a, **k: calls.append(a[1:]) or real(*a, **k)), \
                mock.patch.object(mirror, "STATE", st), mock.patch.object(mirror.time, "sleep"):
            mirror.relay({"transcript_path": tp, "hook_event_name": event}, lambda *a: None, True, lambda *a: None)
        return calls

    def test_nothing_new_parses_nothing(self):
        c = U("go") + A(T("x"))
        self.assertEqual(self.parses(c, len(c)), [])

    def test_only_the_new_range_is_parsed(self):
        old = U("go") + A(T("x"))
        self.assertEqual(self.parses(old + A(T("y")), len(old)), [(len(old), len(old + A(T("y"))))])

    def test_peer_result_parses_only_the_tool_use_line(self):
        old = SEND("t1") + U("go")
        c = old + RES("t1", {"success": True, "msg_id": "x"})
        self.assertEqual(self.parses(c, len(old)), [(len(old), len(c)), (0, len(SEND("t1")))])

    def test_far_tool_use_and_uds_name_cost_two_lines(self):
        head = PEER_IN() + SEND("t1", to="uds:/run/user/1000/cc-socks/9.sock")
        old = head + "".join(U("filler " * 50) for _ in range(300))
        c = old + RES("t1", {"success": True, "msg_id": "x"})
        got = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            tp = os.path.join(mkdtemp("t"), "t.jsonl")
            write(tp, c)
            write(os.path.join(mirror.STATE, "t.jsonl.pos"), str(len(old)))
            mirror.relay({"transcript_path": tp, "hook_event_name": "PostToolUse"}, lambda *a: None, True, lambda d, n, t: got.append((d, n, t)))
        self.assertEqual(got, [("out", "beta", "hello")])
        calls = self.parses(c, len(old))
        self.assertEqual(calls[0], (len(old), len(c)))
        self.assertEqual(sum(b - a for a, b in calls[1:]), len(head) + len(SEND("t1", to="uds:/run/user/1000/cc-socks/9.sock")))  # the lines holding the id and the address, not the 300 fillers

    def relay_pos(self, c, pos, got=None):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, c)
        st = mkdtemp("s")
        write(os.path.join(st, "t.jsonl.pos"), str(pos))
        with mock.patch.object(mirror, "STATE", st):
            mirror.relay({"transcript_path": tp, "hook_event_name": "PostToolUse"}, lambda *a: None, True,
                         lambda d, n, t: got.append((d, n, t)) if got is not None else None)

    def test_empty_and_surrogate_needles_end(self):
        import signal
        signal.alarm(5)  # a loop would hang here
        self.addCleanup(signal.alarm, 0)
        d = (SEND("t1") + U("go")).encode()
        self.assertEqual(list(transcript.lines_before(d, len(d), "")), [])
        self.assertEqual(list(transcript.lines_before(d, len(d), "\ud800")), [])
        old = SEND("") + U("go")
        self.relay_pos(old + RES("", {"success": True, "msg_id": "x"}), len(old))
        self.relay_pos(U("a"), 0)
        self.relay_pos("", 0)  # empty transcript

    def test_id_substring_and_escaped_address(self):
        a = "uds:/run/user/1000/cc-socks/9.sock"
        old = PEER_IN() + SEND("t1", to=a) + SEND("t10", to="gamma") + U("go")
        got = []
        self.relay_pos(old + RES("t1", {"success": True, "msg_id": "x"}), len(old), got)
        self.assertEqual(got, [("out", "beta", "hello")])  # `"t1"` is not `"t10"`
        # pin: a \\uXXXX-escaped address is not found
        pi = PEER_IN().replace("cc-socks", "cc-s\\u006fcks")
        old = pi + SEND("t1", to=a) + U("go")
        got = []
        self.relay_pos(old + RES("t1", {"success": True, "msg_id": "x"}), len(old), got)
        self.assertEqual(got, [("out", "un'altra chat", "hello")])

    def test_post_tool_use_maps_the_file_instead_of_reading_it(self):
        old = U("go") + A(T("x"))
        c = old + A(T("y"))
        seen = []
        real = transcript.parse
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, c)
        st = mkdtemp("s")
        write(os.path.join(st, "t.jsonl.pos"), str(len(old)))
        with mock.patch.object(transcript, "parse", lambda d, *a: seen.append(type(d)) or real(d, *a)), \
                mock.patch.object(mirror, "read_more", side_effect=AssertionError), mock.patch.object(mirror, "STATE", st):
            mirror.relay({"transcript_path": tp, "hook_event_name": "PostToolUse"}, lambda *a: None, True, lambda *a: None)
        self.assertEqual(seen, [mirror.mmap.mmap])

    def test_first_run_parses_everything(self):
        self.assertEqual(self.parses(U("go") + A(T("x")), None), [(0, len(U("go") + A(T("x"))))])


class Hostile(unittest.TestCase):
    def test_deeply_nested_line_is_skipped(self):
        deep = "[" * 100000 + "]" * 100000 + "\n"
        self.assertEqual(transcript.parse((deep + A(T("a"))).encode())[0][1]["type"], "assistant")
        sent, _, _ = relay_run(U("go") + deep + A(T("F")))
        self.assertEqual(sent, [("F", True)])

    def test_huge_message_id_and_unhashable_ids_do_not_raise(self):
        tag = lambda m: U('<channel source="plugin:tgrouter:tgrouter" message_id="%s">x' % m, isMeta=True,
                          origin={"kind": "channel", "server": "plugin:tgrouter:tgrouter"})
        self.assertIsNone(S(tag("9" * 5000).encode()).reply_to)
        self.assertEqual(S(tag(2**53 - 1).encode()).reply_to, 2**53 - 1)
        self.assertIsNone(S(tag(2**53).encode()).reply_to)
        d = A({"type": "tool_use", "id": ["x"], "name": "SendMessage", "input": {}}) + RES("t1", {"success": True, "msg_id": "x"})
        self.assertEqual(transcript.peer_out(transcript.parse(d.encode()), 0), [])


class SurvivingMutants(unittest.TestCase):
    def test_entry_ending_at_pos_is_not_resent(self):
        sent, _, _ = relay_run(A(T("one")) + A(T("two")), pos=len(A(T("one"))), event="PostToolUse")
        self.assertEqual(sent, [("two", False)])

    def test_first_run_starts_at_last_prompt_for_copies_and_text(self):
        tp = os.path.join(mkdtemp("t"), "t.jsonl")
        write(tp, PEER_IN() + SEND("t1") + RES("t1", {"success": True, "msg_id": "x"}) + U("go") + A(T("done")))
        peers = []
        with mock.patch.object(mirror, "STATE", mkdtemp("s")), mock.patch.object(mirror.time, "sleep"):
            mirror.relay({"transcript_path": tp, "hook_event_name": "Stop"}, lambda *a: None, True, lambda *a: peers.append(a))
        self.assertEqual(peers, [])

    def test_leftovers_start_at_pos_not_zero(self):
        sent, _, _ = relay_run(A(T("old")) + A(T("left")) + U("go") + A(T("F")), pos=len(A(T("old"))), event="Stop")
        self.assertEqual(sent, [("left", False), ("F", True)])

    def test_texts_rules(self):
        tx = lambda d: transcript.texts(transcript.parse(d.encode()))
        en = "Let me check the file."
        msg = lambda i, *b: json.dumps({"type": "assistant", "message": {"id": i, "content": list(b)}}) + "\n"
        self.assertEqual(tx(A(T("sub"), isSidechain=True)), [])
        self.assertEqual(tx(A(T("  "), T("a"))), ["a"])
        self.assertEqual(tx(A(T("  a  "))), ["a"])
        self.assertEqual(tx(A(T(en), T("Fatto il controllo."))), [en, "Fatto il controllo."])

    def test_peer_out_skips_agent_recipients_and_strips(self):
        res = lambda: RES("t1", {"success": True, "msg_id": "x"})
        po = lambda d: transcript.peer_out(transcript.parse(d.encode()), 0)
        self.assertEqual(po(SEND("t1", recipient_kind="agent") + res()), [])
        self.assertEqual(po(SEND("t1", message="  hello  ") + res())[0][2], "hello")
        d = PEER_IN(name="old") + PEER_IN(name="new") + SEND("t1", to="uds:/run/user/1000/cc-socks/9.sock") + res()
        self.assertEqual(po(d)[0][1], "new")

    def test_blank_string_is_not_a_prompt(self):
        self.assertEqual(S((U("go") + A(T("x")) + U("  ")).encode()).last_prompt, len(U("go")))

    def test_peer_after_trailing_tool_use_is_mid_turn(self):
        self.assertFalse(S((U("typed") + A(T("x"), TU) + PEER_IN(body="b")).encode()).peer_started)


if __name__ == "__main__":
    unittest.main()
