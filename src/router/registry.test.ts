import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hello } from "../shared/protocol.ts";
import { tmpDir } from "../test/setup.ts";
import type { Conn } from "./conn.ts";
import { type EndReason, Registry, type Session } from "./registry.ts";

class FakeConn implements Conn {
  closed = 0;
  constructor(readonly id: number) {}
  send() {}
  close() {
    this.closed++;
  }
}

let clock: number;
let timers: Map<number, { fn: () => void; ms: number }>;
let nextTimer: number;
let ends: [number, EndReason][];
let alive: Set<number>;
let reg: Registry;

beforeEach(() => {
  clock = 1000;
  timers = new Map();
  nextTimer = 1;
  ends = [];
  alive = new Set();
  reg = new Registry({
    graceMs: 500,
    onEnd: (s: Session, r) => ends.push([s.claudePid, r]),
    now: () => clock,
    isAlive: (pid) => alive.has(pid),
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (t) => {
      timers.delete(t as number);
    },
  });
});

const hello = (pid: number, extra: Partial<Hello> = {}): Hello => ({
  type: "hello",
  v: 1,
  claudePid: pid,
  projectDir: "/p",
  ...extra,
});
const fire = () => {
  for (const [id, t] of [...timers]) {
    timers.delete(id);
    t.fn();
  }
};

test("hello creates a session, byConn finds it, touch updates lastActivity", () => {
  const c = new FakeConn(1);
  const { session, resumed } = reg.hello(c, hello(10));
  expect(resumed).toBe(false);
  expect(reg.byConn(c)).toBe(session);
  expect(session.threadId).toBeNull();
  clock = 2000;
  reg.touch(10);
  expect(session.lastActivity).toBe(2000);
  expect(session.startedAt).toBe(1000);
});

test("same pid on a new conn resumes: topic kept, old conn closed, timer cleared, fields updated", () => {
  const a = new FakeConn(1);
  const b = new FakeConn(2);
  reg.hello(a, hello(10, { tmuxPane: "%1" }));
  reg.setTopic(10, 5, "proj");
  reg.disconnected(a);
  expect(timers.size).toBe(1);
  const { session, resumed } = reg.hello(
    b,
    hello(10, { tmuxPane: "%2", tmuxSocket: "/s" }),
  );
  expect(resumed).toBe(true);
  expect(session.threadId).toBe(5);
  expect(session.topicName).toBe("proj");
  expect(session.conn).toBe(b);
  expect(session.tmuxPane).toBe("%2");
  expect(session.tmuxSocket).toBe("/s");
  expect(timers.size).toBe(0);
  expect(reg.all()).toHaveLength(1);
});

test("resume while the old conn is still live closes it and ignores its later disconnect", () => {
  const a = new FakeConn(1);
  const b = new FakeConn(2);
  reg.hello(a, hello(10));
  reg.hello(b, hello(10));
  expect(a.closed).toBe(1);
  expect(b.closed).toBe(0);
  reg.disconnected(a);
  expect(reg.byConn(b)?.conn).toBe(b);
  expect(timers.size).toBe(0);
  expect(reg.byConn(a)).toBeUndefined();
});

test("same conn with another pid: closed and throws, original session intact", () => {
  const c = new FakeConn(1);
  reg.hello(c, hello(10));
  expect(() => reg.hello(c, hello(11))).toThrow();
  expect(c.closed).toBe(1);
  expect(reg.all().map((s) => s.claudePid)).toEqual([10]);
});

test("byThread only finds sessions with a topic", () => {
  const c = new FakeConn(1);
  const { session } = reg.hello(c, hello(10));
  expect(reg.byThread(5)).toBeUndefined();
  reg.setTopic(10, 5, "x");
  expect(reg.byThread(5)).toBe(session);
  expect(reg.byThread(6)).toBeUndefined();
});

test("setTopic on a thread held by another session throws and changes nothing", () => {
  reg.hello(new FakeConn(1), hello(10));
  reg.hello(new FakeConn(2), hello(11));
  reg.setTopic(10, 5, "a");
  expect(() => reg.setTopic(11, 5, "b")).toThrow();
  expect(reg.byThread(5)?.claudePid).toBe(10);
  expect(reg.all().find((s) => s.claudePid === 11)?.threadId).toBeNull();
  reg.setTopic(10, 5, "a2"); // same session may re-set its own thread
  expect(() => reg.setTopic(99, 6, "z")).toThrow(); // unknown pid
});

test("bye ends once with 'bye'; later bye/disconnected add nothing", () => {
  const c = new FakeConn(1);
  reg.hello(c, hello(10));
  reg.bye(c);
  expect(ends).toEqual([[10, "bye"]]);
  expect(reg.all()).toHaveLength(0);
  reg.bye(c);
  reg.disconnected(c);
  expect(ends).toHaveLength(1);
  expect(timers.size).toBe(0);
});

test("disconnected starts grace; timer end is 'timeout' once", () => {
  const c = new FakeConn(1);
  reg.hello(c, hello(10));
  reg.disconnected(c);
  expect(reg.all()[0]?.conn).toBeNull();
  expect([...timers.values()][0]?.ms).toBe(500);
  expect(ends).toEqual([]);
  fire();
  expect(ends).toEqual([[10, "timeout"]]);
  expect(reg.all()).toHaveLength(0);
  fire();
  expect(ends).toHaveLength(1);
});

test("bye during grace cannot double-end (no conn: bye ignored, timeout still once)", () => {
  const c = new FakeConn(1);
  reg.hello(c, hello(10));
  reg.disconnected(c);
  reg.bye(c);
  fire();
  expect(ends).toEqual([[10, "timeout"]]);
});

test("reconnect within grace cancels the timeout", () => {
  const a = new FakeConn(1);
  reg.hello(a, hello(10));
  reg.disconnected(a);
  reg.hello(new FakeConn(2), hello(10));
  fire();
  expect(ends).toEqual([]);
  expect(reg.all()).toHaveLength(1);
});

test("stop clears timers without onEnd", () => {
  const a = new FakeConn(1);
  reg.hello(a, hello(10));
  reg.disconnected(a);
  reg.stop();
  expect(timers.size).toBe(0);
  fire();
  expect(ends).toEqual([]);
});

const entry = (pid: number, threadId: number) => ({
  claudePid: pid,
  threadId,
  topicName: `t${threadId}`,
  projectDir: "/p",
});

test("restore: dead pid ends 'dead' at once and is not registered", () => {
  reg.restore([entry(20, 8)]);
  expect(ends).toEqual([[20, "dead"]]);
  expect(reg.all()).toHaveLength(0);
  expect(reg.byThread(8)).toBeUndefined();
});

test("restore: alive pid gets conn null + timer; hello resumes with topic; no hello times out once", () => {
  alive.add(20);
  alive.add(21);
  reg.restore([entry(20, 8), entry(21, 9)]);
  expect(ends).toEqual([]);
  expect(timers.size).toBe(2);
  expect(reg.byThread(8)?.conn).toBeNull();
  const { session, resumed } = reg.hello(new FakeConn(1), hello(20));
  expect(resumed).toBe(true);
  expect(session.threadId).toBe(8);
  expect(timers.size).toBe(1);
  fire();
  expect(ends).toEqual([[21, "timeout"]]);
  expect(reg.byThread(9)).toBeUndefined();
  expect(reg.byThread(8)).toBe(session);
});

test("restore skips an entry whose thread is already held", () => {
  alive.add(20);
  alive.add(21);
  reg.restore([entry(20, 8), entry(21, 8)]);
  expect(reg.all().map((s) => s.claudePid)).toEqual([20]);
});

test("after bye the same conn may hello with another pid", () => {
  const c = new FakeConn(1);
  reg.hello(c, hello(10));
  reg.bye(c);
  expect(() => reg.hello(c, hello(11))).not.toThrow();
});

test("restore with a duplicate pid keeps the first entry", () => {
  alive.add(5);
  reg.restore([entry(5, 1), entry(5, 2)]);
  expect(reg.all().map((s) => s.threadId)).toEqual([1]);
});

test("resume updates sessionId, projectDir, lastActivity", () => {
  reg.hello(new FakeConn(1), hello(10, { sessionId: "a", projectDir: "/a" }));
  clock = 99;
  const { session } = reg.hello(
    new FakeConn(2),
    hello(10, { sessionId: "b", projectDir: "/b" }),
  );
  expect([session.sessionId, session.projectDir, session.lastActivity]).toEqual(
    ["b", "/b", 99],
  );
});

test("default grace is 60s", () => {
  const ms: number[] = [];
  const r = new Registry({
    onEnd() {},
    setTimer: (_f, m) => {
      ms.push(m);
      return 1;
    },
    clearTimer() {},
  });
  const c = new FakeConn(1);
  r.hello(c, hello(10));
  r.disconnected(c);
  expect(ms).toEqual([60000]);
});

test("default isAlive: pid 1 alive (EPERM), unused pid dead", () => {
  const seen: [number, EndReason][] = [];
  const r = new Registry({ onEnd: (s, why) => seen.push([s.claudePid, why]) });
  r.restore([entry(1, 1), entry(4194302, 2)]);
  r.stop();
  expect(r.all().map((s) => s.claudePid)).toEqual([1]);
  expect(seen).toEqual([[4194302, "dead"]]);
});

test("throwing onEnd in restore does not skip later entries", () => {
  spyOn(process.stderr, "write").mockImplementation(() => true);
  alive.add(21);
  const r = new Registry({
    onEnd: () => {
      throw new Error("boom");
    },
    isAlive: (pid) => alive.has(pid),
    setTimer: () => 1,
    clearTimer() {},
  });
  r.restore([entry(20, 8), entry(21, 9)]);
  expect(r.all().map((s) => s.claudePid)).toEqual([21]);
});

test("throwing onEnd in the grace timer does not throw out of the callback", () => {
  spyOn(process.stderr, "write").mockImplementation(() => true);
  const r = new Registry({
    onEnd: () => {
      throw new Error("boom");
    },
    setTimer: (fn) => {
      timers.set(nextTimer, { fn, ms: 0 });
      return nextTimer++;
    },
    clearTimer() {},
  });
  const c = new FakeConn(1);
  r.hello(c, hello(10));
  r.disconnected(c);
  expect(() => fire()).not.toThrow();
  expect(r.all()).toHaveLength(0);
});

test("byPid finds a live session, undefined otherwise", () => {
  const { session } = reg.hello(new FakeConn(1), hello(10));
  expect(reg.byPid(10)).toBe(session);
  expect(reg.byPid(11)).toBeUndefined();
});

describe("identity at hello (K-02)", () => {
  const STAT = `S 300 ${"0 ".repeat(16)}0 4242 0`;
  const mkReg = (o: {
    cmd?: string[] | null;
    stat?: boolean;
    uid?: number;
  }) => {
    const root = tmpDir("rid-");
    if (o.stat !== false) {
      mkdirSync(join(root, "10"));
      writeFileSync(join(root, "10", "stat"), `10 (claude) ${STAT}`);
      if (o.cmd !== null)
        writeFileSync(
          join(root, "10", "cmdline"),
          (o.cmd ?? ["claude", "--channels", "plugin:tgrouter@inline"]).join(
            "\0",
          ),
        );
    }
    return new Registry({
      onEnd() {},
      procRoot: root,
      uid: o.uid ?? process.getuid?.(),
    });
  };
  const id = (r: Registry) =>
    r.hello(new FakeConn(1), hello(10)).session.identity;

  test("ours: starttime recorded", () =>
    expect(id(mkReg({}))).toEqual({ starttime: 4242 }));
  test("owner uid mismatch -> null", () =>
    expect(id(mkReg({ uid: 0 === process.getuid?.() ? 1 : 0 }))).toBeNull());
  test("marker missing -> null", () =>
    expect(id(mkReg({ cmd: ["claude"] }))).toBeNull());
  test("/proc entry missing -> null", () =>
    expect(id(mkReg({ stat: false }))).toBeNull());
  test("re-hello refreshes identity from the new process (starttime)", () => {
    const root = tmpDir("rid-");
    mkdirSync(join(root, "10"));
    const put = (st: number) =>
      writeFileSync(
        join(root, "10", "stat"),
        `10 (claude) S 300 ${"0 ".repeat(16)}0 ${st} 0`,
      );
    writeFileSync(
      join(root, "10", "cmdline"),
      ["claude", "--channels", "plugin:tgrouter@inline"].join("\0"),
    );
    put(4242);
    const r = new Registry({
      onEnd() {},
      procRoot: root,
      uid: process.getuid?.(),
    });
    const first = r.hello(new FakeConn(1), hello(10)).session;
    expect(first.identity).toEqual({ starttime: 4242 });
    put(5000);
    const again = r.hello(new FakeConn(2), hello(10));
    expect([again.resumed, again.session.identity]).toEqual([
      true,
      { starttime: 5000 },
    ]);
  });

  test("hello is still accepted with identity null", () => {
    const r = mkReg({ cmd: ["claude"] });
    const { session, resumed } = r.hello(new FakeConn(1), hello(10));
    expect([session.identity, resumed]).toEqual([null, false]);
  });
});
