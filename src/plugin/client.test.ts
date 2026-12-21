import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Conn } from "../router/conn.ts";
import { type SocketServer, startSocketServer } from "../router/socket.ts";
import type { PluginMessage, RouterMessage } from "../shared/protocol.ts";
import { waitFor } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import {
  createRouterClient,
  helloFromEnv,
  type RouterClient,
} from "./client.ts";

const dir = tmpDir("tgc-");
const path = join(dir, "r.sock");
const hello = { claudePid: 4242, projectDir: "/proj" };

let server: SocketServer | undefined;
let hung: ReturnType<typeof Bun.listen> | undefined;
let clients: RouterClient[] = [];
let conns: Conn[] = [];
let msgs: PluginMessage[] = [];
let connections = 0;
let onMsg: (c: Conn, m: PluginMessage) => void = () => {};

const startServer = async () => {
  server = await startSocketServer(path, {
    onMessage(c, m) {
      msgs.push(m);
      onMsg(c, m);
    },
    onClose() {},
  });
};
const welcome: RouterMessage = {
  type: "welcome",
  topicName: "t",
  threadId: 7,
  chatId: "-100",
};
const answerHello = (c: Conn, m: PluginMessage) => {
  if (m.type === "hello") {
    connections++;
    c.send(welcome);
  }
};
const mk = (extra: Partial<Parameters<typeof createRouterClient>[0]> = {}) => {
  const connected: boolean[] = [];
  const inbound: [string, Record<string, string>][] = [];
  const c = createRouterClient({
    socketPath: path,
    hello,
    retryMs: 50,
    timeoutMs: 100,
    events: {
      onInbound: (content, meta) => inbound.push([content, meta]),
      onPermission() {},
      onConnected: (i) => connected.push(i.afterDown),
    },
    ...extra,
  });
  clients.push(c);
  return { c, connected, inbound };
};

afterEach(async () => {
  for (const c of clients) c.stop();
  clients = [];
  await server?.stop();
  server = undefined;
  hung?.stop(true);
  hung = undefined;
  msgs = [];
  conns = [];
  connections = 0;
  onMsg = () => {};
});
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

describe("helloFromEnv", () => {
  const cases: [string, Record<string, string>, object][] = [
    ["defaults", {}, { claudePid: 9, projectDir: "/cwd" }],
    [
      "valid",
      {
        CLAUDE_PID: "9",
        CLAUDE_PROJECT_DIR: "/p",
        CLAUDE_CODE_SESSION_ID: "s1",
        TMUX: "/tmp/tmux-1/default,123,0",
        TMUX_PANE: "%12",
      },
      {
        claudePid: 9,
        projectDir: "/p",
        sessionId: "s1",
        tmuxSocket: "/tmp/tmux-1/default",
        tmuxPane: "%12",
      },
    ],
    [
      "invalid dropped",
      {
        CLAUDE_PID: "abc",
        CLAUDE_PROJECT_DIR: "rel/dir",
        TMUX: "rel,1,0",
        TMUX_PANE: "12",
      },
      { claudePid: 9, projectDir: "/cwd" },
    ],
    [
      "200-char session id dropped, newline dir -> cwd",
      {
        CLAUDE_CODE_SESSION_ID: "s".repeat(200),
        CLAUDE_PROJECT_DIR: "/a\nb",
        TMUX: "/a\nb,1,0",
      },
      { claudePid: 9, projectDir: "/cwd" },
    ],
    [
      "inherited CLAUDE_PID different from ppid is ignored",
      { CLAUDE_PID: "12" },
      { claudePid: 9, projectDir: "/cwd" },
    ],
    [
      "zero pid, bad pane",
      { CLAUDE_PID: "0", TMUX_PANE: "%x" },
      { claudePid: 9, projectDir: "/cwd" },
    ],
  ];
  test("no valid project dir: undefined", () =>
    expect(
      helloFromEnv({ CLAUDE_PROJECT_DIR: "/a\tb" }, "/c\nwd", 9),
    ).toBeUndefined());
  for (const [name, env, want] of cases)
    test(name, () =>
      expect(helloFromEnv(env, "/cwd", 9)).toEqual(want as never),
    );
});

describe("router client", () => {
  test("no hello: never connects, every call answers at once", async () => {
    const c = createRouterClient({
      socketPath: join(dir, "none.sock"),
      hello: undefined,
      events: { onInbound() {}, onPermission() {}, onConnected() {} },
    });
    c.start();
    const r = await c.call("reply", {});
    expect(r).toEqual({
      ok: false,
      error: expect.stringContaining("control characters"),
    });
    expect(connections).toBe(0);
    c.stop();
  });

  test("router absent: start does not throw, call fails at once", async () => {
    const { c } = mk();
    c.start();
    const t = Date.now();
    const r = await c.call("reply", {});
    expect(Date.now() - t).toBeLessThan(500);
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain("router not running");
  });

  test("clean first connect: hello received, afterDown false", async () => {
    onMsg = answerHello;
    await startServer();
    const { c, connected } = mk();
    c.start();
    await waitFor(() => connected.length === 1);
    expect(connected).toEqual([false]);
    expect(c.connected).toBe(true);
    expect(msgs[0]).toEqual({ type: "hello", v: 1, ...hello });
  });

  test("router starts later: connects with afterDown true", async () => {
    const { c, connected } = mk();
    c.start();
    await Bun.sleep(120);
    onMsg = answerHello;
    await startServer();
    await waitFor(() => connected.length === 1);
    expect(connected).toEqual([true]);
  });

  test("call resolves with the router result", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      if (m.type === "tool")
        c.send({ type: "result", id: m.id, ok: true, text: "sent" });
    };
    await startServer();
    const { c, connected } = mk();
    c.start();
    await waitFor(() => connected.length === 1);
    expect(await c.call("reply", { chat_id: "1", text: "x" })).toEqual({
      ok: true,
      text: "sent",
    });
  });

  test("no answer: timeout error; late result is ignored", async () => {
    let tool: { c: Conn; id: string } | undefined;
    onMsg = (c, m) => {
      answerHello(c, m);
      if (m.type === "tool") tool = { c, id: m.id };
    };
    await startServer();
    const { c, connected } = mk();
    c.start();
    await waitFor(() => connected.length === 1);
    const r = await c.call("reply", {});
    expect(r).toEqual({
      ok: false,
      error: "router did not answer within 0.1 s",
    });
    await waitFor(() => tool !== undefined);
    tool?.c.send({ type: "result", id: tool.id, ok: true, text: "late" });
    expect(await c.call("react", {})).toMatchObject({ ok: false }); // still works, no throw
    expect(c.connected).toBe(true);
  });

  test("inbound delivered; invalid lines ignored", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    const { c, connected, inbound } = mk();
    c.start();
    await waitFor(() => connected.length === 1);
    // raw garbage through a second raw send path: use a valid-JSON-but-invalid-schema message
    (conns[0] as unknown as { send(m: unknown): void }).send({ type: "bogus" });
    conns[0]?.send({ type: "inbound", content: "hi", meta: { a: "b" } });
    await waitFor(() => inbound.length === 1);
    expect(inbound[0]).toEqual(["hi", { a: "b" }]);
    expect(c.connected).toBe(true);
  });

  test("connection closed by router: pending call lost, reconnect with afterDown true", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      if (m.type === "tool") c.close();
    };
    await startServer();
    const { c, connected } = mk({ stableMs: 0 });
    c.start();
    await waitFor(() => connected.length === 1);
    const r = await c.call("reply", {});
    expect(r).toEqual({ ok: false, error: "router connection lost" });
    await waitFor(() => connected.length === 2, 1000);
    expect(connected).toEqual([false, true]);
  });

  test("refused: keeps retrying, calls get the reason", async () => {
    let n = 0;
    onMsg = (c, m) => {
      if (m.type !== "hello") return;
      n++;
      c.send({ type: "refused", reason: "no topic" });
      c.close();
    };
    await startServer();
    const { c } = mk();
    c.start();
    await waitFor(() => n >= 2, 1000);
    const r = await c.call("reply", {});
    expect(r).toEqual({
      ok: false,
      error: "router refused this chat: no topic",
    });
  });

  test("bye reaches the router and stops reconnecting", async () => {
    onMsg = answerHello;
    await startServer();
    const { c, connected } = mk();
    c.start();
    await waitFor(() => connected.length === 1);
    await c.bye();
    await waitFor(() => msgs.some((m) => m.type === "bye"));
    const before = connections;
    await Bun.sleep(200);
    expect(connections).toBe(before);
    expect(c.connected).toBe(false);
  });

  test("bye: hung router that welcomed and never reads resolves < 700 ms, pending call settles", async () => {
    const got: string[] = [];
    hung = Bun.listen({
      unix: path,
      socket: {
        open(sk) {
          sk.pause(); // never reads, never answers
          sk.write(`${JSON.stringify(welcome)}\n`);
        },
        data(_s, d) {
          got.push(d.toString());
        },
      },
    });
    const { c } = mk({ timeoutMs: 5000 });
    c.start();
    await waitFor(() => c.connected);
    const call = c.call("reply", {});
    const t = Date.now();
    await c.bye();
    expect(Date.now() - t).toBeLessThan(700);
    expect(await call).toMatchObject({ ok: false });
  });

  test("bye is not sent when never welcomed", async () => {
    onMsg = () => {}; // hello is never answered
    await startServer();
    const { c } = mk({ helloTimeoutMs: 5000 });
    c.start();
    await waitFor(() => msgs.some((m) => m.type === "hello"));
    await c.bye();
    await Bun.sleep(50);
    expect(msgs.some((m) => m.type === "bye")).toBe(false);
  });

  test("no welcome within helloTimeoutMs: socket dropped and retried; calls meanwhile answer at once without writing", async () => {
    onMsg = (c, m) => {
      if (m.type === "hello" && ++connections >= 2) c.send(welcome);
    };
    await startServer();
    const { c, connected } = mk({ helloTimeoutMs: 100 });
    c.start();
    await waitFor(() => msgs.length === 1);
    const t = Date.now();
    const r = await c.call("reply", {});
    expect(Date.now() - t).toBeLessThan(50);
    expect((r as { error: string }).error).toContain("connecting");
    await Bun.sleep(10);
    expect(msgs.some((m) => m.type === "tool")).toBe(false);
    await waitFor(() => connected.length === 1);
    expect(connected).toEqual([true]);
  });

  test("flapping router: notice at most once", async () => {
    onMsg = (c, m) => {
      if (m.type !== "hello") return;
      connections++;
      c.send(welcome);
      c.close();
    };
    await startServer();
    const { c, connected } = mk({ retryMs: 10, stableMs: 1000 });
    c.start();
    await waitFor(() => connected.length >= 6);
    expect(connected.filter(Boolean).length).toBeLessThanOrEqual(1);
  });

  test("long-lived connection lost then restored: afterDown true", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    const { c, connected } = mk({ stableMs: 30 });
    c.start();
    await waitFor(() => connected.length === 1);
    await Bun.sleep(50);
    conns[0]?.close();
    await waitFor(() => connected.length === 2);
    expect(connected).toEqual([false, true]);
    await Bun.sleep(50);
    conns[1]?.close();
    await waitFor(() => connected.length === 3);
    expect(connected).toEqual([false, true, true]);
  });

  test("refused then welcome: afterDown true", async () => {
    onMsg = (c, m) => {
      if (m.type !== "hello") return;
      if (++connections === 1) {
        c.send({ type: "refused", reason: "no" });
        c.close();
      } else c.send(welcome);
    };
    await startServer();
    const { c, connected } = mk({ stableMs: 100000 });
    c.start();
    await waitFor(() => connected.length === 1);
    expect(connected).toEqual([true]);
  });

  test("refused, then router stopped: call says router not running", async () => {
    onMsg = (c, m) => {
      if (m.type !== "hello") return;
      c.send({ type: "refused", reason: "no topic" });
      c.close();
    };
    await startServer();
    const { c } = mk();
    c.start();
    await waitFor(() => msgs.length >= 1);
    await Bun.sleep(10);
    await server?.stop();
    server = undefined;
    let err = "";
    for (let i = 0; i < 100 && !err.includes("router not running"); i++) {
      await Bun.sleep(20);
      err = ((await c.call("reply", {})) as { error: string }).error;
    }
    expect(err).toContain("router not running");
  });

  test("huge args: refused at once, nothing written; large-but-allowed survives backpressure", async () => {
    const lines: string[] = [];
    let sk: Bun.Socket<unknown> | undefined;
    let buf = "";
    hung = Bun.listen({
      unix: path,
      socket: {
        open(k) {
          sk = k;
          k.write(`${JSON.stringify(welcome)}\n`);
          k.pause();
        },
        data(_s, d) {
          buf += d.toString();
          let i = buf.indexOf("\n");
          while (i >= 0) {
            lines.push(buf.slice(0, i));
            buf = buf.slice(i + 1);
            i = buf.indexOf("\n");
          }
        },
      },
    });
    const { c } = mk({ timeoutMs: 5000 });
    c.start();
    await waitFor(() => c.connected);
    const big = await c.call("reply", { text: "x".repeat(2 * 1024 * 1024) });
    expect(big).toEqual({ ok: false, error: "arguments too large" });
    const call = c.call("reply", { text: "y".repeat(900 * 1024) });
    await Bun.sleep(30); // router paused: write is partial
    sk?.resume();
    await waitFor(() => lines.some((l) => l.includes('"tool"')));
    const tool = JSON.parse(lines.find((l) => l.includes('"tool"')) as string);
    expect(tool.args.text.length).toBe(900 * 1024);
    expect(lines.filter((l) => l.includes('"tool"')).length).toBe(1);
    sk?.write(
      `${JSON.stringify({ type: "result", id: tool.id, ok: true, text: "k" })}\n`,
    );
    expect(await call).toEqual({ ok: true, text: "k" });
  });

  test("stop() while down: a router that appears later gets no connection", async () => {
    const { c } = mk({ retryMs: 30 });
    c.start();
    await Bun.sleep(60);
    c.stop();
    onMsg = answerHello;
    await startServer();
    await Bun.sleep(150);
    expect(connections).toBe(0);
  });

  test("bye() while down: no connection afterwards", async () => {
    const { c } = mk({ retryMs: 30 });
    c.start();
    await Bun.sleep(60);
    await c.bye();
    onMsg = answerHello;
    await startServer();
    await Bun.sleep(150);
    expect(connections).toBe(0);
  });

  test("MAX_PENDING bound, map cleaned after timeouts", async () => {
    onMsg = answerHello;
    await startServer();
    const { c, connected } = mk({ timeoutMs: 150 });
    c.start();
    await waitFor(() => connected.length === 1);
    const fill = () => Array.from({ length: 64 }, () => c.call("reply", {}));
    const first = fill();
    const over = await c.call("reply", {});
    expect(over).toEqual({ ok: false, error: "too many pending calls" });
    for (const r of await Promise.all(first))
      expect((r as { error: string }).error).toContain("did not answer");
    const again = fill();
    expect(await c.call("reply", {})).toEqual({
      ok: false,
      error: "too many pending calls",
    });
    await Promise.all(again);
  });

  const permReq = (id: string) => ({
    request_id: id,
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  const permMsgs = () =>
    msgs.filter((m) => m.type === "permission_request") as {
      request_id: string;
      resent?: boolean;
    }[];

  test("permissionRequest sends one line when welcomed; permission verdict fires onPermission", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    const verdicts: [string, string][] = [];
    const { c } = mk({
      events: {
        onInbound() {},
        onPermission: (id, b) => verdicts.push([id, b]),
        onConnected() {},
      },
    });
    c.start();
    await waitFor(() => c.connected);
    c.permissionRequest(permReq("r1"));
    await waitFor(() => permMsgs().length === 1);
    expect(permMsgs()).toEqual([
      { type: "permission_request", ...permReq("r1") },
    ] as never);
    conns[0]?.send({ type: "permission", request_id: "r1", behavior: "deny" });
    await waitFor(() => verdicts.length === 1);
    expect(verdicts[0]).toEqual(["r1", "deny"]);
  });

  test("a request without a verdict is sent again after a reconnect, marked resent; a verdict drops it", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    const { c, connected } = mk({ stableMs: 0 });
    c.permissionRequest(permReq("early")); // before any welcome: kept, sent at the welcome
    c.start();
    await waitFor(() => permMsgs().length === 1);
    expect(permMsgs()[0]).toMatchObject({ request_id: "early", resent: true });
    c.permissionRequest(permReq("a"));
    c.permissionRequest(permReq("b"));
    await waitFor(() => permMsgs().length === 3);
    conns[0]?.send({ type: "permission", request_id: "a", behavior: "allow" });
    await waitFor(() => connected.length === 1);
    msgs = [];
    conns[0]?.close(); // router restart
    await waitFor(() => connected.length === 2, 1000);
    await waitFor(() => permMsgs().length === 2);
    expect(permMsgs().map((m) => [m.request_id, m.resent])).toEqual([
      ["early", true],
      ["b", true],
    ]);
  });

  test("kept requests are bounded (last 20) and expire after 30 minutes (injected clock)", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    let t = 0;
    const { c, connected } = mk({ stableMs: 0, now: () => t });
    for (let i = 0; i < 25; i++) c.permissionRequest(permReq(`r${i}`));
    c.start();
    await waitFor(() => permMsgs().length === 20);
    expect(permMsgs()[0]?.request_id).toBe("r5");
    msgs = [];
    t = 31 * 60_000;
    conns[0]?.close();
    await waitFor(() => connected.length === 2, 1000);
    c.permissionRequest(permReq("fresh")); // an ordering barrier: nothing old was sent before it
    await waitFor(() => permMsgs().length >= 1);
    expect(permMsgs().map((m) => m.request_id)).toEqual(["fresh"]);
  });

  test("a second welcome on the same connection (topic recreate) re-sends nothing", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    const { c, connected } = mk();
    c.start();
    await waitFor(() => c.connected);
    c.permissionRequest(permReq("a"));
    await waitFor(() => permMsgs().length === 1);
    conns[0]?.send(welcome);
    c.permissionRequest(permReq("b")); // barrier
    await waitFor(() => permMsgs().length === 2);
    expect(connected).toHaveLength(2);
    expect(permMsgs().map((m) => m.request_id)).toEqual(["a", "b"]);
  });

  test("throwing onInbound does not break the connection", async () => {
    onMsg = (c, m) => {
      answerHello(c, m);
      conns.push(c);
    };
    await startServer();
    let n = 0;
    const { c } = mk({
      events: {
        onInbound: () => {
          n++;
          throw new Error("boom");
        },
        onPermission: () => {},
        onConnected: () => {},
      },
    });
    c.start();
    await waitFor(() => c.connected);
    conns[0]?.send({ type: "inbound", content: "a", meta: {} });
    conns[0]?.send({ type: "inbound", content: "b", meta: {} });
    await waitFor(() => n === 2);
    expect(c.connected).toBe(true);
  });

  test("raw stream: invalid JSON, oversize line, valid message after an invalid one in the same chunk", async () => {
    let sk: Bun.Socket<undefined> | undefined;
    let rest = "";
    const pump = (k: Bun.Socket<undefined>) => {
      if (rest) rest = rest.slice(Math.max(0, k.write(rest)));
    };
    hung = Bun.listen({
      unix: path,
      socket: {
        open(k) {
          sk = k;
          k.write(`${JSON.stringify(welcome)}\n`);
        },
        drain: pump,
        data() {},
      },
    });
    const { c, inbound } = mk();
    c.start();
    await waitFor(() => c.connected);
    const ok = (t: string) =>
      JSON.stringify({ type: "inbound", content: t, meta: {} });
    sk?.write(`not json\n${ok("one")}\n{"type":"bogus"}\n${ok("two")}\n`);
    await waitFor(() => inbound.length === 2);
    rest = `${"z".repeat(1024 * 1024 + 10)}\n${ok("three")}\n`;
    if (sk) pump(sk);
    await waitFor(() => inbound.length === 3);
    expect(inbound.map((i) => i[0])).toEqual(["one", "two", "three"]);
    expect(c.connected).toBe(true);
  });

  test("late result settles once", async () => {
    let tool: { c: Conn; id: string } | undefined;
    onMsg = (c, m) => {
      answerHello(c, m);
      if (m.type === "tool") tool = { c, id: m.id };
    };
    await startServer();
    const { c, connected } = mk({ timeoutMs: 1000 });
    c.start();
    await waitFor(() => connected.length === 1);
    const p = c.call("reply", {});
    await waitFor(() => tool !== undefined);
    tool?.c.send({ type: "result", id: tool.id, ok: true, text: "first" });
    tool?.c.send({ type: "result", id: tool.id, ok: false, error: "second" });
    expect(await p).toEqual({ ok: true, text: "first" });
  });
});
