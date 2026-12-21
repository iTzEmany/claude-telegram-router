"""PermissionRequest hook for AskUserQuestion: lets Telegram answer the native dialog (contract: question_wait protocol).
Stdlib only and few imports: one process stays alive per open question, for hours."""
import json, os, select, signal, socket, time

TOOL = "AskUserQuestion"
CHECK_EVERY = 5.0  # seconds between "did the terminal already answer?" checks
MAX_LINE = 1_000_000


def line(msg):
    return json.dumps(msg, ensure_ascii=False).encode() + b"\n"


def decide(qs, answers):
    """{raw question: raw answer} for a valid question_answer `answers`, else None (indexes map to our own raw labels)."""
    if not (isinstance(answers, list) and len(answers) == len(qs)):
        return None
    out = {}
    for q, a in zip(qs, answers):
        if not isinstance(a, dict):
            return None
        if a.get("kind") == "other":
            if not (isinstance(a.get("text"), str) and a["text"]):
                return None
            out[q["question"]] = a["text"]
        elif a.get("kind") == "options":
            idx, n = a.get("idx"), len(q["options"])
            if not (isinstance(idx, list) and len(set(idx)) == len(idx) and all(type(i) is int and 0 <= i < n for i in idx)
                    and (len(idx) == 1 if not q["multiSelect"] else len(idx) >= 1)):
                return None
            out[q["question"]] = ", ".join(q["options"][i]["label"] for i in sorted(idx))
        else:
            return None
    return out


def emit(out, tool, decision):
    """The only place that prints a decision: never for another tool."""
    if tool != TOOL:
        raise RuntimeError("refusing to print a decision for " + repr(tool))
    body = {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}
    old = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT, signal.SIGHUP})  # no half-written JSON
    try:
        out.write(json.dumps(body, ensure_ascii=False))
        out.flush()
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)


def blocks(e):
    m = e.get("message")
    c = m.get("content") if isinstance(m, dict) else None
    return [b for b in c if isinstance(b, dict)] if isinstance(c, list) else []


class Tail:
    """Reads only what is appended to the transcript after construction. ended() is falsy until the terminal settled the dialog;
    then {"id", "answers"} for a matching answer (the router may have missed its question_end), else True."""

    def __init__(self, path, questions, is_typed):
        self.path, self.want, self.is_typed, self.buf, self.skip, self.done = path, questions, is_typed, b"", False, False
        try:
            self.pos = os.stat(path).st_size
        except (OSError, TypeError, ValueError):
            self.pos = 0

    def ended(self):
        if self.done:
            return True
        try:
            with open(self.path, "rb") as f:
                size = os.fstat(f.fileno()).st_size
                if size < self.pos:  # truncated or rewritten: only what comes after
                    self.pos, self.buf, self.skip = size, b"", False
                f.seek(self.pos)
                while not self.done and (chunk := f.read(1 << 20)):
                    self.pos += len(chunk)
                    self.feed(chunk)
        except (OSError, TypeError, ValueError):
            pass  # missing file: keep waiting
        return self.done

    def feed(self, chunk):
        *lines, self.buf = (self.buf + chunk).split(b"\n")
        if self.skip:  # inside an oversized line
            self.skip = False if lines else True
        for ln in lines:
            if not self.done and b'"user"' in ln:
                self.done = self.match(ln)
        if len(self.buf) > 32 << 20:
            self.buf, self.skip = b"", True

    def match(self, ln):
        try:
            e = json.loads(ln)
        except ValueError:
            return False
        if not isinstance(e, dict) or e.get("type") != "user" or e.get("isSidechain"):
            return False
        r = e.get("toolUseResult")
        if isinstance(r, dict) and isinstance(r.get("questions"), list):
            if [q.get("question") if isinstance(q, dict) else None for q in r["questions"]] != self.want:
                return False
            # the answer itself, for a router that missed PostToolUse; anything odd (Esc, no id, no answers) is a plain exit
            tr = next((b for b in blocks(e) if b.get("type") == "tool_result"), None)
            if tr and tr.get("is_error") is not True and isinstance(tr.get("tool_use_id"), str) and isinstance(r.get("answers"), dict):
                return {"id": tr["tool_use_id"], "answers": r["answers"]}
            return True
        c = (e.get("message") or {}).get("content") if isinstance(e.get("message"), dict) else None
        if isinstance(c, list):
            c = "\n".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
        return not e.get("isMeta") and isinstance(c, str) and bool(c.strip()) and self.is_typed(c.strip())


GIVE_UP = 1800.0  # seconds to keep trying to deliver a question_end


def run(wait_msg, event, out, connect, ended, alive, now=time.monotonic, sleep=time.sleep, period=CHECK_EVERY, lo=1.0, hi=15.0, end_msg=None):
    """Blocks until the question is settled; returns normally in every case (the caller exits 0)."""
    tool, qs = event.get("tool_name"), event["tool_input"]["questions"]
    ti = event["tool_input"]
    sock = None
    buf, delay, retry_at, next_check, since = b"", lo, 0.0, now() + period, 0.0

    def deliver(msg):
        """Answered in the terminal while not connected: tell the router once it is reachable. Never prints."""
        deadline, d = now() + GIVE_UP, lo
        while now() < deadline and alive():
            try:
                with connect() as s:
                    s.sendall(line(msg))
                return
            except OSError:
                sleep(d)
                d = min(d * 2, hi)

    def drop():
        nonlocal sock, retry_at, delay
        if sock:
            sock.close()
            if now() - since >= hi:  # only a connection that held for a while resets the backoff
                delay = lo
        sock, retry_at, delay = None, now() + delay, min(delay * 2, hi)

    def finish(decision):
        emit(out, tool, decision)
        try:
            sock.sendall(line({"type": "question_taken", "v": 1}))
        except OSError:
            pass

    try:
        while True:
            if now() >= next_check or sock is None:
                next_check = now() + period
                if not alive():
                    return
                if r := ended():
                    if r is not True and sock is None and end_msg and (m := end_msg(r)):
                        deliver({**m, "late": True})  # the dialog may be an older one: the router must not close a newer one
                    return
            if sock is None:
                if now() < retry_at:
                    sleep(max(0.0, min(retry_at, next_check) - now()))
                    continue
                try:
                    sock = connect()
                    buf, since = b"", now()  # before the send: a failed send must not inherit the previous connection's time
                    sock.sendall(line(wait_msg))
                except OSError:
                    drop()
                continue
            try:
                ready = select.select([sock], [], [], max(0.0, next_check - now()))[0]
                data = sock.recv(65536) if ready else None
            except OSError:
                data = b""
            if data is None:
                continue
            if not data:
                drop()
                continue
            buf += data
            while (nl := buf.find(b"\n")) >= 0:
                raw, buf = buf[:nl], buf[nl + 1:]
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                t = m.get("type") if isinstance(m, dict) else None
                if t == "question_close":
                    return
                if t == "question_deny":
                    return finish({"behavior": "deny", "message": "The user declined to answer the questions.", "interrupt": True})
                if t == "question_answer" and (ans := decide(qs, m.get("answers"))) is not None:
                    return finish({"behavior": "allow", "updatedInput": {**ti, "answers": ans}})
            if len(buf) > MAX_LINE:
                buf = b""
                drop()
    finally:
        if sock:
            sock.close()


def unix_connect(path):
    def connect():
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(1)
        try:
            s.connect(path)
        except OSError:
            s.close()
            raise
        return s
    return connect


def alive_check(pid):
    def alive():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except OSError:
            pass
        return True
    return alive


def serve(pid, event, wait_msg, sock_path, is_typed, end_msg):
    """Entry point from telegram-mirror.py (mode ours, tool AskUserQuestion, questions already validated)."""
    qs = event["tool_input"]["questions"]
    texts = [q["question"] for q in qs]
    if len(set(texts)) != len(texts):  # `answers` is keyed by question text: terminal only
        return
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, lambda *_: os._exit(0))
    import sys
    run(wait_msg, event, sys.stdout, unix_connect(sock_path), Tail(event.get("transcript_path"), texts, is_typed).ended, alive_check(pid), end_msg=end_msg)
