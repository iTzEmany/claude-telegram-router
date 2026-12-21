import importlib.machinery, importlib.util, io, json, os, shutil, socket, subprocess, sys, tempfile, threading, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "tgrouter-statusline.py")
_loader = importlib.machinery.SourceFileLoader("statusline", SCRIPT)
sl = importlib.util.module_from_spec(importlib.util.spec_from_loader("statusline", _loader))
_loader.exec_module(sl)

_dirs = []
me = os.getppid()  # the statusline starts its ancestor walk here


def mkdtemp(prefix="sl", **kw):
    d = tempfile.mkdtemp(prefix=prefix, **kw)
    _dirs.append(d)
    return d


def tearDownModule():
    for d in _dirs:
        shutil.rmtree(d, ignore_errors=True)


def fake_proc(tree):
    d = mkdtemp("proc")
    for pid, (ppid, cmd) in tree.items():
        os.makedirs(f"{d}/{pid}")
        with open(f"{d}/{pid}/cmdline", "wb") as f:
            f.write(cmd.replace(" ", "\0").encode())
        with open(f"{d}/{pid}/stat", "w") as f:
            f.write(f"{pid} (x) S {ppid} 0 0")
    return d


def asst(i, inp, cw, cr, out, **extra):
    u = {"input_tokens": inp, "cache_creation_input_tokens": cw, "cache_read_input_tokens": cr, "output_tokens": out}
    return {"type": "assistant", "message": {"id": i, "usage": u, "content": []}, **extra}


def lines(*entries):
    return "".join(json.dumps(e) + "\n" for e in entries)


def put(path, text, mode="w"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode) as f:
        f.write(text)


def status(cost=2.15, pct=37, tp=None, win=1000000):
    return json.dumps({"transcript_path": tp, "cost": {"total_cost_usd": cost},
                       "context_window": {"used_percentage": pct, "context_window_size": win}})


class Format(unittest.TestCase):
    def line(self, raw, tp_tokens=None):
        env = {"XDG_RUNTIME_DIR": mkdtemp()}
        out = io.StringIO()
        sl.run(raw, env, fake_proc({}), out)
        return out.getvalue()

    # Shared with the router's formatter (TS side implements the same rule): half-up everywhere.
    TOKENS = [(0, "0"), (999, "999"), (1234, "1.2k"), (999_949, "999.9k"), (999_950, "1.0M"), (4_100_000, "4.1M")]
    PCT = [(38.5, "39"), (36.5, "37"), (37.4, "37"), (0, "0"), (100, "100")]
    COST = [(0.005, "$0.01"), (0, "$0.00"), (2.15, "$2.15"), (0.004, "$0.00"), (123456.789, "$123456.79")]

    def test_fixtures(self):
        for n, want in self.TOKENS:
            self.assertEqual(sl.compact(n), want, n)
        for c, want in self.COST:
            self.assertEqual(sl.usd(c), want, c)
        for x, want in self.PCT:
            self.assertEqual(self.line(status(pct=x)).split("contesto ")[1], want + "%\n", x)

    def test_absurd_values(self):
        for bad in (float("inf"), float("nan"), True, "9", None, [1], 1e400):
            out = self.line(json.dumps({"cost": {"total_cost_usd": bad}, "context_window": {"used_percentage": bad}}).replace("Infinity", "1e999").replace("NaN", "null"))
            self.assertRegex(out, r"^\$(0\.00|999999\.99|1\.00)( · 0 token)( · contesto \d+%)?\n$", repr(bad))
        self.assertEqual(self.line(status(1e30, 500)), "$999999.99 · 0 token · contesto 100%\n")
        self.assertEqual(self.line(status(-5, -5)), "$0.00 · 0 token · contesto 0%\n")

    def test_lines(self):
        self.assertEqual(self.line(status()), "$2.15 · 0 token · contesto 37%\n")
        self.assertEqual(self.line(status(0, None)), "$0.00 · 0 token\n")
        self.assertEqual(self.line(json.dumps({})), "$0.00 · 0 token\n")

    def test_garbage_is_one_empty_line(self):
        for raw in ("", "not json", "[1]", "\x00"):
            self.assertEqual(self.line(raw), "\n")


class Tokens(unittest.TestCase):
    def setUp(self):
        self.env = {"XDG_RUNTIME_DIR": mkdtemp()}
        self.main = os.path.join(mkdtemp(), "sess.jsonl")

    def test_main_plus_subagents_dedup_ids(self):
        put(self.main, lines(asst("a", 1, 2, 3, 4), asst("a", 1, 2, 3, 40), asst("b", 10, 0, 0, 1), {"type": "user"}))
        sub = self.main[:-6] + "/subagents"
        put(sub + "/agent-1.jsonl", lines(asst("s1", 100, 0, 0, 5), asst("s1", 100, 0, 0, 5)))
        put(sub + "/agent-2.jsonl", lines(asst("s2", 0, 0, 1000, 0)) + "not json\n")
        self.assertEqual(sl.total_tokens(self.main, self.env), (1 + 2 + 3 + 40) + 11 + 105 + 1000)

    def test_incremental_reads_only_appended_bytes(self):
        reads = []
        real = sl.read_new
        sl.read_new = lambda *a: reads.append(real(*a)) or reads[-1]
        self.addCleanup(setattr, sl, "read_new", real)
        first = lines(asst("a", 1, 0, 0, 1))
        put(self.main, first)
        self.assertEqual(sl.total_tokens(self.main, self.env), 2)
        second = lines(asst("b", 5, 0, 0, 5))
        put(self.main, second + '{"type":"assistant"', "a")  # last line incomplete
        self.assertEqual(sl.total_tokens(self.main, self.env), 12)
        rest = ',"message":{"id":"c","usage":{"input_tokens":100}}}\n'
        put(self.main, rest, "a")
        self.assertEqual(sl.total_tokens(self.main, self.env), 112)
        self.assertEqual(reads, [len(first), len(second), len('{"type":"assistant"' + rest)])

    def test_same_inode_rewritten_in_place_rescans(self):
        put(self.main, lines(asst("a", 50, 0, 0, 50)))
        self.assertEqual(sl.total_tokens(self.main, self.env), 100)
        put(self.main, lines(asst("b", 7, 0, 0, 7)))  # same length, same inode
        self.assertEqual(sl.total_tokens(self.main, self.env), 14)

    def test_read_budget_converges_over_runs(self):
        put(self.main, lines(*(asst(f"m{i}", 1, 0, 0, 0) for i in range(10))))
        size = os.path.getsize(self.main)
        self.addCleanup(setattr, sl, "MAX_READ", sl.MAX_READ)
        sl.MAX_READ = size // 3
        seen = [sl.total_tokens(self.main, self.env) for _ in range(5)]
        self.assertEqual(seen[-1], 10)
        self.assertEqual(seen, sorted(seen))
        self.assertLess(seen[0], 10)

    def test_partial_line_completes_later(self):
        e = json.dumps(asst("a", 3, 0, 0, 4))
        put(self.main, e[:20])
        self.assertEqual(sl.total_tokens(self.main, self.env), 0)
        put(self.main, e[20:] + "\n", "a")
        self.assertEqual(sl.total_tokens(self.main, self.env), 7)

    def test_ids_deduped_across_files_and_idless_lines_count_each(self):
        put(self.main, lines(asst("a", 1, 0, 0, 0)))
        put(self.main[:-6] + "/subagents/agent-1.jsonl", lines(asst("a", 1, 0, 0, 0)))
        self.assertEqual(sl.total_tokens(self.main, self.env), 1)
        idless = asst(None, 2, 0, 0, 0)
        del idless["message"]["id"]
        put(self.main, lines(idless, idless), "a")
        self.assertEqual(sl.total_tokens(self.main, self.env), 5)

    def test_only_assistant_non_meta_with_usage_counts(self):
        u = {"input_tokens": 9}
        put(self.main, lines({"type": "user", "message": {"id": "u", "usage": u}},
                             asst("m", 9, 0, 0, 0, isMeta=True), {"type": "assistant", "message": {"id": "n"}},
                             {"type": "assistant", "message": {"id": "z", "usage": "x"}}, [1], asst("ok", 1, 0, 0, 0)))
        self.assertEqual(sl.total_tokens(self.main, self.env), 1)

    def test_wrong_shaped_cache_is_discarded_not_zeroing(self):
        put(self.main, lines(asst("a", 5, 0, 0, 5)))
        _, path = sl.cache_file(self.env, self.main)
        good = {"base": 0, "recent": {"a": 10}, "files": {self.main: {"ino": 1, "off": 3, "fp": ""}}}
        bad = [[], "x", {}, {**good, "recent": []}, {**good, "base": -1}, {**good, "base": 1e300}, {**good, "base": True},
               {**good, "recent": {"a": 1.5}}, {**good, "files": {self.main: {"ino": 1, "off": -4, "fp": ""}}},
               {**good, "files": {self.main: {"ino": 1, "fp": ""}}}, {**good, "files": []}]
        for c in bad:
            put(path, json.dumps(c))
            self.assertEqual(sl.total_tokens(self.main, self.env), 10, c)
        put(path, "{not json")
        self.assertEqual(sl.total_tokens(self.main, self.env), 10)

    def test_unwritable_cache_dir_still_counts(self):
        put(self.main, lines(asst("a", 5, 0, 0, 5)))
        f = os.path.join(mkdtemp(), "file")
        put(f, "")
        self.assertEqual(sl.total_tokens(self.main, {"XDG_RUNTIME_DIR": f}), 10)  # makedirs fails under a file
        d, _ = sl.cache_file(self.env, self.main)
        os.chmod(d, 0o500)
        self.addCleanup(os.chmod, d, 0o700)
        self.assertEqual(sl.total_tokens(self.main, self.env), 10)  # save fails silently (a no-op as root)

    def test_internal_error_prints_without_tokens_and_sends_nothing(self):
        d, got, t = Stats.serve(self)
        tp = os.path.join(mkdtemp(), "s.jsonl")
        put(tp, lines(asst("a", 1, 0, 0, 0)))
        real = sl.total_tokens
        sl.total_tokens = lambda *a: 1 / 0
        self.addCleanup(setattr, sl, "total_tokens", real)
        out = io.StringIO()
        sl.run(status(1, 50, tp), {"XDG_RUNTIME_DIR": d}, fake_proc({me: (1, "claude plugin:tgrouter@inline")}), out)
        t.join()
        self.assertEqual((out.getvalue(), got), ("$1.00 · contesto 50%\n", []))

    def test_tmp_files_cleaned_when_old(self):
        put(self.main, lines(asst("a", 1, 0, 0, 0)))
        sl.total_tokens(self.main, self.env)
        d, _ = sl.cache_file(self.env, self.main)
        old, fresh = os.path.join(d, "x.json.1.tmp"), os.path.join(d, "y.json.2.tmp")
        put(old, "")
        put(fresh, "")
        os.utime(old, (time.time() - 120,) * 2)
        put(self.main, lines(asst("b", 1, 0, 0, 0)), "a")
        sl.total_tokens(self.main, self.env)
        self.assertEqual((os.path.exists(old), os.path.exists(fresh)), (False, True))

    def test_truncation_rescans(self):
        put(self.main, lines(asst("a", 50, 0, 0, 50), asst("b", 50, 0, 0, 50)))
        self.assertEqual(sl.total_tokens(self.main, self.env), 200)
        put(self.main, lines(asst("z", 1, 0, 0, 1)))  # same inode, shorter
        self.assertEqual(sl.total_tokens(self.main, self.env), 2)

    def test_bounded_recent_folds_into_base(self):
        n = sl.RECENT + 20
        put(self.main, lines(*(asst(f"m{i}", 1, 0, 0, 0) for i in range(n))))
        self.assertEqual(sl.total_tokens(self.main, self.env), n)
        d, path = sl.cache_file(self.env, self.main)
        with open(path) as f:
            c = json.load(f)
        self.assertEqual((len(c["recent"]), c["base"]), (sl.RECENT, 20))
        self.assertEqual(oct(os.stat(d).st_mode & 0o777), "0o700")
        self.assertEqual(oct(os.stat(path).st_mode & 0o777), "0o600")

    def test_cache_dir_is_pruned(self):
        for i in range(sl.MAX_CACHES + 5):
            p = os.path.join(os.path.dirname(self.main), f"x{i}.jsonl")
            put(p, lines(asst("a", 1, 0, 0, 0)))
            sl.total_tokens(p, self.env)
            _, cf = sl.cache_file(self.env, p)
            os.utime(cf, (1_000_000 + i,) * 2)
        d, _ = sl.cache_file(self.env, self.main)
        left = set(os.listdir(d))
        self.assertEqual(len(left), sl.MAX_CACHES)
        oldest = os.path.basename(sl.cache_file(self.env, os.path.join(os.path.dirname(self.main), "x0.jsonl"))[1])
        newest = os.path.basename(sl.cache_file(self.env, os.path.join(os.path.dirname(self.main), f"x{sl.MAX_CACHES + 4}.jsonl"))[1])
        self.assertEqual((oldest in left, newest in left), (False, True))


class Stats(unittest.TestCase):
    def serve(self):
        d = mkdtemp("s", dir="/tmp")
        path = os.path.join(d, "telegram-router.sock")
        srv = socket.socket(socket.AF_UNIX)
        srv.bind(path)
        srv.listen(5)
        got = []

        def loop():
            srv.settimeout(0.5)
            try:
                c, _ = srv.accept()
                with c:
                    c.settimeout(0.5)
                    got.append(c.makefile("rb").readline())
            except OSError:
                pass

        t = threading.Thread(target=loop)
        t.start()
        self.addCleanup(srv.close)
        return d, got, t

    def go(self, proc, tmp):
        d, got, t = self.serve()
        tp = os.path.join(tmp, "s.jsonl")
        put(tp, lines(asst("a", 10, 20, 30, 40)))
        out = io.StringIO()
        sl.run(status(1.5, 37.5, tp), {"XDG_RUNTIME_DIR": d}, proc, out)
        t.join()
        return out.getvalue(), got

    def test_sent_only_in_ours_chats_with_exact_keys(self):
        tmp = mkdtemp()
        out, got = self.go(fake_proc({me: (5, "bash"), 5: (1, "claude plugin:tgrouter@inline")}), tmp)
        self.assertEqual(out, "$1.50 · 100 token · contesto 38%\n")
        self.assertEqual(json.loads(got[0]), {"type": "stats", "v": 1, "claudePid": 5, "costUsd": 1.5, "tokens": 100,
                                              "contextPct": 37.5, "windowSize": 1000000})

    def test_sends_model_id_when_present(self):
        d, got, t = self.serve()
        proc = fake_proc({me: (5, "bash"), 5: (1, "claude plugin:tgrouter@inline")})
        raw = json.dumps({"model": {"id": "claude-sonnet-4-5", "display_name": "Sonnet"}})
        sl.run(raw, {"XDG_RUNTIME_DIR": d}, proc, io.StringIO())
        t.join()
        self.assertEqual(json.loads(got[0])["model"], "claude-sonnet-4-5")

    def test_sends_session_id_when_present(self):
        d, got, t = self.serve()
        proc = fake_proc({me: (5, "bash"), 5: (1, "claude plugin:tgrouter@inline")})
        sl.run(json.dumps({"session_id": "abc-1"}), {"XDG_RUNTIME_DIR": d}, proc, io.StringIO())
        t.join()
        self.assertEqual(json.loads(got[0])["sessionId"], "abc-1")

    def test_line_ends_with_newline_and_null_pct_stays_null(self):
        d, got, t = self.serve()
        out = io.StringIO()
        proc = fake_proc({me: (5, "bash"), 5: (1, "claude plugin:tgrouter@inline")})
        sl.run(status(0, None, None, None), {"XDG_RUNTIME_DIR": d}, proc, out)
        t.join()
        self.assertTrue(got[0].endswith(b"\n"))
        m = json.loads(got[0])
        self.assertEqual((m["contextPct"], m["windowSize"], m["tokens"], m["costUsd"]), (None, None, 0, 0))

    def test_stuck_router_bounded_by_timeout(self):
        d = mkdtemp("s", dir="/tmp")
        path = os.path.join(d, "telegram-router.sock")
        srv = socket.socket(socket.AF_UNIX)
        srv.bind(path)
        srv.listen(0)  # accepts nothing: fill the backlog so connect() blocks
        self.addCleanup(srv.close)
        fillers = []
        for _ in range(5):
            c = socket.socket(socket.AF_UNIX)
            c.setblocking(False)
            try:
                c.connect(path)
            except OSError:
                pass
            fillers.append(c)
        self.addCleanup(lambda: [c.close() for c in fillers])
        proc = fake_proc({me: (1, "claude plugin:tgrouter@inline")})
        t0 = time.time()
        sl.run(status(), {"XDG_RUNTIME_DIR": d}, proc, io.StringIO())
        self.assertLess(time.time() - t0, 1)

    def test_not_sent_official_or_plain(self):
        tmp = mkdtemp()
        for cmd in ("claude plugin:telegram@claude-plugins-official", "claude"):
            out, got = self.go(fake_proc({me: (5, "bash"), 5: (1, cmd)}), tmp)
            self.assertEqual((out.startswith("$1.50"), got), (True, []), cmd)

    def test_no_router_or_stuck_router_still_prints_fast(self):
        proc = fake_proc({me: (1, "claude plugin:tgrouter@inline")})
        out = io.StringIO()
        t0 = time.time()
        sl.run(status(), {"XDG_RUNTIME_DIR": mkdtemp()}, proc, out)  # no socket at all
        self.assertTrue(out.getvalue().startswith("$2.15"))
        d, _, t = self.serve()  # listening, never reads: the stats line is tiny, so just must not hang
        sl.run(status(), {"XDG_RUNTIME_DIR": d}, proc, io.StringIO())
        t.join()
        self.assertLess(time.time() - t0, 1.5)


class Process(unittest.TestCase):
    def run_script(self, stdin):
        env = {"XDG_RUNTIME_DIR": mkdtemp(), "PATH": os.environ.get("PATH", "")}
        return subprocess.run([sys.executable, "-I", SCRIPT], input=stdin.encode(), capture_output=True, env=env, timeout=10)

    def test_garbage_stdin_exits_zero_silently(self):
        for raw in ("garbage", "", "\xff", '{"transcript_path": 5, "cost": []}'):
            r = self.run_script(raw)
            self.assertEqual((r.returncode, b"Traceback" in r.stderr), (0, False), raw)
            self.assertEqual(r.stdout.count(b"\n"), 1)

    def test_real_run_prints_one_line(self):
        r = self.run_script(status())
        self.assertEqual(r.stdout, "$2.15 · 0 token · contesto 37%\n".encode())


if __name__ == "__main__":
    unittest.main()
