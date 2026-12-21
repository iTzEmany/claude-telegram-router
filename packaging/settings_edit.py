"""Edits hooks.UserPromptSubmit in settings.json (used by install.sh / uninstall.sh via lib.sh).

usage: settings_edit.py check|add|remove FILE COMMAND [ENTRY_ADDED UPS_CREATED HOOKS_CREATED]
       settings_edit.py ag-check|ag-add|ag-remove FILE COMMAND [HOOKS_CREATED]   (hooks.SubagentStart / SubagentStop, R-93, the Stop and PostToolUse mirror hooks, PreToolUse and PermissionRequest with matcher AskUserQuestion;
the PermissionRequest hook carries "timeout": 86400, a same-command entry with another timeout is corrected by ag-add and counted missing by ag-check)
The Stop and PostToolUse hooks carry "timeout": 15, "async": true; an entry already running COMMAND (also as the last word, e.g. "python3 COMMAND") counts as present whatever its keys.
ag-check prints "have" (all events carry COMMAND)|"add"; ag-add adds the missing ones and prints "added hooks=<0|1>[ mirror=<Stop,PostToolUse added>]"; ag-remove
[HOOKS_CREATED [KEEP_EVENT...]] drops COMMAND from all events but KEEP_EVENTs (an event left empty goes; "hooks" too when HOOKS_CREATED=1) and prints "removed".
       settings_edit.py sl-check|sl-add|sl-remove FILE COMMAND   (the top-level "statusLine", COMMAND = our script)
sl-check prints "have" (ours)|"stale" (ours at a path that no longer exists: sl-add replaces it)|"foreign" (someone else's statusLine: never overwritten)|"add"; sl-add prints "added"
or "foreign"; sl-remove removes the entry only when its command is exactly COMMAND.
check prints "have"|"add"; add prints "added ups=<0|1> hooks=<0|1>" (what this edit created); remove undoes an add.
Hook commands written with the home as $HOME/, ${HOME}/ (also in double quotes) or ~/ count as COMMAND; they keep their spelling.
Any problem: one "error: ..." line on stderr, exit 1, file untouched. Float literals (1e5) are kept verbatim.
"""
import json
import os
import re
import shlex
import sys
import tempfile

TOKEN = "@@RAW%d@@" % os.getpid()


class Raw:
    def __init__(self, text):
        self.text = text


def fail(msg):
    print("error: " + msg, file=sys.stderr)
    sys.exit(1)


def dump(d):
    out = json.dumps(d, indent=2, ensure_ascii=False, default=lambda o: TOKEN + o.text + TOKEN)
    return re.sub('"' + TOKEN + "(.*?)" + TOKEN + '"', r"\1", out)


def write(target, text):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".settings.")
    try:
        os.fchmod(fd, os.stat(target).st_mode & 0o7777)
        with os.fdopen(fd, "w", encoding="utf-8") as t:
            t.write(text)
            t.flush()
            os.fsync(t.fileno())
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


MIRROR_EVENTS = ("Stop", "PostToolUse")
AGENT_EVENTS = ("SubagentStart", "SubagentStop", "PreToolUse", "PermissionRequest", *MIRROR_EVENTS)  # PreToolUse, PermissionRequest: matcher AskUserQuestion
ASK_MATCHER = "AskUserQuestion"
ASK_EVENTS = {"PreToolUse": {}, "PermissionRequest": {"timeout": 86400}}  # best-effort events -> extra keys of our hook (the dialog may wait for hours)


def hook_for(ev, cmd):
    extra = {"timeout": 15, "async": True} if ev in MIRROR_EVENTS else ASK_EVENTS.get(ev, {})
    return {"type": "command", "command": cmd, **extra}


def entry_for(ev, cmd):
    e = {"hooks": [hook_for(ev, cmd)]}
    return {"matcher": ASK_MATCHER, **e} if ev in ASK_EVENTS else e


def is_cmd(c, cmd):
    """True when hook command c is cmd, also with the home written $HOME/, ${HOME}/ or ~/ (~ is not expanded inside double quotes)."""
    if not isinstance(c, str):
        return False
    q = len(c) > 1 and c[0] == c[-1] == '"'
    c = c[1:-1] if q else c
    pre = next((p for p in ("$HOME/", "${HOME}/") + (() if q else ("~/",)) if c.startswith(p)), None)
    return c == cmd or (pre is not None and os.path.expanduser("~") + "/" + c[len(pre):] == cmd)


def runs_cmd(c, cmd):
    """is_cmd, or c's last shell word is cmd (python3 ~/...): the hook would run twice if added again."""
    if is_cmd(c, cmd):
        return True
    try:
        words = shlex.split(c) if isinstance(c, str) else []
    except ValueError:
        return False
    return bool(words) and is_cmd(words[-1], cmd)


def has_cmd(entries, cmd, matcher=None, extra=None, match=is_cmd):
    return any(
        isinstance(e, dict) and (matcher is None or e.get("matcher") == matcher) and isinstance(e.get("hooks"), list)
        and any(isinstance(h, dict) and match(h.get("command"), cmd) and all(h.get(k) == v for k, v in (extra or {}).items()) for h in e["hooks"])
        for e in entries or []
    )


def same_entry(e, want, cmd):
    """e is want, apart from how the home is written in the command."""
    hs = e.get("hooks") if isinstance(e, dict) else None
    if isinstance(hs, list):
        e = {**e, "hooks": [{**h, "command": cmd} if isinstance(h, dict) and is_cmd(h.get("command"), cmd) else h for h in hs]}
    return e == want


def hook_edit(mode, d, cmd, f):
    """check|add|remove on UserPromptSubmit, ag-* on both agent events. Returns (write?, stdout line or None)."""
    ag = mode.startswith("ag-")
    op = mode[3:] if ag else mode
    events = AGENT_EVENTS if ag else ("UserPromptSubmit",)
    hooks = d.get("hooks")
    for ev in events:
        if hooks is not None and ev in hooks and not isinstance(hooks[ev], list) and ev not in ASK_EVENTS:
            fail(f + f': "hooks.{ev}" is not a list')
    # PreToolUse / PermissionRequest are best effort: null counts as empty, any other non-list is left alone (never fails the Subagent entries)
    skip = {ev for ev in ASK_EVENTS if hooks is not None and hooks.get(ev) is not None and not isinstance(hooks[ev], list)}
    missing = [ev for ev in events if ev not in skip and not has_cmd((hooks or {}).get(ev), cmd, ASK_MATCHER if ev in ASK_EVENTS else None, ASK_EVENTS.get(ev),
                                                       runs_cmd if ev in MIRROR_EVENTS else is_cmd)]
    if op == "check":
        return False, "add" if missing else "have"
    if op == "add":
        if not ag and not missing:
            return False, None
        ups = int((hooks or {}).get(events[0]) is None)
        msg = f"added hooks={int(hooks is None)}" if ag else f"added ups={ups} hooks={int(hooks is None)}"
        fixed = False
        for ev in missing:  # our command already there with another timeout: correct it instead of adding a second one
            for e in (hooks or {}).get(ev) or []:
                for h in e.get("hooks", []) if isinstance(e, dict) and e.get("matcher") == ASK_MATCHER and isinstance(e.get("hooks"), list) else []:
                    if ev in ASK_EVENTS and isinstance(h, dict) and is_cmd(h.get("command"), cmd):
                        h.update(ASK_EVENTS[ev])
                        fixed = True
        missing = [ev for ev in missing if not has_cmd((hooks or {}).get(ev), cmd, ASK_MATCHER if ev in ASK_EVENTS else None, ASK_EVENTS.get(ev))]
        mirror = ",".join(ev for ev in missing if ev in MIRROR_EVENTS)  # install.sh records it: uninstall may have to keep the others
        msg += f" mirror={mirror}" if mirror else ""
        for ev in missing:
            if d.setdefault("hooks", {}).get(ev) is None:
                d["hooks"][ev] = []
            d["hooks"][ev].append(entry_for(ev, cmd))
        return bool(missing) or fixed, msg
    if op != "remove":
        fail("bad mode " + mode)
    # ag-remove has no ours/ups flags: it always drops empty events
    ours, ups_created, hooks_created = (True, True, sys.argv[4:5] == ["1"]) if ag else (a == "1" for a in sys.argv[4:7])
    if not ours or (not ag and (hooks or {}).get(events[0]) is None):
        return False, None
    is_ours = lambda h: isinstance(h, dict) and is_cmd(h.get("command"), cmd)
    keep_events = sys.argv[5:] if ag else []
    for ev in events:
        if ev not in keep_events and hooks and isinstance(hooks.get(ev), list):
            if ev in ASK_EVENTS or ev in MIRROR_EVENTS:  # our command may share an entry with another hook: take out only ours
                keep = []
                for e in hooks[ev]:
                    if isinstance(e, dict) and (ev in MIRROR_EVENTS or e.get("matcher") == ASK_MATCHER) and isinstance(e.get("hooks"), list) and any(map(is_ours, e["hooks"])):
                        e = {**e, "hooks": [h for h in e["hooks"] if not is_ours(h)]}
                        if not e["hooks"]:
                            continue
                    keep.append(e)
                hooks[ev][:] = keep
            else:
                hooks[ev][:] = [e for e in hooks[ev] if not same_entry(e, entry_for(ev, cmd), cmd)]
            if ups_created and not hooks[ev]:
                del hooks[ev]
    if hooks_created and hooks == {}:
        del d["hooks"]
    return True, "removed"


def statusline(mode, d, cmd):
    sl = d.get("statusLine")
    ours = isinstance(sl, dict) and sl.get("command") == cmd
    old = sl.get("command") if isinstance(sl, dict) else None
    # a checkout that moved leaves our script name at a path that no longer exists: ours, stale
    stale = isinstance(old, str) and old.startswith("/") and " " not in old and old.endswith("/hooks/tgrouter-statusline.py") and not os.path.exists(old)
    state = "have" if ours else "stale" if stale else "foreign" if sl is not None else "add"
    if mode == "sl-check":
        return False, state
    if mode == "sl-add" and state not in ("add", "stale"):
        return False, state if state == "foreign" else ""
    if mode == "sl-remove" and not ours:
        return False, None
    if mode == "sl-add":
        d["statusLine"] = {"type": "command", "command": cmd}
    elif mode == "sl-remove":
        del d["statusLine"]
    else:
        fail("bad mode " + mode)
    return True, ("replaced" if state == "stale" else "added") if mode == "sl-add" else "removed"


def main():
    mode, f, cmd = sys.argv[1:4]
    target = os.path.realpath(f)
    with open(target, encoding="utf-8") as fh:
        raw = fh.read()
    try:
        d = json.loads(raw, parse_float=Raw)
    except ValueError:
        fail(f + " is not valid JSON")
    if not isinstance(d, dict):
        fail(f + ": top level is not an object")
    if "hooks" in d and not isinstance(d["hooks"], dict):
        fail(f + ': "hooks" is not an object')
    changed, msg = statusline(mode, d, cmd) if mode.startswith("sl-") else hook_edit(mode, d, cmd, f)
    if changed:
        write(target, dump(d) + ("\n" if raw.endswith("\n") else ""))
    if msg is not None:
        print(msg)


try:
    main()
except SystemExit:
    raise
except Exception as e:  # one line, never a traceback
    fail(f"{type(e).__name__}: {e}")
