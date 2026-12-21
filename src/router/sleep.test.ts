import { expect, test } from "bun:test";
import { createSleep, type SpawnLike } from "./sleep.ts";

function fake() {
  const writes: string[] = [];
  let push: (s: string) => void = () => {};
  let exit: (c: number) => void = () => {};
  let ended = false;
  let killed = false;
  const p: SpawnLike = {
    stdin: {
      write: (s) => void writes.push(s),
      end: () => {
        ended = true;
      },
    },
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => c.enqueue(new TextEncoder().encode(s));
      },
    }),
    exited: new Promise<number>((r) => {
      exit = r;
    }),
    kill: () => {
      killed = true;
    },
  };
  return {
    p,
    writes,
    push: (s: string) => push(s),
    exit: (c: number) => exit(c),
    st: () => ({ ended, killed }),
  };
}

function setup(
  notify: (
    h: string,
    o?: { priority?: boolean },
  ) => Promise<void> = async () => {},
) {
  let clock = 0;
  const procs: ReturnType<typeof fake>[] = [];
  const argvs: string[][] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const s = createSleep({
    helperPath: "/h/desktop.py",
    notify: (h, o) => notify(h, o),
    now: () => clock,
    chats: () => [{ topicName: "a<b" }, { topicName: "c" }],
    spawn: (argv) => {
      argvs.push(argv);
      const f = fake();
      procs.push(f);
      return f.p;
    },
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { live: boolean }).live = false;
    },
  });
  return {
    s,
    procs,
    argvs,
    timers,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("sleep line: alert with escaped chats, then ack; spawn is an argv array", async () => {
  const sent: string[] = [];
  const u = setup(async (h) => void sent.push(h));
  u.s.start();
  expect(u.argvs[0]).toEqual(["python3", "-I", "/h/desktop.py", "sleep-watch"]);
  expect(u.s.active()).toBe(true);
  u.procs[0]?.push("sleep\n");
  await Bun.sleep(20);
  expect(sent[0]).toContain("💤 il PC va in sospensione");
  expect(sent[0]).toContain("a&lt;b, c");
  expect(u.procs[0]?.writes).toEqual(["ack\n"]);
  u.s.stop();
});

test("a slow notify: ack after the 3 s cap", async () => {
  const u = setup(() => new Promise(() => {}));
  u.s.start();
  u.procs[0]?.push("sleep\n");
  await Bun.sleep(20);
  expect(u.procs[0]?.writes).toEqual([]);
  u.timers.find((t) => t.ms === 3000)?.fn();
  await Bun.sleep(20);
  expect(u.procs[0]?.writes).toEqual(["ack\n"]);
  u.s.stop();
});

test("helper exit: inactive, restart with growing backoff; stop closes stdin and kills", async () => {
  const u = setup();
  u.s.start();
  u.procs[0]?.exit(3);
  await Bun.sleep(20);
  expect(u.s.active()).toBe(false);
  expect(u.timers.at(-1)?.ms).toBe(5000);
  u.timers.at(-1)?.fn();
  expect(u.procs).toHaveLength(2);
  expect(u.s.active()).toBe(true);
  u.procs[1]?.exit(3);
  await Bun.sleep(20);
  expect(u.timers.at(-1)?.ms).toBe(10_000);
  u.timers.at(-1)?.fn();
  u.s.stop();
  expect(u.procs[2]?.st()).toEqual({ ended: true, killed: true });
  expect(u.s.active()).toBe(false);
});

test("the suspend alert asks for priority; duplicate sleep lines give one alert until resume", async () => {
  const calls: unknown[] = [];
  const u = setup(async (_h, o) => void calls.push(o));
  u.s.start();
  u.procs[0]?.push("sleep\nsleep\n");
  await Bun.sleep(20);
  expect(calls).toEqual([{ priority: true }]);
  u.procs[0]?.push("resume\nsleep\n");
  await Bun.sleep(20);
  expect(calls).toHaveLength(2);
  u.s.stop();
});

test("lock-lost: inactive at once, killed, restarted with backoff", async () => {
  const u = setup();
  u.s.start();
  u.procs[0]?.push("lock-lost\n");
  await Bun.sleep(20);
  expect(u.s.active()).toBe(false);
  expect(u.procs[0]?.st().killed).toBe(true);
  u.procs[0]?.exit(3);
  await Bun.sleep(20);
  expect(u.timers.at(-1)?.ms).toBe(5000);
  u.s.stop();
});

test("backoff is capped at 10 min and starts over after a run of a minute", async () => {
  const u = setup();
  u.s.start();
  const waits: number[] = [];
  for (let i = 0; i < 9; i++) {
    u.procs.at(-1)?.exit(3);
    await Bun.sleep(5);
    waits.push(u.timers.at(-1)?.ms as number);
    u.timers.at(-1)?.fn();
  }
  expect(waits).toEqual([
    5000, 10000, 20000, 40000, 80000, 160000, 320000, 600000, 600000,
  ]);
  u.advance(61_000); // this run lasted a minute
  u.procs.at(-1)?.exit(0);
  await Bun.sleep(5);
  expect(u.timers.at(-1)?.ms).toBe(5000);
  u.s.stop();
});

test("a late exit of a stopped helper does not restart it or flip a new one", async () => {
  const u = setup();
  u.s.start();
  u.s.stop();
  u.s.start();
  u.procs[0]?.exit(0); // the old process, long after stop()
  await Bun.sleep(20);
  expect(u.s.active()).toBe(true);
  expect(u.procs).toHaveLength(2);
  u.s.stop();
});
