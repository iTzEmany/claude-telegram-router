#!/usr/bin/python3 -I
"""Terminal mirror -> Telegram (hooks PostToolUse, Stop, UserPromptSubmit).
Official mode (ancestor `plugin:telegram@claude-plugins-official`): direct Bot API, as before.
Our mode (ancestor `plugin:tgrouter@inline`): one `mirror` NDJSON line to the router socket, no token."""
import fcntl, gc, html, json, mmap, os, re, socket, sys, time, unicodedata

try:  # -I drops the script dir; a failed import must not escape the top-level handler of a Stop hook
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    import transcript
except Exception as _e:
    transcript, _import_error = None, _e

def __getattr__(name):  # urllib (ssl, http: ~8 MB) only for the official mode; the waiting PermissionRequest hook never loads it
    if name == "urllib":
        import urllib.error, urllib.parse, urllib.request
        return urllib
    raise AttributeError(name)


TG = os.path.expanduser("~/.claude/channels/telegram")
STATE = os.path.expanduser("~/.claude/hooks/.mirror")


OFFICIAL = b"plugin:telegram@claude-plugins-official"
OURS = b"plugin:tgrouter@inline"


def find_mode(pid=None, proc="/proc"):
    """Nearest ancestor wins: ("official", pid), ("ours", pid) or None."""
    pid = os.getppid() if pid is None else pid
    while pid > 1:
        try:
            with open(f"{proc}/{pid}/cmdline", "rb") as f:
                cmd = f.read()
            # whole argv elements only: a shell whose command text merely mentions a marker must not match
            # (also inside a comma-separated channel list)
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


def build_mirror(pid, kind, text, final=False):
    """The `mirror` message of docs/architecture.md; limits follow mirrorSchema and MAX_LINE_BYTES."""
    text = clean(text)
    msg = {"type": "mirror", "v": 1, "claudePid": pid, "kind": kind, "text": text[:200_000], "parts": []}
    if kind != "prompt" and len(text) <= 12_000:  # longer: the router sends a document and ignores parts (R-65: up to 3 messages of 4096)
        msg["parts"] = [{"html": h, "plain": p} for h, p in render(text)][:100]  # each part fits one message (R-65)
    while len(line(msg)) > 1_000_000:
        msg["text"] = msg["text"][: len(msg["text"]) * 9 // 10]
    return msg


def line(msg):
    return json.dumps(msg, ensure_ascii=False).encode() + b"\n"


def send_mirror(path, msg):
    """Fire and forget; False when the router is unreachable."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            s.connect(path)
            s.sendall(line(msg))
        return True
    except OSError:
        return False


def config():

    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    if not token:
        with open(f"{TG}/.env") as f:
            for row in f:
                if row.startswith("TELEGRAM_BOT_TOKEN="):
                    token = row.split("=", 1)[1].strip().strip("'\"")
    with open(f"{TG}/access.json") as f:
        chat = json.load(f)["allowFrom"][0]
    return token, chat


TAGS = re.compile(r"<(/?)(b|i|s|code|a)\b[^>]*>")


def nested(h):
    """True when the inline tags of h open and close in order."""
    stack = []
    for m in TAGS.finditer(h):
        if not m[1]:
            stack.append(m[2])
        elif not stack or stack.pop() != m[2]:
            return False
    return not stack


def clean(s):
    """No lone surrogates (they break the JSON line) and none of the placeholder bytes of inline_html."""
    return re.sub(r"[\ud800-\udfff]", "�", s).replace("\0", "").replace("\x01", "")


def inline_html(t):
    """Inline Markdown -> Telegram HTML (t is not escaped yet); misnested emphasis falls back to escaped text."""
    t = clean(t)
    if not re.search(r"[`\[*~_<>&]", t):
        return t  # nothing to escape or mark
    plain, codes, tags = html.escape(t, quote=False), [], []
    t = re.sub(r"`([^`\n]+)`", lambda m: codes.append(m[1]) or f"\0{len(codes) - 1}\0", t)
    t = html.escape(t, quote=False)
    # the anchor tag is stashed so the italic rule cannot touch `_` inside the URL
    t = re.sub(r"\[([^\]\n]{1,300})\]\((https?://[^)\s]+)\)",
               lambda m: tags.append(f'<a href="{html.escape(html.unescape(m[2]))}">') or f"\x01{len(tags) - 1}\x01{m[1]}</a>", t)
    t = re.sub(r"\*\*\*(.+?)\*\*\*", r"<b><i>\1</i></b>", t)
    t = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", t)
    t = re.sub(r"~~(.+?)~~", r"<s>\1</s>", t)
    t = re.sub(r"(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])", r"<i>\1</i>", t)
    t = re.sub(r"(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)", r"<i>\1</i>", t)  # word guard: snake_case stays
    t = re.sub(r"\x01(\d+)\x01", lambda m: tags[int(m[1])], t)
    t = re.sub(r"\0(\d+)\0", lambda m: f"<code>{html.escape(codes[int(m[1])], quote=False)}</code>", t)
    return t if nested(t) else re.sub(r"`([^`\n]+)`", lambda m: f"<code>{m[1]}</code>", plain)


HTML_MAX, PLAIN_MAX = 4096, 4000  # one Telegram message; the plain fallback keeps its own 4000 (R-65)
MARKS = ("•", "◦", "‣")  # list marks by depth, 4 spaces of indent per level
WIDE = 34  # display columns of a <pre> table that fit a phone
LANG = re.compile(r"[\w+#.-]{1,30}")


def il(x):
    """inline_html unless the line is longer than a part: it gets cut later and rendered piece by piece."""
    return inline_html(x) if len(x) <= PLAIN_MAX else ""


def esc(s):
    return html.escape(clean(s), quote=False)


def pack(items, wrap, rerender, join="\n"):
    """Greedy: (html, plain) items -> units (html, plain) that each fit one message after escaping.
    A single item that is too long is cut at spaces (rerender renders a plain piece).
    wrap(list) is prefix + "\\n".join + suffix for every block kind, so sizes are tracked incrementally."""
    units, cur, hl, pl = [], [], 0, 0
    base = len(wrap([]))

    def flush():
        nonlocal hl, pl
        if cur:
            units.append((wrap([h for h, _ in cur]), join.join(p for _, p in cur)))
            cur.clear()
        hl = pl = 0

    for it in items:
        h, p = it
        gap = 1 if cur else 0
        if cur and (pl + gap * len(join) + len(p) > PLAIN_MAX or base + hl + gap + len(h) > HTML_MAX):
            flush()
            gap = 0
        if len(p) <= PLAIN_MAX and base + len(h) <= HTML_MAX:
            cur.append(it)
            hl += gap + len(h)
            pl += gap * len(join) + len(p)
            continue
        rest = p
        while rest:
            n = min(len(rest), PLAIN_MAX)
            while True:
                cut = rest.rfind(" ", n // 2, n) + 1 if n < len(rest) else 0
                piece = rest[: cut or n]
                h = wrap([rerender(piece)])
                if len(h) <= HTML_MAX or len(piece) <= 1:
                    break
                n = max(1, n * 4 // 5)
            units.append((h, piece))
            rest = rest[len(piece):]
    flush()
    return units


def dw(s):
    """Display width: East Asian wide/fullwidth and emoji count 2, combining marks 0."""
    return sum(0 if unicodedata.combining(c) else 2 if unicodedata.east_asian_width(c) in "WF" or ord(c) >= 0x1F000 else 1 for c in s)


def split_row(r):
    """Cells of a Markdown table row: `|` inside a code span and `\\|` do not split."""
    r, cells, cur, code, i = r.strip(), [], "", False, 0
    while i < len(r):
        c = r[i]
        if c == "\\" and r[i + 1:i + 2] == "|":
            cur += "|"; i += 1
        elif c == "`":
            code = not code; cur += c
        elif c == "|" and not code:
            cells.append(cur); cur = ""
        else:
            cur += c
        i += 1
    cells.append(cur)
    if r.startswith("|"):
        cells = cells[1:]
    if len(cells) > 1 and not r.endswith("\\|") and r.endswith("|") and not cells[-1].strip():
        cells = cells[:-1]
    return [c.strip() for c in cells]


def table_blocks(rows):
    """Markdown table rows -> blocks; None when it is not a table (no separator row)."""
    if len(rows) < 2 or not re.fullmatch(r"[\s|:-]*-[\s|:-]*", rows[1]):
        return None
    cells = [split_row(r) for k, r in enumerate(rows) if k != 1]
    n = max(map(len, cells))
    cells = [r + [""] * (n - len(r)) for r in cells]
    if not any(c for r in cells for c in r):
        return []
    bare = [[c.replace("**", "").replace("`", "") for c in r] for r in cells]
    widths = [max(dw(r[i]) for r in bare) for i in range(n)]
    if sum(widths) + 2 * (n - 1) <= WIDE:
        fmt = lambda r: "  ".join(c + " " * (w - dw(c)) for c, w in zip(r, widths)).rstrip()  # noqa: E731
        lines = [fmt(bare[0]), "  ".join("-" * w for w in widths)] + [fmt(r) for r in bare[1:]]
        return [([(esc(x), x) for x in lines], lambda hs: f"<pre>{chr(10).join(hs)}</pre>", esc, "\n\n")]
    out = []
    if len(cells) == 1:  # header only: one block listing the headers
        h = cells[0]
        items = [(f"▸ <b>{inline_html(h[0].replace('**', '')) or '—'}</b>", h[0] or "—")] + [(f"   {inline_html(c)}", c) for c in h[1:] if c]
        return [(items, "\n".join, inline_html, "\n")]
    for r in cells[1:]:
        if n == 1:  # the only column: its header is the title
            items = [(f"▸ <b>{inline_html(cells[0][0].replace('**', '')) or '—'}</b>", cells[0][0] or "—"), (f"   {inline_html(r[0])}", r[0])]
        else:
            h0 = cells[0][0].replace("**", "")
            title, tp = (f"{h0}: {r[0].replace('**', '')}", f"{h0}: {r[0]}") if h0 else (r[0].replace("**", ""), r[0])
            items = [(f"▸ <b>{inline_html(title) or '—'}</b>", tp or "—")]
            items += [(f"   {inline_html(h) + ': ' if h else ''}{inline_html(c)}", f"{h}: {c}" if h else c) for h, c in zip(cells[0][1:], r[1:]) if c]
        out.append((items, "\n".join, inline_html, "\n"))
        if n == 1:
            break  # one block with every value under the header
    if n == 1:
        out[0][0].extend((f"   {inline_html(r[0])}", r[0]) for r in cells[2:])
    return out


ITEM = re.compile(r"(\s*)([-*+]|\d+[.)])\s+(.*)")


def list_items(rows):
    items, stack, depth = [], [], 0
    for r in rows:
        m = ITEM.fullmatch(r.expandtabs(4))
        if not m:  # continuation line of the item above
            items.append((f"{'    ' * depth}  {il(r.strip())}", r))
            continue
        while stack and len(m[1]) < stack[-1]:
            stack.pop()
        if not stack or len(m[1]) > stack[-1]:
            stack.append(len(m[1]))
        depth = len(stack) - 1
        mark, text = m[2] if m[2][0].isdigit() else MARKS[min(depth, 2)], m[3]
        if mark in MARKS and (c := re.match(r"\[([ xX])\]\s+(.*)", text)):
            mark, text = "☐" if c[1] == " " else "☑", c[2]
        items.append((f"{'    ' * depth}{mark} {il(text)}", r))
    return items


FENCE = re.compile(r"\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*")  # a backtick fence has no backtick in its info string
HR = re.compile(r"\s*([-*_])\s*(\1\s*){2,}")
HEAD = re.compile(r"(#{1,6})\s+(.*)")


def starts_block(r):
    return bool(FENCE.fullmatch(r) or r.lstrip().startswith(("|", ">")) or HEAD.match(r) or HR.fullmatch(r) or ITEM.fullmatch(r))


def blocks(md):
    """Yield (items, wrap, rerender, inner_sep[, sep_after]): items are (html, plain) lines of one block."""
    rows, i = md.splitlines(), 0
    ident = lambda hs: "\n".join(hs)  # noqa: E731
    while i < len(rows):
        r = rows[i]
        if not r.strip():
            i += 1
        elif (m := FENCE.fullmatch(r)) and not (m[1][0] == "~" and "~" in r.strip()[len(m[1]):]):
            body, i = [], i + 1
            while i < len(rows) and not re.fullmatch(r"\s*" + m[1][0] + "{" + str(len(m[1])) + r",}\s*", rows[i]):
                body.append(rows[i]); i += 1
            i += 1
            lang = m[2] if LANG.fullmatch(m[2]) else ""
            op, cl = (f'<pre><code class="language-{lang}">', "</code></pre>") if lang else ("<pre>", "</pre>")
            if any(x.strip() for x in body):
                yield [(esc(x), x) for x in body], (lambda hs, op=op, cl=cl: op + "\n".join(hs) + cl), esc, "\n\n"
        elif r.lstrip().startswith("|"):
            block = []
            while i < len(rows) and rows[i].lstrip().startswith("|"):
                block.append(rows[i]); i += 1
            t = table_blocks(block)
            yield from [([(il(x), x) for x in block], ident, inline_html, "\n")] if t is None else t
        elif m := HEAD.fullmatch(r):
            t = re.sub(r"\s+#+\s*$", "", m[2]).replace("**", "").strip()
            if t:
                yield [(f"▌<b>{inline_html(t)}</b>" if len(m[1]) < 3 else f"▸ <b>{inline_html(t)}</b>", r)], ident, inline_html, "\n", "\n"
            i += 1
        elif HR.fullmatch(r):
            i += 1
        elif ITEM.fullmatch(r):
            block = []
            while i < len(rows) and not HR.fullmatch(rows[i]) and (ITEM.fullmatch(rows[i].expandtabs(4)) or (
                    rows[i].strip() and rows[i][0] in " \t" and not starts_block(rows[i].lstrip()))):
                block.append(rows[i]); i += 1
            yield list_items(block), ident, inline_html, "\n"
        elif r.startswith(">"):
            block = []
            while i < len(rows) and rows[i].startswith(">"):
                x = re.match(r">\s?(.*)", rows[i])[1]
                block.append((il(x), x)); i += 1
            yield block, (lambda hs: f"<blockquote>{chr(10).join(hs)}</blockquote>"), inline_html, "\n"
        else:
            block = []
            while i < len(rows) and rows[i].strip() and (not block or not starts_block(rows[i])):
                block.append((il(rows[i]), rows[i])); i += 1
            yield block, ident, inline_html, "\n"


def render(md):
    """Markdown -> [(html, plain)]: every html <= 4096 after escaping, tags balanced, split between blocks when it can.
    Never raises: on any internal error the text goes out escaped, in plain pieces."""
    try:
        return _render(clean(md))
    except Exception:
        md = clean(md)
        return [(esc(md[k:k + 800]), md[k:k + 800]) for k in range(0, len(md), 800) if md[k:k + 800].strip()]


def _render(md):
    out, cur_h, cur_p, glue = [], "", "", "\n\n"
    for blk in blocks(md):
        items, wrap, rerender, inner = blk[:4]
        for k, (h, p) in enumerate(pack(items, wrap, rerender, "\n")):
            sep = glue if k == 0 else inner
            if cur_h and (len(cur_h + sep + h) > HTML_MAX or len(cur_p + sep + p) > PLAIN_MAX):
                out.append((cur_h, cur_p)); cur_h, cur_p = "", ""
            cur_h, cur_p = (cur_h + sep + h, cur_p + sep + p) if cur_h else (h, p)
        glue = blk[4] if len(blk) > 4 else "\n\n"
    if cur_h:
        out.append((cur_h, cur_p))
    return out


def to_html(md):
    return "\n\n".join(h for h, _ in render(md))


OPTION = re.compile(r"\s*(\d+)[.)]\s+(.+)")


def keyboard(text):
    """Buttons for the numbered options of a question at the end of the message; otherwise removes the old ones."""
    rows = [r for r in text.rstrip().splitlines() if r.strip()]
    end = len(rows)
    while end > 0 and len(rows) - end < 2 and not OPTION.fullmatch(rows[end - 1]):
        end -= 1  # allows up to 2 lines after the list ("Altro: scrivi tu")
    start = end
    while start > 0 and OPTION.fullmatch(rows[start - 1]):
        start -= 1
    opts = [OPTION.fullmatch(r) for r in rows[start:end]]
    question = "?" in "\n".join(rows[max(0, start - 3):start])
    if len(opts) < 2 or not question or any(m[2].rstrip().endswith("?") for m in opts):
        return {"remove_keyboard": True}
    labels = [f"{m[1]}. {re.sub(r'[*`_]', '', m[2])}"[:60] for m in opts if not m[2].lower().startswith("altro")]
    return {"keyboard": [[{"text": b}] for b in labels], "one_time_keyboard": True,
            "resize_keyboard": True, "input_field_placeholder": "Scegli o scrivi"}


def post_official(token, chat, text, final=False):
    import urllib.error
    text = clean(text)[:200_000]  # same cap as build_mirror
    all_chunks = render(text)
    for k, (h, p) in enumerate(all_chunks):
        extra = {}
        if final and k == len(all_chunks) - 1:
            extra["reply_markup"] = json.dumps(keyboard(text))
        try:
            post_api(token, {"chat_id": chat, "text": h, "parse_mode": "HTML",
                          "link_preview_options": '{"is_disabled":true}', **extra})
        except urllib.error.HTTPError as e:
            if e.code != 400:
                raise
            post_api(token, {"chat_id": chat, "text": p, **extra})  # HTML refused: plain text (already <= 4000)


def post_api(token, fields):
    import urllib.parse, urllib.request
    urllib.request.urlopen(f"https://api.telegram.org/bot{token}/sendMessage",
                           urllib.parse.urlencode(fields).encode(), timeout=10)


def send_official(text, final):
    post_official(*config(), text, final)


def seen_copies(pos_file, new=()):
    """Keys of copies already sent (bounded file next to the position file): a retry must not repeat them."""
    try:
        with open(pos_file + ".peers") as f:
            keys = f.read().split()
    except OSError:
        keys = []
    if new:
        keys = (keys + list(new))[-500:]
        with open(pos_file + ".peers.tmp", "w") as f:
            f.write("\n".join(keys))
        os.replace(pos_file + ".peers.tmp", pos_file + ".peers")
    return set(keys)


def claim_pending(path, agent_id, pending):
    """Description of the oldest pending Agent call not yet given to another agent of this transcript ("" when none):
    parallel starts get different calls. Claims live in a bounded file next to the position file, under its own flock."""
    if not pending:
        return ""
    try:
        os.makedirs(STATE, exist_ok=True)
        base = os.path.join(STATE, os.path.basename(path) + ".agents")
        with open(base + ".lock", "a") as lock:  # lock file apart: the data file is replaced atomically
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                with open(base) as f:
                    claims = dict(json.loads(c) for c in f.read().splitlines() if c)  # agent id -> tool_use id, one [id, use] per line
            except (OSError, ValueError, TypeError):  # unreadable or corrupt: start over, rewritten at the next claim
                claims = {}
            use = claims.get(agent_id) or next((i for i, _ in pending if i not in claims.values()), None)
            if use and claims.get(agent_id) != use:
                claims.pop(agent_id, None)
                claims[agent_id] = use
                with open(base + ".tmp", "w") as t:
                    t.write("\n".join(json.dumps(c) for c in list(claims.items())[-200:]))
                    t.flush()
                    os.fsync(t.fileno())
                os.replace(base + ".tmp", base)
            return next((d for i, d in pending if i == use), "")
    except (OSError, ValueError):
        return pending[0][1]  # no state: the old behaviour


def agent_description(path, agent_id, agent_type):
    """Short label of a started subagent, nothing else of the transcript: the description of the Agent call whose async
    launch result names this agent, else the oldest Agent call without a result yet, else the agent type (cut to 60).
    shortcut: no retry when the launch result is not written yet; the unresulted call (usually the same one) stands in."""
    named, uses, done = {}, [], set()
    try:
        with open(path, "rb") as f:
            n = f.seek(0, 2)
            f.seek(max(0, n - 524288))  # shortcut: only the tail, a call older than 512 KB falls back to the agent type
            data = f.read()
            if n > 524288:
                data = data[data.find(b"\n") + 1:]  # skip the first partial line
        for _, e in transcript.parse(data) if transcript else ():  # broken module: no scan, the agent type stands in
            if e.get("isSidechain"):
                continue
            r = e.get("toolUseResult")
            if isinstance(r, dict) and isinstance(r.get("agentId"), str) and isinstance(r.get("description"), str):
                named[r["agentId"]] = r["description"]
            for b in transcript.blocks(e):
                if b.get("type") == "tool_use" and b.get("name") in ("Agent", "Task") and isinstance(b.get("input"), dict):
                    uses.append((b.get("id"), b["input"].get("description")))
                elif b.get("type") == "tool_result":
                    done.add(b.get("tool_use_id"))
    except OSError:
        pass
    d = named.get(agent_id) or claim_pending(path, agent_id, [(i, d) for i, d in uses if i not in done and isinstance(i, str) and i and isinstance(d, str)]) or agent_type or "agent"
    d = re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", d).strip()
    out, u = "", 0
    for c in d:  # 60 UTF-16 units (zod max counts them), never half a pair
        u += 2 if ord(c) > 0xFFFF else 1
        if u > 60:
            break
        out += c
    return out.strip() or "agent"


def send_agent(pid, event, start):
    """agent_start / agent_stop (R-93): best effort, never raises; ids only, no prompt or result text."""
    try:
        i = event.get("agent_id")
        if not isinstance(i, str) or not i or len(i) > 64:
            return
        msg = {"type": "mirror", "v": 1, "claudePid": pid, "kind": "agent_start" if start else "agent_stop", "agentId": i, "text": "", "parts": []}
        if start:
            msg["description"] = agent_description(event.get("transcript_path") or "", i, str(event.get("agent_type") or ""))
        send_mirror(socket_path(), msg)
    except Exception:
        pass


ASK_NATIVE = "AskUserQuestion"


def build_question(pid, event):
    """The `question` message (docs/architecture.md) from PreToolUse stdin, or None when it does not fit questionSchema
    (the hook cuts nothing: it drops the message, the dialog stays terminal-only)."""
    i, qs = event.get("tool_use_id"), (event.get("tool_input") or {}).get("questions")
    if not (isinstance(i, str) and 0 < len(i) <= 128 and isinstance(qs, list) and 0 < len(qs) <= 8):
        return None
    out = []
    for q in qs:
        if not isinstance(q, dict):
            return None
        text, head, multi, opts = q.get("question"), q.get("header", ""), q.get("multiSelect", False), q.get("options")
        if not (isinstance(text, str) and len(text) <= 2000 and isinstance(head, str) and len(head) <= 200
                and isinstance(multi, bool) and isinstance(opts, list) and 0 < len(opts) <= 8):
            return None
        os_ = []
        for o in opts:
            lab, desc = (o.get("label"), o.get("description")) if isinstance(o, dict) else (None, None)
            if not (isinstance(lab, str) and len(lab) <= 500 and (desc is None or isinstance(desc, str) and len(desc) <= 2000)):
                return None
            os_.append({"label": clean(lab)} | ({"description": clean(desc)} if desc is not None else {}))
        out.append({"question": clean(text), "header": clean(head), "multiSelect": multi, "options": os_})
    return {"type": "question", "v": 1, "claudePid": pid, "toolUseId": i, "questions": out}


def build_question_end(pid, event=None, tool_use_id=None):
    """`question_end` with the answers of PostToolUse stdin, or {rejected: true} for `tool_use_id`; None when it does not fit."""
    if tool_use_id is not None:
        return {"type": "question_end", "v": 1, "claudePid": pid, "toolUseId": tool_use_id, "rejected": True}
    i, ans = event.get("tool_use_id"), (event.get("tool_response") or {}).get("answers") if isinstance(event.get("tool_response"), dict) else None
    if not (isinstance(i, str) and 0 < len(i) <= 128 and isinstance(ans, dict) and len(ans) <= 8
            and all(isinstance(k, str) and len(k) <= 2000 and isinstance(v, str) and len(v) <= 20_000 for k, v in ans.items())):
        return None
    return {"type": "question_end", "v": 1, "claudePid": pid, "toolUseId": i, "answers": {clean(k): clean(v) for k, v in ans.items()}}


def wait_for_question(pid, event):
    """PermissionRequest for AskUserQuestion (mode ours): block until Telegram or the terminal settles the dialog."""
    q = build_question(pid, {**event, "tool_use_id": "-"})  # same limits as `question`; the event has no tool_use_id
    if q:
        import question_wait  # sibling module, found through the realpath inserted above
        msg = {"type": "question_wait", "v": 1, "claudePid": pid, "questions": q["questions"]}
        question_wait.serve(pid, event, msg, socket_path(), is_typed_prompt, lambda r: build_question_end(
            pid, {"tool_use_id": r["id"], "tool_response": {"answers": r["answers"]}}))


def send_question(pid, msg):
    """Best effort, never raises, never blocks beyond the 1 s socket timeout."""
    try:
        if msg:
            send_mirror(socket_path(), msg)
    except Exception:
        pass


def rejected_asks(entries, lo, hi, data):
    """tool_use ids of AskUserQuestion calls whose tool_result in entries (lo, hi] is an error (Esc: user-rejected)."""
    ids = []
    for off, e in transcript.span(entries, lo, hi):
        if e.get("type") != "user" or e.get("isSidechain"):
            continue
        for b in transcript.blocks(e):
            i = b.get("tool_use_id")
            if b.get("type") == "tool_result" and b.get("is_error") is True and isinstance(i, str) and i not in ids and any(
                    u.get("type") == "tool_use" and u.get("id") == i and u.get("name") == ASK_NATIVE
                    for prev in transcript.lines_before(data, off, i) for u in transcript.blocks(prev)):
                ids.append(i)
    return ids


def send_status(pid, tool):
    """Live status (R-43): best effort, never raises."""
    try:
        tool = re.sub(r"[\x00-\x1f\x7f-\x9f]", "", str(tool or ""))[:64]
        if tool:
            send_mirror(socket_path(), {"type": "mirror", "v": 1, "claudePid": pid, "kind": "status", "tool": tool, "text": "", "parts": []})
    except Exception:
        pass


def send_ours(pid):
    def send(text, final, peer=False, reply=None, edited=False):
        msg = build_mirror(pid, "final" if final else "progress", text, final)
        if edited:
            msg["edited"] = True
        if peer:
            msg["peerTurn"] = True
        if reply:
            msg["replyTo"] = reply
        if not send_mirror(socket_path(), msg):
            raise OSError("router unreachable")  # position not advanced: retried at the next hook
    return send


def send_peer(pid):
    def send(dir_, name, text):
        msg = {"type": "mirror", "v": 1, "claudePid": pid, "kind": "peer", "dir": dir_, "name": name[:200], "text": clean(text)[:200_000], "parts": []}
        while len(line(msg)) > 1_000_000:
            msg["text"] = msg["text"][: len(msg["text"]) * 9 // 10]
        return bool(send_mirror(socket_path(), msg))  # False: not marked seen, retried at the next hook
    return send


def prune_state(days=30):
    """Best effort, at most once a day: drop state files untouched for `days` days."""
    try:
        stamp = os.path.join(STATE, ".pruned")
        now = time.time()
        if now - os.path.getmtime(stamp) < 86400:
            return
    except OSError:
        pass
    try:
        with open(stamp, "w"):
            pass
        for n in os.listdir(STATE):
            try:
                p = os.path.join(STATE, n)
                if n != ".pruned" and now - os.path.getmtime(p) > days * 86400:
                    os.unlink(p)
            except OSError:
                continue
    except OSError:
        pass


def read_more(path, data):
    """(data, old_end): `data` (complete lines only) grown by what was appended since; the whole file when it
    shrank or its last 4 KiB no longer match the file (rewritten or rotated)."""
    with open(path, "rb") as f:
        if data:
            k = min(4096, len(data))
            f.seek(len(data) - k)
            if f.read(k) == data[-k:]:
                tail = f.read()
                return data + tail[:tail.rfind(b"\n") + 1], len(data)
            f.seek(0)
        whole = f.read()
    return whole[:whole.rfind(b"\n") + 1], 0  # complete lines only


def load(path, pos, stop, ours, send):
    """(entries, turn, start, end, earlier, data) of what is new in the transcript, or None when there is nothing to send.
    At Stop the last text may not be in the transcript yet: wait for it (the hook is async)."""
    data, entries, earlier = b"", [], None
    if stop:
        for t in range(10):
            data, old_end = read_more(path, data)
            if old_end == 0:
                entries = []
            entries += transcript.parse(data, old_end, len(data))
            turn = transcript.summarize(entries)
            if turn.ended_on_text or t == 9:
                break
            time.sleep(1)
        end = len(data)
        start = int(pos) if pos else turn.last_prompt
    else:  # PostToolUse and the like: parse only what is new
        turn = None
        with open(path, "rb") as f:
            if os.fstat(f.fileno()).st_size == 0:
                return None
            # mapped, not read: only the pages parsed (the new span, windows) are touched; offsets stay absolute
            # shortcut: a transcript truncated while mapped kills this hook with SIGBUS; they are append-only
            data = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        end = data.rfind(b"\n") + 1  # complete lines only
        if pos:
            start = int(pos)
            if end <= start:
                return None
            entries = transcript.parse(data, start, end)
            head = []  # bytes.rfind is ~20x faster than mmap.rfind: one copy of data[:start], made only if a search needs it
            earlier = lambda needle: transcript.lines_before(head[0] if head else head.append(data[:start]) or head[0], start, needle)  # only if a SendMessage result needs it
        else:  # first time in this session: start from the last prompt, not from the whole history
            entries = transcript.parse(data, 0, end)
            start = transcript.summarize(entries).last_prompt
    if end <= start:
        if stop and ours:  # nothing new (interrupted turn): an empty final ends the typing indicator
            send("", True)
        return None
    return entries, turn, start, end, earlier, data


def send_copies(peer, pos_file, entries, start, end, earlier):
    """Peer copies first; each sent once even when the final fails and the hook retries. True when one failed."""
    seen, fresh, failed = seen_copies(pos_file), [], False
    for off, e in transcript.span(entries, start, end):
        if (p := transcript.peer_in(e)) and f"i{off}" not in seen:
            if peer("in", p[0], p[1]) is not False:
                fresh.append(f"i{off}")
            else:
                failed = True
    for k, n, t in transcript.peer_out(entries, start, earlier):
        if f"o{k}" not in seen:
            if peer("out", n, t) is not False:
                fresh.append(f"o{k}")
            else:
                failed = True
    if fresh:
        seen_copies(pos_file, fresh)
    return failed


def send_texts(lock, send, ours, stop, turn, entries, start, end, copy_failed):
    send_final = send
    if ours and stop:
        extra = (True,) if turn.peer_started else ()
        if (rt := turn.reply_to):
            extra = (bool(extra), rt)  # positional: send(text, final, peer, reply)
        ed = {"edited": True} if transcript.edited(transcript.span(entries, turn.start, end)) else {}
        if extra or ed:
            send_final = lambda t, f: send(t, f, *extra, **ed) if f else send(t, f)
    current = max(start, turn.last_prompt) if stop else start
    if current > start:  # leftovers of earlier turns (failed send): silent progress first
        left = transcript.span(entries, start, current)
        old = transcript.texts(left)
        if old:
            send("\n\n".join(old), False)
        start = save_pos(lock, current)
    new = transcript.texts(transcript.span(entries, start, end))
    sent_any = bool(new) or (stop and ours)
    if new:
        send_final("\n\n".join(new), stop)
    elif stop and ours:  # tool-only turn: no text, but the turn ended
        send_final("", True)
    # a failed copy retries next run only when nothing was sent here (never resend a final)
    if sent_any or not copy_failed:
        save_pos(lock, end)


def relay(event, send, ours=False, peer=None, on_rejected=None):
    if transcript is None:
        raise _import_error  # only relaying needs it: prompts, subagent events and status work without
    path, stop = event["transcript_path"], event.get("hook_event_name") == "Stop"
    os.makedirs(STATE, exist_ok=True)
    if stop:
        prune_state()
    pos_file = os.path.join(STATE, os.path.basename(path) + ".pos")
    with open(pos_file, "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)  # parallel hooks: one send per text, in order
        lock.seek(0)
        if not (loaded := load(path, lock.read().strip(), stop, ours, send)):
            return
        entries, turn, start, end, earlier, data = loaded
        if on_rejected:
            try:
                for i in rejected_asks(entries, start, end, data):
                    on_rejected(i)
            except Exception:
                pass  # never in the way of the text relay
        failed = send_copies(peer, pos_file, entries, start, end, earlier) if peer else False
        send_texts(lock, send, ours, stop, turn, entries, start, end, failed)


def save_pos(lock, pos):
    lock.seek(0)
    lock.truncate()
    lock.write(str(pos))
    lock.flush()
    return pos


HARNESS_PROMPT = re.compile(r"^(<(channel|agent-message|task-notification|system-reminder)[\s>]|Another Claude session sent a message:)")


def is_typed_prompt(p):
    """False for prompts the harness injects (channel messages, task notices, subagent hand-backs)."""
    return bool(p) and not HARNESS_PROMPT.match(p)


def main():
    found = find_mode()
    if not found:
        return
    mode, pid = found
    event = json.load(sys.stdin)
    name = event.get("hook_event_name")
    if name == "PermissionRequest":  # never any output for another tool or mode
        if mode == "ours" and event.get("tool_name") == ASK_NATIVE:
            wait_for_question(pid, event)
    elif name in ("SubagentStart", "SubagentStop"):
        if mode == "ours":
            send_agent(pid, event, name == "SubagentStart")
    elif mode == "official":
        if name not in ("UserPromptSubmit", "PreToolUse"):
            relay(event, send_official)
    elif name == "PreToolUse":
        if event.get("tool_name") == ASK_NATIVE:  # print nothing, no relay: the dialog is waiting
            send_question(pid, build_question(pid, event))
    elif name == "UserPromptSubmit":
        p = (event.get("prompt") or "").strip()
        if is_typed_prompt(p):
            send_mirror(socket_path(), build_mirror(pid, "prompt", p))
    else:
        if name == "PostToolUse":
            send_status(pid, event.get("tool_name"))
            if event.get("tool_name") == ASK_NATIVE:
                send_question(pid, build_question_end(pid, event))
        relay(event, send_ours(pid), True, send_peer(pid), lambda i: send_question(pid, build_question_end(pid, tool_use_id=i)))


if __name__ == "__main__":
    gc.disable()  # short-lived process: the cyclic GC only costs time on a big transcript (about 25%)
    try:
        main()
    except Exception as e:  # the mirror must never block the session
        print(f"telegram-mirror: {e}", file=sys.stderr)
