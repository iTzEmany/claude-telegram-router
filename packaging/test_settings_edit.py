import json, os, subprocess, sys, tempfile, unittest

EDIT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "settings_edit.py")
CMD = "/repo/hooks/tgrouter-statusline.py"
PRE = {"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": CMD}]}
PERM = {"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": CMD, "timeout": 86400}]}

MIRROR = {"hooks": [{"type": "command", "command": CMD, "timeout": 15, "async": True}]}
M = {"Stop": [MIRROR], "PostToolUse": [MIRROR]}
ADDED = "added hooks=0 mirror=Stop,PostToolUse"


def edit(mode, settings):
    d = tempfile.mkdtemp()
    f = os.path.join(d, "settings.json")
    with open(f, "w") as fh:
        fh.write(json.dumps(settings))
    out = subprocess.run([sys.executable, "-I", EDIT, mode, f, CMD], capture_output=True, text=True).stdout.strip()
    with open(f) as fh:
        return out, json.load(fh)


class StatusLine(unittest.TestCase):
    def test_exact_command_only_is_ours(self):
        for sl in ({"type": "command", "command": "sh -c " + CMD}, {"command": CMD + " --x"}):
            self.assertEqual(edit("sl-check", {"statusLine": sl})[0], "foreign", sl)
            out, d = edit("sl-remove", {"statusLine": sl})
            self.assertEqual(d["statusLine"], sl)
            self.assertEqual(edit("sl-add", {"statusLine": sl})[1]["statusLine"], sl)
        self.assertEqual(edit("sl-check", {"statusLine": {"command": CMD}})[0], "have")

    def test_null_and_absent_are_free(self):
        for s in ({}, {"statusLine": None}):
            self.assertEqual(edit("sl-check", s)[0], "add")
            out, d = edit("sl-add", s)
            self.assertEqual((out, d["statusLine"]), ("added", {"type": "command", "command": CMD}))

    def test_moved_checkout_is_stale_and_replaced(self):
        old = {"type": "command", "command": "/gone/hooks/tgrouter-statusline.py"}
        self.assertEqual(edit("sl-check", {"statusLine": old})[0], "stale")
        out, d = edit("sl-add", {"statusLine": old})
        self.assertEqual((out, d["statusLine"]["command"]), ("replaced", CMD))
        # an existing file with our script name elsewhere is a live foreign install, not stale
        live = os.path.join(tempfile.mkdtemp(), "hooks", "tgrouter-statusline.py")
        os.makedirs(os.path.dirname(live))
        open(live, "w").close()
        self.assertEqual(edit("sl-check", {"statusLine": {"command": live}})[0], "foreign")


class Agents(unittest.TestCase):
    def test_add_check_remove_round_trip(self):
        self.assertEqual(edit("ag-check", {})[0], "add")
        out, d = edit("ag-add", {})
        self.assertEqual(out, "added hooks=1 mirror=Stop,PostToolUse")
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        mirror = {"hooks": [{"type": "command", "command": CMD, "timeout": 15, "async": True}]}
        self.assertEqual(d, {"hooks": {"SubagentStart": [entry], "SubagentStop": [entry], "PreToolUse": [PRE], "PermissionRequest": [PERM], "Stop": [mirror], "PostToolUse": [mirror]}})
        self.assertEqual(edit("ag-check", d)[0], "have")
        self.assertEqual(edit("ag-add", d)[1], d)  # idempotent
        out, d2 = edit("ag-remove", d)
        self.assertEqual((out, d2), ("removed", {"hooks": {}}))
        self.assertEqual(edit("ag-remove", d)[1], {"hooks": {}})  # hooks kept without the created flag

    def test_foreign_entries_stay(self):
        other = {"hooks": [{"type": "command", "command": "x"}]}
        out, d = edit("ag-add", {"hooks": {"SubagentStart": [other]}})
        self.assertEqual((out, len(d["hooks"]["SubagentStart"])), (ADDED, 2))
        self.assertEqual(edit("ag-remove", d)[1], {"hooks": {"SubagentStart": [other]}})

    def test_add_only_to_the_event_missing_ours(self):
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        out, d = edit("ag-add", {"hooks": {"SubagentStart": [entry]}})
        self.assertEqual(d, {"hooks": {"SubagentStart": [entry], "SubagentStop": [entry], "PreToolUse": [PRE], "PermissionRequest": [PERM], **M}})
        out, d = edit("ag-add", {"hooks": {"SubagentStop": [entry]}})
        self.assertEqual(d, {"hooks": {"SubagentStop": [entry], "SubagentStart": [entry], "PreToolUse": [PRE], "PermissionRequest": [PERM], **M}})

    def test_pretooluse_matcher_added_beside_foreign_and_removed_alone(self):
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        # the same command without the matcher (e.g. a hand-made entry) is not ours for PreToolUse
        out, d = edit("ag-add", {"hooks": {"SubagentStart": [entry], "SubagentStop": [entry], "PreToolUse": [entry]}})
        self.assertEqual((out, d["hooks"]["PreToolUse"]), (ADDED, [entry, PRE]))
        self.assertEqual(edit("ag-add", d)[1], d)  # idempotent
        self.assertEqual(edit("ag-remove", d)[1]["hooks"]["PreToolUse"], [entry])
        other = {"matcher": "Bash", "hooks": [{"type": "command", "command": "x"}]}
        out, d = edit("ag-add", {"hooks": {"PreToolUse": [other]}})
        self.assertEqual(edit("ag-remove", d)[1]["hooks"]["PreToolUse"], [other])

    def test_subagent_entries_with_matcher_still_recognised(self):
        for m in ({}, {"matcher": ""}, {"matcher": "*"}):
            e = {**m, "hooks": [{"type": "command", "command": CMD}]}
            out, d = edit("ag-add", {"hooks": {"SubagentStart": [e], "SubagentStop": [e], "PreToolUse": [PRE], "PermissionRequest": [PERM], **M}})
            self.assertEqual(d["hooks"]["SubagentStart"], [e])

    def test_pretooluse_null_or_non_list_never_fails_the_subagent_entries(self):
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        out, d = edit("ag-add", {"hooks": {"PreToolUse": None}})
        self.assertEqual((out, d["hooks"]["PreToolUse"]), (ADDED, [PRE]))
        out, d = edit("ag-add", {"hooks": {"PreToolUse": {}}})
        self.assertEqual((out, d["hooks"]["PreToolUse"], d["hooks"]["SubagentStart"]), (ADDED, {}, [entry]))
        self.assertEqual(edit("ag-check", d)[0], "have")
        self.assertEqual(edit("ag-remove", d)[1]["hooks"], {"PreToolUse": {}})

    def test_remove_takes_only_our_command_from_a_shared_entry(self):
        other = {"type": "command", "command": "x"}
        shared = {"matcher": "AskUserQuestion", "hooks": [other, {"type": "command", "command": CMD}]}
        self.assertEqual(edit("ag-check", {"hooks": {"PreToolUse": [shared]}})[0], "add")  # Subagent ones missing, PreToolUse have
        out, d = edit("ag-remove", {"hooks": {"PreToolUse": [shared]}})
        self.assertEqual((out, d["hooks"]["PreToolUse"]), ("removed", [{"matcher": "AskUserQuestion", "hooks": [other]}]))

    def test_permission_request_timeout_corrected_checked_and_shared(self):
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        base = {"SubagentStart": [entry], "SubagentStop": [entry], "PreToolUse": [PRE], **M}
        for old in ({}, {"timeout": 60}):  # same command, other timeout: not "have", corrected in place (no second entry)
            stale = {"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": CMD, **old}]}
            s = {"hooks": {**base, "PermissionRequest": [stale]}}
            self.assertEqual(edit("ag-check", s)[0], "add")
            out, d = edit("ag-add", s)
            self.assertEqual((out, d["hooks"]["PermissionRequest"]), ("added hooks=0", [PERM]))
            self.assertEqual(edit("ag-check", d)[0], "have")
        other = {"type": "command", "command": "x"}
        shared = {"matcher": "AskUserQuestion", "hooks": [other, PERM["hooks"][0]]}
        s = {"hooks": {**base, "PermissionRequest": [shared]}}
        self.assertEqual(edit("ag-check", s)[0], "have")
        self.assertEqual(edit("ag-remove", s)[1]["hooks"]["PermissionRequest"], [{"matcher": "AskUserQuestion", "hooks": [other]}])
        # a stale-timeout entry is still removed by ag-remove (command match)
        s = {"hooks": {"PermissionRequest": [{"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": CMD}]}]}}
        self.assertEqual(edit("ag-remove", s)[1], {"hooks": {}})

    def test_permission_request_non_list_left_alone(self):
        entry = {"hooks": [{"type": "command", "command": CMD}]}
        out, d = edit("ag-add", {"hooks": {"PermissionRequest": {"x": 1}}})
        self.assertEqual((out, d["hooks"]["PermissionRequest"], d["hooks"]["SubagentStart"]), (ADDED, {"x": 1}, [entry]))
        self.assertEqual(edit("ag-check", d)[0], "have")
        self.assertEqual(edit("ag-remove", d)[1]["hooks"], {"PermissionRequest": {"x": 1}})
        out, d = edit("ag-add", {"hooks": {"PermissionRequest": None}})
        self.assertEqual(d["hooks"]["PermissionRequest"], [PERM])

    def test_not_a_list_is_an_error_and_file_untouched(self):
        s = {"hooks": {"SubagentStart": {}}}
        self.assertEqual(edit("ag-check", s)[1], s)


class Mirror(unittest.TestCase):
    OURS = {"type": "command", "command": CMD, "timeout": 15, "async": True}
    OTHER = {"type": "command", "command": "x"}

    def test_fresh_settings_get_both_hooks_and_second_add_is_noop(self):
        out, d = edit("ag-add", {})
        self.assertEqual(out, "added hooks=1 mirror=Stop,PostToolUse")
        for ev in ("Stop", "PostToolUse"):
            self.assertEqual(d["hooks"][ev], [{"hooks": [self.OURS]}])
        self.assertEqual(edit("ag-add", d), ("added hooks=0", d))

    def test_existing_shared_entry_is_not_duplicated_or_modified(self):
        shared = [{"hooks": [self.OTHER, {"type": "command", "command": CMD, "timeout": 99}]}]
        out, d = edit("ag-add", {"hooks": {"Stop": shared, "PostToolUse": shared}})
        self.assertEqual((out, d["hooks"]["Stop"], d["hooks"]["PostToolUse"]), ("added hooks=0", shared, shared))

    def test_remove_takes_only_our_hook(self):
        e = [{"matcher": "Bash", "hooks": [self.OTHER, self.OURS]}]
        out, d = edit("ag-remove", {"hooks": {"Stop": e, "PostToolUse": [{"hooks": [self.OURS]}]}})
        self.assertEqual((out, d), ("removed", {"hooks": {"Stop": [{"matcher": "Bash", "hooks": [self.OTHER]}]}}))

    def test_remove_leaves_the_events_to_keep(self):
        s = {"hooks": {"Stop": [{"hooks": [self.OURS]}], "PostToolUse": [{"hooks": [self.OURS]}]}}
        f = os.path.join(tempfile.mkdtemp(), "settings.json")
        with open(f, "w") as fh:
            json.dump(s, fh)
        subprocess.run([sys.executable, "-I", EDIT, "ag-remove", f, CMD, "0", "Stop"], check=True, capture_output=True)
        with open(f) as fh:
            self.assertEqual(json.load(fh), {"hooks": {"Stop": s["hooks"]["Stop"]}})

    def test_other_spellings_of_our_command_count_as_present(self):
        for c in ("python3 " + CMD, 'python3 "%s"' % CMD):
            e = [{"hooks": [{"type": "command", "command": c}]}]
            out, d = edit("ag-add", {"hooks": {"Stop": e, "PostToolUse": e}})
            self.assertEqual((out, d["hooks"]["Stop"], d["hooks"]["PostToolUse"]), ("added hooks=0", e, e), c)
            self.assertEqual(edit("ag-remove", d)[1]["hooks"]["Stop"], e, c)  # removal stays strict

    def test_unparsable_command_is_not_ours(self):
        e = [{"hooks": [{"type": "command", "command": "echo '" + CMD}]}]
        self.assertEqual(len(edit("ag-add", {"hooks": {"Stop": e}})[1]["hooks"]["Stop"]), 2)

    def test_non_list_is_refused(self):
        for ev in ("Stop", "PostToolUse"):
            s = {"hooks": {ev: {}}}
            self.assertEqual(edit("ag-add", s), ("", s))


def raw_edit(mode, text, *extra):
    """Run settings_edit on literal file text; returns (stdout, exact file text after)."""
    f = os.path.join(tempfile.mkdtemp(), "settings.json")
    with open(f, "w") as fh:
        fh.write(text)
    out = subprocess.run([sys.executable, "-I", EDIT, mode, f, CMD, *extra], capture_output=True, text=True).stdout.strip()
    with open(f) as fh:
        return out, fh.read()


BEFORE = '{\n    "theme": "dark",\n    "n": 1e5,\n    "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "x"}]}]}\n}\n'


class Edges(unittest.TestCase):
    """Silent no-ops, flags, error text and file mode (Phase 22 mutation net)."""

    def run_raw(self, mode, text, *extra, chmod=None):
        f = os.path.join(tempfile.mkdtemp(), "settings.json")
        with open(f, "w") as fh:
            fh.write(text)
        if chmod:
            os.chmod(f, chmod)
        r = subprocess.run([sys.executable, "-I", EDIT, mode, f, CMD, *extra], capture_output=True, text=True)
        with open(f) as fh:
            return r, fh.read(), os.stat(f).st_mode & 0o7777

    ENTRY = {"hooks": [{"type": "command", "command": CMD}]}

    def test_ag_add_when_present_prints_and_leaves_bytes(self):
        t = json.dumps({"hooks": {"SubagentStart": [self.ENTRY], "SubagentStop": [self.ENTRY], "PreToolUse": [PRE], "PermissionRequest": [PERM], **M}}, indent=1)
        r, after, _ = self.run_raw("ag-add", t)
        self.assertEqual((r.stdout, after), ("added hooks=0\n", t))

    def test_ag_remove_hooks_created_flag(self):
        t = json.dumps({"hooks": {"SubagentStart": [self.ENTRY], "SubagentStop": [self.ENTRY]}})
        for flag, want in (("1", {}), ("0", {"hooks": {}})):
            r, after, _ = self.run_raw("ag-remove", t, flag)
            self.assertEqual((r.stdout, json.loads(after)), ("removed\n", want), flag)

    def test_remove_noop_without_ups_or_hooks(self):
        for t in ('{"a":1}', '{"hooks":{"Stop":[]}}'):
            r, after, _ = self.run_raw("remove", t, "1", "1", "1")
            self.assertEqual((r.stdout, after), ("", t))

    def test_remove_flags_and_result(self):
        t = json.dumps({"hooks": {"UserPromptSubmit": [self.ENTRY, {"x": 1}]}})
        _, after, _ = self.run_raw("remove", t, "1", "1", "1")
        self.assertEqual(json.loads(after), {"hooks": {"UserPromptSubmit": [{"x": 1}]}})
        t = json.dumps({"hooks": {"UserPromptSubmit": [self.ENTRY]}})
        for args, want in (
            (("1", "0", "0"), {"hooks": {"UserPromptSubmit": []}}),
            (("1", "1", "0"), {"hooks": {}}),
            (("1", "1", "1"), {}),
            (("0", "1", "1"), json.loads(t)),
        ):
            r, after, _ = self.run_raw("remove", t, *args)
            self.assertEqual((r.stdout, json.loads(after)), ("removed\n" if args[0] == "1" else "", want), args)

    def test_foreign_statusline_add_and_remove(self):
        t = '{"statusLine": {"command": "other"}}'
        self.assertEqual(self.run_raw("sl-add", t)[:2][0].stdout, "foreign\n")
        self.assertEqual(self.run_raw("sl-add", t)[1], t)
        r, after, _ = self.run_raw("sl-remove", t)
        self.assertEqual((r.stdout, after), ("", t))

    def test_sl_have_stale_and_falsy_edges(self):
        r, after, _ = self.run_raw("sl-add", json.dumps({"statusLine": {"command": CMD}}))
        self.assertEqual(r.stdout, "\n")
        stale = json.dumps({"statusLine": {"command": "/gone/hooks/tgrouter-statusline.py"}})
        r, after, _ = self.run_raw("sl-remove", stale)
        self.assertEqual((r.stdout, after), ("", stale))
        for v in ("{}", '""', "0"):
            self.assertEqual(self.run_raw("sl-check", '{"statusLine": %s}' % v)[0].stdout, "foreign\n", v)

    def test_ag_remove_with_only_stop_event(self):
        t = json.dumps({"hooks": {"SubagentStop": [self.ENTRY]}})
        r, after, _ = self.run_raw("ag-remove", t, "1")
        self.assertEqual((r.stdout, json.loads(after)), ("removed\n", {}))

    def test_stale_needs_absolute_path_without_space(self):
        for c in ("rel/hooks/tgrouter-statusline.py", "/a b/hooks/tgrouter-statusline.py"):
            r, _, _ = self.run_raw("sl-check", json.dumps({"statusLine": {"command": c}}))
            self.assertEqual(r.stdout, "foreign\n", c)

    def test_errors_exact_and_file_untouched(self):
        for mode, t, msg in (
            ("add", "[1]", ": top level is not an object"),
            ("add", '{"hooks": []}', ': "hooks" is not an object'),
            ("bogus", "{}", None),
            ("ADD", "{}", None),
            ("sl-bogus", "{}", None),
            ("ag-add", '{"hooks": {"SubagentStop": {}}}', ': "hooks.SubagentStop" is not a list'),
            ("ag-bogus", "{}", None),
        ):
            r, after, _ = self.run_raw(mode, t)
            self.assertEqual((r.returncode, r.stdout, after), (1, "", t))
            if msg is None:
                self.assertEqual(r.stderr, "error: bad mode " + mode + "\n")
            else:
                self.assertTrue(r.stderr.startswith("error: ") and r.stderr.endswith(msg + "\n"), r.stderr)

    def test_file_mode_preserved(self):
        for mode in ("add", "ag-add", "sl-add"):
            self.assertEqual(self.run_raw(mode, "{}", chmod=0o644)[2], 0o644, mode)


class Golden(unittest.TestCase):
    """Exact output bytes (Phase 17 net): 2-space re-indent, trailing newline kept, float literals verbatim."""

    def test_agents(self):
        out, after = raw_edit("ag-add", BEFORE)
        self.assertEqual(out, ADDED)
        self.assertEqual(after, """{
  "theme": "dark",
  "n": 1e5,
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "x"
          }
        ]
      },
      {
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py",
            "timeout": 15,
            "async": true
          }
        ]
      }
    ],
    "SubagentStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py"
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion",
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py"
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "matcher": "AskUserQuestion",
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py",
            "timeout": 86400
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py",
            "timeout": 15,
            "async": true
          }
        ]
      }
    ]
  }
}
""")
        out, back = raw_edit("ag-remove", after)
        self.assertEqual(out, "removed")
        self.assertEqual(json.loads(back), json.loads(BEFORE))
        self.assertTrue(back.endswith("}\n"))

    def test_statusline(self):
        out, after = raw_edit("sl-add", BEFORE.rstrip("\n"))
        self.assertEqual(out, "added")
        self.assertEqual(after, """{
  "theme": "dark",
  "n": 1e5,
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "x"
          }
        ]
      }
    ]
  },
  "statusLine": {
    "type": "command",
    "command": "/repo/hooks/tgrouter-statusline.py"
  }
}""")  # no trailing newline in, none out
        out, back = raw_edit("sl-remove", after)
        self.assertEqual((out, json.loads(back)), ("removed", json.loads(BEFORE)))

    def test_user_prompt_submit(self):
        out, after = raw_edit("add", '{}\n')
        self.assertEqual(out, "added ups=1 hooks=1")
        self.assertEqual(after, """{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "/repo/hooks/tgrouter-statusline.py"
          }
        ]
      }
    ]
  }
}
""")
        self.assertEqual(raw_edit("remove", after, "1", "1", "1"), ("removed", "{}\n"))

    def test_foreign_statusline_file_untouched_byte_for_byte(self):
        t = '{"statusLine":{"type":"command","command":"other"},\n "k":1.0}\n'
        self.assertEqual(raw_edit("sl-add", t), ("foreign", t))
        self.assertEqual(raw_edit("sl-remove", t), ("", t))


class HomeForms(unittest.TestCase):
    """Hooks written with $HOME/, ${HOME}/ or ~/ for the same file as COMMAND are ours."""

    def run_edit(self, mode, text, home, cmd):
        f = os.path.join(tempfile.mkdtemp(), "settings.json")
        with open(f, "w") as fh:
            fh.write(text)
        env = {"PATH": os.environ.get("PATH", ""), "HOME": home}
        out = subprocess.run([sys.executable, "-I", EDIT, mode, f, cmd], capture_output=True, text=True, env=env).stdout.strip()
        with open(f) as fh:
            return out, fh.read()

    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.cmd = self.home + "/.claude/hooks/telegram-mirror.py"

    def settings(self, spelling, perm_timeout=86400, perm=True):
        h = {"type": "command", "command": spelling}
        entry = {"hooks": [h]}
        ask = {"matcher": "AskUserQuestion", "hooks": [h]}
        hooks = {"SubagentStart": [entry], "SubagentStop": [entry], "PreToolUse": [ask], "Stop": [entry], "PostToolUse": [entry]}
        if perm:
            hooks["PermissionRequest"] = [{"matcher": "AskUserQuestion", "hooks": [{**h, "timeout": perm_timeout}]}]
        return {"hooks": hooks}

    def test_interpreter_and_quoted_home_are_present(self):
        for c in ("python3 ~/.claude/hooks/telegram-mirror.py", '"$HOME"/.claude/hooks/telegram-mirror.py'):
            e = [{"hooks": [{"type": "command", "command": c}]}]
            out, after = self.run_edit("ag-add", json.dumps({"hooks": {"Stop": e, "PostToolUse": e}}), self.home, self.cmd)
            self.assertEqual((json.loads(after)["hooks"]["Stop"], json.loads(after)["hooks"]["PostToolUse"]), (e, e), c)

    def test_home_form_is_not_duplicated(self):
        sp = "$HOME/.claude/hooks/telegram-mirror.py"
        text = json.dumps(self.settings(sp, perm=False), indent=2)
        self.assertEqual(self.run_edit("ag-check", text, self.home, self.cmd)[0], "add")
        out, after = self.run_edit("ag-add", text, self.home, self.cmd)
        self.assertEqual(out, "added hooks=0")
        d = json.loads(after)
        self.assertEqual(d["hooks"]["PermissionRequest"][0]["hooks"][0]["command"], self.cmd)
        for ev in ("SubagentStart", "SubagentStop", "PreToolUse"):
            self.assertEqual(len(d["hooks"][ev]), 1)
            self.assertEqual(d["hooks"][ev][0]["hooks"][0]["command"], sp)
        self.assertEqual(self.run_edit("ag-check", after, self.home, self.cmd)[0], "have")
        self.assertEqual(self.run_edit("ag-add", after, self.home, self.cmd)[1], after)

    def test_spellings_recognised(self):
        for sp in ("$HOME/.claude/hooks/telegram-mirror.py", "${HOME}/.claude/hooks/telegram-mirror.py",
                   "~/.claude/hooks/telegram-mirror.py", '"$HOME/.claude/hooks/telegram-mirror.py"',
                   '"${HOME}/.claude/hooks/telegram-mirror.py"'):
            text = json.dumps(self.settings(sp))
            self.assertEqual(self.run_edit("ag-check", text, self.home, self.cmd)[0], "have", sp)

    def test_wrong_timeout_corrected_in_place(self):
        sp = "$HOME/.claude/hooks/telegram-mirror.py"
        text = json.dumps(self.settings(sp, perm_timeout=60))
        self.assertEqual(self.run_edit("ag-check", text, self.home, self.cmd)[0], "add")
        out, after = self.run_edit("ag-add", text, self.home, self.cmd)
        perm = json.loads(after)["hooks"]["PermissionRequest"]
        self.assertEqual(perm, [{"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": sp, "timeout": 86400}]}])

    def test_remove_takes_out_home_form(self):
        sp = "$HOME/.claude/hooks/telegram-mirror.py"
        text = json.dumps(self.settings(sp))
        self.assertEqual(json.loads(self.run_edit("ag-remove", text, self.home, self.cmd)[1])["hooks"], {})
        ups = {"hooks": {"UserPromptSubmit": [{"hooks": [{"type": "command", "command": sp}]}]}}
        # remove takes ENTRY_ADDED UPS_CREATED HOOKS_CREATED
        f = os.path.join(tempfile.mkdtemp(), "settings.json")
        with open(f, "w") as fh:
            json.dump(ups, fh)
        r = subprocess.run([sys.executable, "-I", EDIT, "remove", f, self.cmd, "1", "1", "1"], capture_output=True, text=True, env={"HOME": self.home})
        self.assertEqual(r.stdout.strip(), "removed")
        with open(f) as fh:
            self.assertEqual(json.load(fh), {})

    def test_not_ours(self):
        for sp in ("/home/other/.claude/hooks/telegram-mirror.py", "$HOMEX/.claude/hooks/telegram-mirror.py",
                   "'$HOME/.claude/hooks/telegram-mirror.py'", '"~/.claude/hooks/telegram-mirror.py"',
                   "$HOME/.claude/hooks/other.py", 5, None):
            text = json.dumps(self.settings(sp))
            self.assertEqual(self.run_edit("ag-check", text, self.home, self.cmd)[0], "add", sp)
            out, after = self.run_edit("ag-remove", text, self.home, self.cmd)
            self.assertEqual(json.loads(after), json.loads(text), sp)


if __name__ == "__main__":
    unittest.main()
