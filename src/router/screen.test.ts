import { expect, spyOn, test } from "bun:test";
import type { CallbackQuery } from "grammy/types";
import { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";
import { createScreen, NO_CHATS, render } from "./screen.ts";
import type { TerminalDeps } from "./terminal.ts";

const GROUP = -1001;
const sess = (threadId: number, pane: string, o: Partial<Session> = {}) =>
  ({
    claudePid: 1000 + threadId,
    projectDir: "/p",
    tmuxSocket: "/tmp/s",
    tmuxPane: pane,
    identity: { starttime: 1 },
    conn: { id: 1, send() {}, close() {} },
    threadId,
    topicName: `chat${threadId}`,
    startedAt: 0,
    lastActivity: 0,
    ...o,
  }) as Session;

function setup(
  sessions: Session[],
  screens: Record<string, string>,
  stop?: (s: Session) => void,
) {
  const calls: { m: string; a: unknown[] }[] = [];
  const rec =
    (m: string, ret: unknown = { message_id: 7 }) =>
    (...a: unknown[]) => {
      calls.push({ m, a });
      return Promise.resolve(ret);
    };
  const api = {
    sendMessage: rec("sendMessage"),
    sendDocument: rec("sendDocument"),
    editMessageText: rec("editMessageText"),
    answerCallbackQuery: rec("answerCallbackQuery", true),
  };
  const dead = new Set<Session>();
  const captured: string[][] = [];
  const terminal: TerminalDeps = {
    procRoot: "/nonexistent",
    isLive: () => true,
    run: async (argv) => {
      captured.push(argv);
      if (argv.includes("display-message"))
        return `${sessions.find((s) => s.tmuxPane === argv[argv.indexOf("-t") + 1])?.claudePid}\n`;
      return screens[argv[argv.indexOf("-t") + 1] as string] ?? "";
    },
  };
  // pid === pane pid: verifyPane walks from claudePid and finds it at once
  const s2 = sessions.map((s) => s);
  const screen = createScreen(
    {
      api: api as never,
      queue: createPacedQueue({ perMinute: 1000 }),
      groupChatId: GROUP,
    },
    {
      registry: {
        byThread: (n) => s2.find((s) => s.threadId === n),
        all: () => s2,
        isLive: (s) => !dead.has(s),
      },
      terminal,
      now: () => new Date(2026, 11, 8, 10, 42).getTime(),
      stop,
    },
  );
  return { screen, calls, captured, api, dead, terminal };
}
const cb = (a: string, t: number, pid = 1000 + t) =>
  [q(`t:${a}:${t}:${pid}`, t), GROUP, ["t", a, String(t), String(pid)]] as [
    CallbackQuery,
    number,
    string[],
  ];
const by = <T extends { m: string }>(calls: T[], m: string) =>
  calls.filter((c) => c.m === m);
const q = (data: string, thread?: number) =>
  ({
    id: "q1",
    data,
    from: { id: 1 },
    message: { message_id: 55, chat: { id: GROUP }, message_thread_id: thread },
  }) as unknown as CallbackQuery;

test("render: trailing blank lines trimmed, html escaped, empty screen", () => {
  expect(render("a <b> & c\n\n   \n")).toEqual({
    html: "<pre>a &lt;b&gt; &amp; c</pre>",
  });
  expect(render("\n\n").html).toBe("<pre>(schermo vuoto)</pre>");
});

test("render: 6000 characters -> the tail that fits and the full text", () => {
  const full = Array.from(
    { length: 600 },
    (_, i) => `line${String(i).padStart(4, "0")}`,
  ).join("\n");
  const r = render(full);
  expect(r.full).toBe(full);
  const body = r.html.slice(5, -6);
  expect(body.length).toBeLessThanOrEqual(4096);
  expect(full.endsWith(body)).toBe(true);
  expect(body.startsWith("line")).toBe(true);
});

test("post: silent <pre> in the topic with the refresh button; capture argv has no -S and no -e", async () => {
  const h = setup([sess(11, "%1")], { "%1": "hello\n\n" });
  await h.screen.post(sess(11, "%1"), 11);
  const [m] = by(h.calls, "sendMessage");
  expect(m?.a[1]).toBe("🖼 <b>Terminale</b> · chat11 · 10:42\n<pre>hello</pre>");
  const o = m?.a[2] as Record<string, unknown>;
  expect(o).toMatchObject({
    disable_notification: true,
    message_thread_id: 11,
    parse_mode: "HTML",
  });
  expect(JSON.stringify(o.reply_markup)).toContain("t:r:11:1011");
  const cap = h.captured.find((a) => a.includes("capture-pane")) as string[];
  expect(cap).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "capture-pane",
    "-p",
    "-J",
    "-t",
    "%1",
  ]);
});

test("post: over 4096 characters also sends the full .txt, silently", async () => {
  const h = setup([sess(11, "%1")], { "%1": "x\n".repeat(3000) });
  await h.screen.post(sess(11, "%1"), 11);
  expect(by(h.calls, "sendMessage")).toHaveLength(1);
  const d = by(h.calls, "sendDocument");
  expect(d).toHaveLength(1);
  expect(d[0]?.a[2]).toMatchObject({
    disable_notification: true,
    message_thread_id: 11,
  });
});

test("refresh edits the same message id; a tap on a dead thread answers «chat non attiva»", async () => {
  const h = setup([sess(11, "%1")], { "%1": "now" });
  await h.screen.onCallback(...cb("r", 11));
  await Bun.sleep(15);
  const e = by(h.calls, "editMessageText")[0];
  expect(e?.a.slice(0, 3)).toEqual([
    GROUP,
    55,
    "🖼 <b>Terminale</b> · chat11 · 10:42\n<pre>now</pre>",
  ]);
  expect(by(h.calls, "sendMessage")).toHaveLength(0);
  await h.screen.onCallback(...cb("r", 99));
  expect(by(h.calls, "answerCallbackQuery").at(-1)?.a[1]).toEqual({
    text: "chat non attiva",
  });
});

test("refresh of a long capture edits with the tail and posts the .txt", async () => {
  const h = setup([sess(11, "%1")], { "%1": "y\n".repeat(3000) });
  await h.screen.onCallback(...cb("r", 11));
  await Bun.sleep(15);
  expect(by(h.calls, "editMessageText")).toHaveLength(1);
  expect(by(h.calls, "sendDocument")).toHaveLength(1);
});

test("General picker: one button per active chat; a tap posts that chat in General; no chat", async () => {
  const h = setup([sess(11, "%1"), sess(12, "%2")], {
    "%1": "one",
    "%2": "two",
  });
  await h.screen.picker();
  const kb = JSON.stringify(
    (
      by(h.calls, "sendMessage")[0]?.a[2] as
        | { reply_markup: unknown }
        | undefined
    )?.reply_markup,
  );
  expect(kb).toContain("t:p:11");
  expect(kb).toContain("t:p:12");
  expect(kb).toContain("chat12");
  await h.screen.onCallback(q("t:p:12"), GROUP, ["t", "p", "12"]);
  await Bun.sleep(15);
  const m = by(h.calls, "sendMessage")[1];
  expect(m?.a[1]).toBe("🖼 <b>Terminale</b> · chat12 · 10:42\n<pre>two</pre>");
  expect(m?.a[2]).not.toHaveProperty("message_thread_id");
  expect(JSON.stringify(m?.a[2])).toContain("t:r:12:1012");
  const none = setup([], {});
  await none.screen.picker();
  expect(by(none.calls, "sendMessage")[0]?.a[1]).toBe(NO_CHATS);
});

test("a pane that is not the chat's is never captured; logs never hold the capture", async () => {
  const err = spyOn(process.stderr, "write").mockImplementation(() => true);
  const h = setup([sess(11, "%1", { identity: undefined })], {
    "%1": "SECRET-SCREEN",
  });
  await h.screen.post(sess(11, "%1", { identity: undefined }), 11);
  expect(h.captured.some((a) => a.includes("capture-pane"))).toBe(false);
  const ok = setup([sess(11, "%1")], { "%1": "SECRET-SCREEN" });
  await ok.screen.post(sess(11, "%1"), 11);
  const logged = err.mock.calls.map((c) => String(c[0])).join("");
  expect(logged).not.toContain("SECRET");
  err.mockRestore();
});

test("t:s runs stop for that thread's session only; t:n posts a new capture in that topic", async () => {
  const stopped: number[] = [];
  const a = sess(1, "%1");
  const b = sess(2, "%2");
  const u = setup([a, b], { "%1": "AAA", "%2": "BBB" }, (s) =>
    stopped.push(s.claudePid),
  );
  await u.screen.onCallback(...cb("s", 1));
  expect(stopped).toEqual([a.claudePid]);
  await u.screen.onCallback(...cb("n", 2));
  await Bun.sleep(15);
  const sends = by(u.calls, "sendMessage");
  expect(sends).toHaveLength(1);
  expect(String(sends[0]?.a[1])).toContain("BBB");
  expect(
    ((sends[0] as { a: unknown[] }).a[2] as { message_thread_id: number })
      .message_thread_id,
  ).toBe(2);
  await u.screen.onCallback(...cb("s", 9)); // unknown thread
  expect(stopped).toHaveLength(1);
});

const answers = (h: { calls: { m: string; a: unknown[] }[] }) =>
  by(h.calls, "answerCallbackQuery").map((c) => c.a[1]);

test("r/s/n: stale pid, dead or disconnected session, foreign chat, unknown action and bad ids never act", async () => {
  const stopped: number[] = [];
  const a = sess(1, "%1");
  const h = setup([a], { "%1": "AAA" }, (x) => stopped.push(x.claudePid));
  await h.screen.onCallback(...cb("s", 1, 4242)); // an earlier chat's button on a reused topic
  await h.screen.onCallback(...cb("n", 1, 4242));
  await h.screen.onCallback(...cb("r", 1, 4242));
  h.dead.add(a);
  await h.screen.onCallback(...cb("s", 1));
  h.dead.delete(a);
  a.conn = null;
  await h.screen.onCallback(...cb("n", 1));
  a.conn = { id: 1, send() {}, close() {} } as never;
  await h.screen.onCallback(q("t:s:1:1001", 1), -5, ["t", "s", "1", "1001"]); // foreign chat
  await h.screen.onCallback(...cb("x", 1)); // unknown action
  await h.screen.onCallback(q("t:s:0x1", 1), GROUP, ["t", "s", "0x1", "1001"]);
  expect(stopped).toEqual([]);
  expect(by(h.calls, "sendMessage")).toHaveLength(0);
  expect(by(h.calls, "editMessageText")).toHaveLength(0);
  expect(
    answers(h).filter(
      (x) => (x as { text?: string })?.text === "chat non attiva",
    ),
  ).toHaveLength(7);
});

test("render: a tail cut inside a surrogate pair starts clean; header reserve is honoured; exactly 4096 is not cut", () => {
  const r = render(`😀${"a".repeat(4095)}`);
  expect(r.full).toBeDefined();
  expect(/^<pre>[\udc00-\udfff]/.test(r.html)).toBe(false);
  expect(render("a".repeat(4096)).full).toBeUndefined();
  expect(render("a".repeat(4096), 10).full).toBeDefined();
});

test("a refresh answers the tap with «non riesco a leggere» (toast, no message) when the pane cannot be read", async () => {
  const s = sess(2, "%9");
  s.tmuxPane = undefined as never;
  const h2 = setup([s], {});
  await h2.screen.onCallback(...cb("r", 2));
  expect(by(h2.calls, "sendMessage")).toHaveLength(0);
  expect(
    answers(h2).some(
      (x) =>
        (x as { text?: string })?.text ===
        "non riesco a leggere il terminale di questa chat",
    ),
  ).toBe(true);
});

test("General picker lists only live chats with a topic", async () => {
  const a = sess(11, "%1");
  const b = sess(12, "%2");
  const c = sess(13, "%3", { threadId: null as never });
  const h = setup([a, b, c], {});
  h.dead.add(b);
  await h.screen.picker();
  const kb = JSON.stringify(
    (
      (by(h.calls, "sendMessage")[0] as { a: unknown[] }).a[2] as {
        reply_markup: unknown;
      }
    ).reply_markup,
  );
  expect(kb).toContain("t:p:11");
  expect(kb).not.toContain("t:p:12");
  expect(kb).not.toContain("t:p:13");
});

test("a slow capture does not hold the update: the callback is answered before it finishes", async () => {
  const h = setup([sess(11, "%1")], { "%1": "now" });
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const run = h.terminal.run;
  h.terminal.run = async (argv, ...rest) => {
    if (argv.includes("capture-pane")) await gate;
    return run(argv, ...rest);
  };
  await Promise.race([
    h.screen.onCallback(...cb("n", 11)),
    Bun.sleep(500).then(() => Promise.reject(new Error("held the update"))),
  ]);
  expect(by(h.calls, "answerCallbackQuery")).toHaveLength(1);
  expect(by(h.calls, "sendMessage")).toHaveLength(0);
  release();
  await Bun.sleep(30);
  expect(by(h.calls, "sendMessage")).toHaveLength(1);
});

test("a refused post goes to the thread it was asked for", async () => {
  const s = sess(2, "%9");
  s.tmuxPane = undefined as never;
  const h = setup([s], {});
  await h.screen.post(s, 2);
  const m = by(h.calls, "sendMessage")[0];
  expect(m?.a[2]).toMatchObject({ parse_mode: "HTML" });
  expect(m?.a[1]).toBe(
    "⚠️ <b>Terminale</b>: non riesco a leggere il terminale di questa chat",
  );
  expect(
    (m?.a[2] as { message_thread_id?: number } | undefined)?.message_thread_id,
  ).toBe(2);
});
