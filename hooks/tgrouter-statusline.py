#!/usr/bin/python3 -I
"""Claude Code statusLine command: prints «$2.15 · 4.1M token · contesto 37%» in every chat (D-107) and, in
tgrouter chats only, sends one `stats` NDJSON line to the router socket (fire and forget, no token involved).
Cumulative tokens (D-101) come from the main transcript plus `<transcript minus .jsonl>/subagents/*.jsonl`
(K-09: the status line totals are last-call only), each API call counted once, read incrementally through a
small cache under $XDG_RUNTIME_DIR/tgrouter-stats/. Self-contained: with `-I` there is no sys.path[0] to import from.
Never raises, never prints a traceback."""
import glob, hashlib, json, os, socket, sys, time
from decimal import ROUND_HALF_UP, Decimal

OURS = b"plugin:tgrouter@inline"
OFFICIAL = b"plugin:telegram@claude-plugins-official"
RECENT = 2000  # message ids kept per session (all transcripts); older ones are folded into `base`
MAX_READ = 8 * 1024 * 1024  # new transcript bytes read per run (the status line is cancelled when slow)
MAX_CACHES = 100
SEND_TIMEOUT = 0.3


def find_mode(pid=None, proc="/proc"):
    """Nearest ancestor carrying a marker: ("official", pid), ("ours", pid) or None (as telegram-mirror.py)."""
    pid = os.getppid() if pid is None else pid
    while pid > 1:
        try:
            with open(f"{proc}/{pid}/cmdline", "rb") as f:
                cmd = f.read()
            args = {
                x.strip()
                for a in cmd.split(b"\0")
                for x in (a.split(b"=", 1)[-1] if a.startswith(b"--") else a).split(b",")
            }
            if OURS in args:
                return "ours", pid
            if OFFICIAL in args:
                return "official", pid
            with open(f"{proc}/{pid}/stat") as f:
                pid = int(f.read().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            return None
    return None


def socket_path(env=os.environ):
    d = env.get("XDG_RUNTIME_DIR", "")
    return f"{d if d.startswith('/') else f'/run/user/{os.getuid()}'}/telegram-router.sock"


def num(v):
    """Non-negative int token count, capped; anything else 0."""
    return min(v, 10**12) if isinstance(v, int) and not isinstance(v, bool) and v > 0 else 0


def scan(e):
    """(message id, total tokens) of an assistant line with usage, else None."""
    m = e.get("message")
    u = m.get("usage") if isinstance(m, dict) else None
    if e.get("type") != "assistant" or e.get("isMeta") or not isinstance(u, dict):
        return None
    k = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
    return (m["id"] if isinstance(m.get("id"), str) else None), sum(num(u.get(x)) for x in k)


def valid_count(v, cap=10**13):
    return isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= cap


def clean(cache):
    """A cache that is not exactly well-shaped is discarded whole (the session is rescanned)."""
    try:
        files = cache["files"]
        ok = (
            valid_count(cache["base"]) and isinstance(cache["recent"], dict) and isinstance(files, dict)
            and all(isinstance(k, str) and valid_count(v) for k, v in cache["recent"].items())
            and all(isinstance(f, dict) and valid_count(f.get("ino"), 2**64) and valid_count(f.get("off"), 2**62)
                    and isinstance(f.get("fp"), str) for f in files.values())
        )
    except (KeyError, TypeError):
        ok = False
    return cache if ok else {"base": 0, "recent": {}, "files": {}}


class Rescan(Exception):
    pass


def fingerprint(f, off):
    """Hash of the (up to 64) bytes just before off: a file rewritten in place under the same inode differs."""
    f.seek(max(0, off - 64))
    return hashlib.sha1(f.read(min(64, off))).hexdigest()[:16]


def read_new(path, cache, budget):
    """Fold the complete lines appended to path since its cached offset into cache; returns the bytes read.
    At most `budget` bytes per call: a huge transcript converges over several runs."""
    try:
        with open(path, "rb") as f:
            st = os.fstat(f.fileno())
            c = cache["files"].get(path)
            if c and (c["ino"] != st.st_ino or c["off"] > st.st_size or c["fp"] != fingerprint(f, c["off"])):
                raise Rescan  # rotated, truncated or rewritten: totals of the whole session are rebuilt
            c = c or {"ino": st.st_ino, "off": 0, "fp": fingerprint(f, 0)}
            f.seek(c["off"])
            data = f.read(budget)
    except OSError:
        return 0
    data = data[: data.rfind(b"\n") + 1]  # complete lines only
    recent, pos = cache["recent"], c["off"]
    for r in data.splitlines(keepends=True):
        pos += len(r)
        try:
            e = json.loads(r)
        except ValueError:
            continue
        sc = scan(e) if isinstance(e, dict) else None
        if sc:
            key = sc[0] or f"@{path}:{pos}"  # an id-less line counts alone
            recent.pop(key, None)  # re-insert: dict order = order of last lines; last line of an id wins
            recent[key] = sc[1]
    while len(recent) > RECENT:
        cache["base"] += recent.pop(next(iter(recent)))
    c["off"] = pos
    with open(path, "rb") as f:
        c["fp"] = fingerprint(f, pos)
    cache["files"][path] = c
    return len(data)


def cache_dir(env):
    d = env.get("XDG_RUNTIME_DIR", "")
    d = os.path.join(d if d.startswith("/") else f"/run/user/{os.getuid()}", "tgrouter-stats")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def cache_file(env, transcript):
    d = cache_dir(env)
    return d, os.path.join(d, hashlib.sha1(transcript.encode()).hexdigest()[:20] + ".json")


def save(d, path, cache):
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(cache, f)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return
    now = time.time()
    for n in os.listdir(d):  # leaked tmp files of killed runs
        p = os.path.join(d, n)
        if n.endswith(".tmp") and now - os.path.getmtime(p) > 60:
            os.unlink(p)
    old = sorted((os.path.join(d, n) for n in os.listdir(d) if n.endswith(".json")), key=os.path.getmtime)
    for p in old[:-MAX_CACHES]:
        os.unlink(p)


def total_tokens(transcript, env=os.environ):
    """Cumulative tokens of the session (may be partial for a huge transcript: it converges over runs).
    A missing or unwritable cache only costs a rescan; real errors raise."""
    try:
        d, path = cache_file(env, transcript)
    except OSError:
        d = path = None
    cache = None
    try:
        with open(path) as f:
            cache = json.load(f)
    except (OSError, ValueError, TypeError):
        pass
    cache = clean(cache)
    before = json.dumps(cache, sort_keys=True)
    sub = glob.escape(transcript[:-6] if transcript.endswith(".jsonl") else transcript) + "/subagents/*.jsonl"
    for _ in range(2):
        budget = MAX_READ
        try:
            for p in [transcript] + sorted(glob.glob(sub)):
                budget -= read_new(p, cache, budget)
                if budget <= 0:
                    break
            break
        except Rescan:
            cache = clean(None)
    if d and json.dumps(cache, sort_keys=True) != before:
        save(d, path, cache)
    return cache["base"] + sum(cache["recent"].values())


def compact(n):
    if n < 1000:
        return str(n)
    k = (n + 50) // 100  # tenths of k, half-up
    if k < 10_000:
        return f"{k // 10}.{k % 10}k"
    m = (n + 50_000) // 100_000
    return f"{m // 10}.{m % 10}M"


def usd(c):
    return f"${Decimal(repr(c)).quantize(Decimal('0.01'), ROUND_HALF_UP)}"


def get(d, *keys):
    for k in keys:
        d = d.get(k) if isinstance(d, dict) else None
    return d


def isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) != float("inf")


def send_stats(env, msg):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(SEND_TIMEOUT)
            s.connect(socket_path(env))
            s.sendall(json.dumps(msg).encode() + b"\n")
    except OSError:
        pass


def run(raw, env=os.environ, proc="/proc", out=sys.stdout):
    """Prints the line first (the display never waits for the router), then sends stats in tgrouter chats."""
    try:
        d = json.loads(raw)
        if not isinstance(d, dict):
            raise ValueError
    except ValueError:
        print("", file=out, flush=True)
        return
    cost = get(d, "cost", "total_cost_usd")
    cost = min(max(cost, 0), 999_999.99) if isnum(cost) else 0
    pct = get(d, "context_window", "used_percentage")
    pct = min(max(pct, 0), 100) if isnum(pct) else None
    win = get(d, "context_window", "context_window_size")
    win = win if isinstance(win, int) and not isinstance(win, bool) and 0 < win <= 2**53 else None
    model = get(d, "model", "id")
    model = model[:100] if isinstance(model, str) and model else None
    sid = d.get("session_id")
    sid = sid[:100] if isinstance(sid, str) and sid else None
    tp = d.get("transcript_path")
    tokens = 0
    if isinstance(tp, str) and tp.startswith("/"):
        try:
            tokens = min(total_tokens(tp, env), 10**13)
        except Exception:  # unknown total: print without it and send nothing (the router keeps its last value)
            tokens = None
    parts = [usd(cost)] + ([f"{compact(tokens)} token"] if tokens is not None else []) \
        + ([f"contesto {int(pct + 0.5)}%"] if pct is not None else [])
    print(" · ".join(parts), file=out, flush=True)
    found = find_mode(proc=proc)
    if tokens is not None and found and found[0] == "ours":
        msg = {"type": "stats", "v": 1, "claudePid": found[1], "costUsd": cost, "tokens": tokens,
               "contextPct": pct, "windowSize": win}
        if model:
            msg["model"] = model
        if sid:
            msg["sessionId"] = sid
        send_stats(env, msg)


if __name__ == "__main__":
    try:
        run(sys.stdin.read())
    except Exception:  # never a traceback
        pass
