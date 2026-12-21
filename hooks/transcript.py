"""Claude Code transcript (JSONL) reading for the Telegram mirror hook. Stdlib only.

One parse per Stop: parse() gives (end offset, entry) pairs, summarize() the last-turn state in one forward pass,
texts() / peer_out() the content to send. The hook (telegram-mirror.py) only sends.
"""
import json, re
from bisect import bisect_right
from typing import NamedTuple

OURS_SERVER = "plugin:tgrouter:tgrouter"
_raw = json.JSONDecoder().raw_decode


def parse(data, start=0, end=None):
    """[(end offset of the line, entry)] for each complete JSON-object line in data[start:end].
    Lines split on b"\\n" only; bytes decoded utf-8 with "replace"; other lines are skipped."""
    if end is None:
        end = data.rfind(b"\n", start) + 1
    out, pos = [], start
    while pos < end:
        nl = data.find(b"\n", pos, end)
        if nl < 0:
            break  # incomplete last line
        try:
            line = data[pos:nl].decode("utf-8", "replace")
            # fast path for the usual `{...}` line (json.loads minus its wrapper); anything odd takes the full loads
            e, k = _raw(line) if line[:1] == "{" else (None, -1)
            if k != len(line):
                e = json.loads(line)
        except (ValueError, RecursionError):  # a deeply nested line is skipped, never an error
            e = None
        pos = nl + 1
        if isinstance(e, dict):
            out.append((pos, e))
    return out


def lines_before(data, start, needle):
    """Entries (newest first) of the lines of data[:start] that contain `needle` (a str), without parsing the rest."""
    n, hi = needle.encode("utf-8", "surrogatepass"), start  # surrogatepass: a lone surrogate must not raise
    while n and (i := data.rfind(n, 0, hi)) >= 0:
        lo = data.rfind(b"\n", 0, i) + 1
        hi = lo  # the next hit lies before this line
        nl = data.find(b"\n", i, start)
        if nl >= 0 and (es := parse(data, lo, nl + 1)):
            yield es[0][1]


def span(entries, lo, hi=None):
    """Entries whose end offset lies in (lo, hi]."""
    end = lambda x: x[0]
    return entries[bisect_right(entries, lo, key=end):len(entries) if hi is None else bisect_right(entries, hi, key=end)]


def blocks(e):
    """Content blocks of an entry as dicts; malformed shapes give []."""
    m = e.get("message")
    c = m.get("content") if isinstance(m, dict) else None
    return [b for b in c if isinstance(b, dict)] if isinstance(c, list) else []


def _user_text(e):
    """Main-thread, non-summary user record with text (meta ones too: peer, task notice, hand-back)."""
    m = e.get("message")
    c = m.get("content") if isinstance(m, dict) else None
    return (e.get("type") == "user" and not e.get("isSidechain") and not e.get("isCompactSummary") and (
        isinstance(c, str) and bool(c.strip()) or any(b.get("type") == "text" for b in blocks(e))))


def is_prompt(e):
    """A real prompt: main-thread, non-summary user entry with text (not a tool_result). Non-meta, or a channel
    message (Claude Code writes those as isMeta with origin.kind "channel", official plugin and ours alike)."""
    o = e.get("origin")
    channel = e.get("isMeta") and isinstance(o, dict) and o.get("kind") == "channel"
    if e.get("isMeta") and not channel:
        return False
    return _user_text(e)


def is_activity(e):
    """Entry that belongs to a turn's own work: assistant, or a user tool_result (never a prompt)."""
    if e.get("isSidechain"):
        return False
    return e.get("type") == "assistant" or (
        e.get("type") == "user" and not e.get("isMeta") and not is_prompt(e) and any(b.get("type") == "tool_result" for b in blocks(e)))


def peer_in(e):
    """(name, text, from) of a message from another chat. Subagent messages and hand-backs also carry origin.kind "peer"
    (with senderTaskId / handback keys): never copied."""
    o = e.get("origin")
    if e.get("type") != "user" or e.get("isSidechain") or not isinstance(o, dict) or o.get("kind") != "peer":
        return None
    if "senderTaskId" in o or "handback" in o:
        return None
    n, b, f = o.get("name"), o.get("body"), o.get("from")
    if not (isinstance(n, str) and isinstance(b, str) and isinstance(f, str) and f.startswith("uds:")):
        return None
    return (n.strip(), b.strip(), f) if n.strip() and b.strip() else None


EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}


def edited(entries):
    """True when a main-thread assistant entry of `entries` calls a file-editing tool."""
    return any(e.get("type") == "assistant" and not e.get("isSidechain") and b.get("type") == "tool_use" and b.get("name") in EDIT_TOOLS
               for _, e in entries for b in blocks(e))


class Turn(NamedTuple):
    last_prompt: int  # offset after the last real prompt, 0 if none
    ended_on_text: bool  # the turn's last activity is non-blank assistant text and no real prompt follows it
    peer_started: bool  # the last turn was started by a peer message that arrived while idle
    reply_to: "int | None"  # Telegram message_id of our channel message that started the turn
    start: int = 0  # offset after the entry that started the last turn (a prompt, or a peer / task-notice / hand-back message)


def summarize(entries):
    """The last-turn state in one forward pass. shortcut for ended_on_text: a real prompt after the last text is taken
    as a new turn whose reply is not written yet (the leftover case); a prompt queued during the turn looks the same
    and costs one full wait, then sends normally."""
    last_prompt, ended_on_text, started, ended, last_user, start = 0, False, False, True, None, 0
    for off, e in entries:
        if is_prompt(e):
            last_prompt, ended_on_text, started, ended, start = off, False, False, False, off
        elif is_activity(e):
            bl = blocks(e)
            ended = e["type"] == "assistant" and bool(bl) and bl[-1].get("type") == "text"
            ended_on_text = ended and isinstance(bl[-1].get("text"), str) and bool(bl[-1]["text"].strip())
        elif e.get("type") == "user" and e.get("isMeta") and not e.get("isSidechain") and ended:
            started, ended, start = peer_in(e) is not None, False, off  # a peer message, or a hand-back / task notice, starts a turn
        if _user_text(e):
            last_user = e
    return Turn(last_prompt, ended_on_text, started, _reply_to(last_user), start)


def _reply_to(e):
    o = e.get("origin") if e else None
    if not isinstance(o, dict) or o.get("kind") != "channel" or o.get("server") != OURS_SERVER:
        return None
    c = e["message"].get("content")
    t = c if isinstance(c, str) else "".join(b["text"] for b in blocks(e) if isinstance(b.get("text"), str))
    tag = re.match(r"\s*<channel\s([^>]*)>", t)
    if not tag:
        return None
    a = dict(re.findall(r'([\w-]+)="([^"]*)"', tag.group(1)))
    m = a.get("message_id", "")
    return int(m) if a.get("source") == OURS_SERVER and "router_notice" not in a and m.isascii() and m.isdigit() and len(m) <= 16 and 0 < int(m) < 2**53 else None


def texts(entries):
    """Assistant text blocks of a span, all forwarded as is (thinking and sidechains ignored; a real prompt ends nothing here)."""
    out = []
    for _, e in entries:
        if e.get("type") == "assistant" and not e.get("isSidechain"):
            for b in blocks(e):
                if b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip():
                    out.append(b["text"].strip())
    return out


def peer_out(entries, start, earlier=None):
    """(tool_use id, name, text) per successful cross-session SendMessage whose result lies after offset `start`;
    the tool_use may be earlier (`earlier(needle)`, when given, yields the earlier entries whose line contains the str, newest first). A uds: `to` (a reply to `from`) is shown by the sender's name, else a neutral label."""
    def ok(e):
        r = e.get("toolUseResult")
        return (e.get("type") == "user" and not e.get("isSidechain") and isinstance(r, dict) and r.get("success") is True
                and bool(r.get("msg_id")) and not r.get("resumedAgentId"))
    new = [e for o, e in entries if o > start and ok(e)]
    ids = {b["tool_use_id"] for e in new for b in blocks(e) if b.get("type") == "tool_result" and isinstance(b.get("tool_use_id"), str) and b["tool_use_id"]}
    if not ids:
        return []
    uses, names = {}, {}

    def use_of(e, fill=False):  # fill: older lines only add ids not found yet (the newest use wins)
        if e.get("type") == "assistant" and not e.get("isSidechain"):
            for b in blocks(e):
                if b.get("type") == "tool_use" and b.get("name") == "SendMessage" and isinstance(b.get("id"), str) and b["id"] in ids and not (fill and b["id"] in uses):
                    uses[b["id"]] = b.get("input")
    for _, e in entries:
        use_of(e)
        if p := peer_in(e):
            names[p[2]] = p[0]  # latest wins
    if earlier and not ids <= uses.keys():  # one backward pass over the earlier SendMessage lines, not one search per id
        for e in earlier("SendMessage"):
            use_of(e, True)
            if ids <= uses.keys():
                break
    for i in {u.get("to") for u in uses.values() if isinstance(u, dict) and isinstance(u.get("to"), str)}:
        a = re.sub(r"\s*\[[^\]]*\]\s*$", "", i).strip()
        if a.startswith("uds:") and a not in names:
            # shortcut: an address written with \\uXXXX escapes is not found (neutral label), none seen in practice
            for e in earlier(json.dumps(a, ensure_ascii=False)[1:-1]) if earlier else ():
                if (p := peer_in(e)) and p[2] == a:
                    names[a] = p[0]
                    break
    out = []
    for e in new:
        for b in blocks(e):
            i = uses.get(b.get("tool_use_id")) if b.get("type") == "tool_result" and isinstance(b.get("tool_use_id"), str) else None
            if not isinstance(i, dict) or i.get("recipient_kind") == "agent":
                continue
            to, m = i.get("to"), i.get("message")
            if not isinstance(to, str) or not isinstance(m, str) or not m.strip():
                continue
            to = re.sub(r"\s*\[[^\]]*\]\s*$", "", to).strip()
            if to.startswith("uds:"):
                to = names.get(to, "un'altra chat")
            if to:
                out.append((b["tool_use_id"], to, m.strip()))
    return out
