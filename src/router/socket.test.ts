import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { PluginMessage } from "../shared/protocol.ts";
import { tmpDir } from "../test/setup.ts";
import type { Conn } from "./conn.ts";
import { type SocketServer, startSocketServer } from "./socket.ts";

const hello = (pid: number) =>
  `${JSON.stringify({ type: "hello", v: 1, claudePid: pid, projectDir: "/p" })}\n`;
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(5);
  if (!cond()) throw new Error("timeout waiting for condition");
};

let dir: string;
let servers: SocketServer[];
let clients: net.Socket[];
let msgs: { conn: Conn; msg: PluginMessage }[];
let closes: Conn[];
let logs: string[];
let throwOnce = false;
const handlers: {
  onMessage(conn: Conn, msg: PluginMessage): void;
  onClose(conn: Conn): void;
} = {
  onMessage(conn: Conn, msg: PluginMessage) {
    msgs.push({ conn, msg });
    if (throwOnce) {
      throwOnce = false;
      throw new Error("boom");
    }
  },
  onClose(conn: Conn) {
    closes.push(conn);
  },
};
const start = async (opts?: Parameters<typeof startSocketServer>[2]) => {
  const s = await startSocketServer(join(dir, "r.sock"), handlers, opts);
  servers.push(s);
  return s;
};
const connect = (path: string) =>
  new Promise<net.Socket>((resolve, reject) => {
    const c = net.connect(path, () => resolve(c));
    c.on("error", reject);
    clients.push(c);
  });

beforeEach(() => {
  dir = tmpDir("tgr-sock-");
  chmodSync(dir, 0o700);
  servers = [];
  clients = [];
  msgs = [];
  closes = [];
  logs = [];
  throwOnce = false;
  handlers.onClose = (conn: Conn) => {
    closes.push(conn);
  };
  spyOn(process.stderr, "write").mockImplementation((s) => {
    logs.push(String(s));
    return true;
  });
});
afterEach(async () => {
  for (const c of clients) c.destroy();
  for (const s of servers) await s.stop();
  rmSync(dir, { recursive: true, force: true });
  (process.stderr.write as unknown as { mockRestore(): void }).mockRestore();
});

describe("startup checks", () => {
  test("parent dir with group/other bits throws", async () => {
    chmodSync(dir, 0o750);
    await expect(start()).rejects.toThrow(/chmod 700/);
    expect(existsSync(join(dir, "r.sock"))).toBe(false);
  });

  test("missing parent dir throws", async () => {
    await expect(
      startSocketServer(join(dir, "nope", "r.sock"), handlers),
    ).rejects.toThrow(/does not exist/);
  });

  test("regular file at path throws and is kept", async () => {
    const p = join(dir, "r.sock");
    writeFileSync(p, "precious");
    await expect(start()).rejects.toThrow(/not a socket/);
    expect(await Bun.file(p).text()).toBe("precious");
  });

  test("live router: second start throws, first still accepts", async () => {
    const first = await start();
    await expect(start()).rejects.toThrow("router already running");
    const c = await connect(first.path);
    c.write(hello(1));
    await until(() => msgs.length === 1);
  });

  test("peer that accepts but never answers counts as live", async () => {
    const p = join(dir, "r.sock");
    const mute = Bun.listen({ unix: p, socket: { data() {} } });
    try {
      await expect(start({ staleCheckMs: 50 })).rejects.toThrow(
        "router already running",
      );
    } finally {
      mute.stop(true);
    }
  });

  test("stale socket file is unlinked and start succeeds", async () => {
    const p = join(dir, "r.sock");
    const r = Bun.spawnSync([
      "python3",
      "-c",
      "import socket,sys;s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1])",
      p,
    ]);
    expect(r.exitCode).toBe(0);
    expect(existsSync(p)).toBe(true);
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(2));
    await until(() => msgs.length === 1);
  });
});

describe("framing and validation", () => {
  test("one message in 1-byte writes gives one onMessage", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.setNoDelay(true);
    for (const ch of hello(7)) {
      c.write(ch);
      await Bun.sleep(1);
    }
    await until(() => msgs.length === 1);
    expect(
      (msgs[0]?.msg as unknown as { claudePid: number } | undefined)?.claudePid,
    ).toBe(7);
  });

  test("several messages in one write arrive in order", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(1) + hello(2) + hello(3));
    await until(() => msgs.length === 3);
    expect(msgs.map((m) => (m.msg as { claudePid: number }).claudePid)).toEqual(
      [1, 2, 3],
    );
  });

  test("invalid JSON and schema-invalid are ignored, conn stays open, no content logged", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write('SECRETJUNK{{\n{"type":"hello","v":2,"leak":"SECRETFIELD"}\n');
    c.write(hello(9));
    await until(() => msgs.length === 1);
    expect(closes.length).toBe(0);
    const out = logs.join("");
    expect(out).toContain("socket.bad_line");
    expect(out).toContain("socket.bad_message");
    expect(out).not.toContain("SECRET");
  });

  test("a throwing handler does not stop the next message", async () => {
    const s = await start();
    const c = await connect(s.path);
    throwOnce = true;
    c.write(hello(1) + hello(2));
    await until(() => msgs.length === 2);
    expect(logs.join("")).toContain("socket.handler_error");
  });
});

describe("backpressure", () => {
  const big = (n: number) => ({
    type: "inbound" as const,
    content: "x".repeat(n),
    meta: {},
  });

  test("large sends to a paused client arrive complete and in order", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.pause();
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    const sizes = [3_000_000, 1000, 2_000_000];
    for (const n of sizes) conn.send({ ...big(n), meta: { n: String(n) } });
    await Bun.sleep(50);
    const got: string[] = [];
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString();
      let i = buf.indexOf("\n");
      while (i >= 0) {
        got.push(
          (JSON.parse(buf.slice(0, i)) as { meta: { n: string } }).meta.n,
        );
        buf = buf.slice(i + 1);
        i = buf.indexOf("\n");
      }
    });
    c.resume();
    await until(() => got.length === 3);
    expect(got).toEqual(sizes.map(String));
  });

  test("slow consumer over maxPendingBytes is closed, server keeps serving", async () => {
    const s = await start({ maxPendingBytes: 100_000 });
    const c = await connect(s.path);
    c.pause();
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    conn.send(big(5_000_000));
    expect(logs.join("")).toContain("socket.slow_consumer");
    expect(closes).toEqual([conn]);
    c.resume();
    await until(() => c.destroyed);
    const c2 = await connect(s.path);
    c2.write(hello(2));
    await until(() => msgs.length === 2);
  });
});

describe("lifecycle", () => {
  test("onClose fires exactly once for peer close and repeated close()", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    conn.close();
    conn.close();
    c.destroy();
    await Bun.sleep(30);
    expect(closes).toEqual([conn]);

    const c2 = await connect(s.path);
    c2.write(hello(2));
    await until(() => msgs.length === 2);
    c2.destroy();
    await until(() => closes.length === 2);
    await Bun.sleep(30);
    expect(closes.length).toBe(2);
  });

  test("send after close is dropped without throwing", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    conn.close();
    expect(() => conn.send({ type: "refused", reason: "x" })).not.toThrow();
  });

  test("stop closes conns and unlinks the socket", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(1));
    await until(() => msgs.length === 1);
    await s.stop();
    expect(closes.length).toBe(1);
    expect(existsSync(s.path)).toBe(false);
    await until(() => c.destroyed);
  });

  test("repeated bursts under the cap never close a draining client", async () => {
    const s = await start({ maxPendingBytes: 3_000_000 });
    const c = await connect(s.path);
    c.pause();
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    let bytes = 0;
    c.on("data", (d) => {
      bytes += d.length;
    });
    for (let round = 1; round <= 6; round++) {
      c.pause();
      conn.send({ type: "inbound", content: "x".repeat(2_000_000), meta: {} });
      await Bun.sleep(30);
      c.resume();
      await until(() => bytes >= round * 2_000_017);
      expect(closes.length).toBe(0);
    }
  });
});

describe("robustness", () => {
  test("a throwing onClose does not propagate out of close()", async () => {
    const s = await start();
    const c = await connect(s.path);
    c.write(hello(1));
    await until(() => msgs.length === 1);
    const conn = (msgs[0] as { conn: Conn }).conn;
    handlers.onClose = () => {
      throw new Error("x");
    };
    expect(() => conn.close()).not.toThrow();
  });

  test("conn ids are unique", async () => {
    const s = await start();
    const a = await connect(s.path);
    const b = await connect(s.path);
    a.write(hello(1));
    b.write(hello(2));
    await until(() => msgs.length === 2);
    expect((msgs[0] as { conn: Conn }).conn.id).not.toBe(
      (msgs[1] as { conn: Conn }).conn.id,
    );
  });

  test("parent dir 0705 is rejected", async () => {
    chmodSync(dir, 0o705);
    await expect(start()).rejects.toThrow(/chmod 700/);
  });

  test("connections over maxConnections are closed at once and logged", async () => {
    const s = await start({ maxConnections: 2 });
    const a = await connect(s.path);
    const b = await connect(s.path);
    a.write(hello(1));
    b.write(hello(2));
    await until(() => msgs.length === 2);
    const c = await connect(s.path);
    await until(() => c.destroyed);
    expect(logs.join("")).toContain("socket.too_many_conns");
    expect(closes.length).toBe(0);
    a.destroy();
    await until(() => closes.length === 1);
    const d = await connect(s.path);
    d.write(hello(3));
    await until(() => msgs.length === 3);
  });
});
