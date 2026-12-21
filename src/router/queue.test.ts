import { expect, test } from "bun:test";
import { HttpError } from "grammy";
import { createFakeTelegram } from "../test/fake-telegram.ts";
import { createBot } from "./bot.ts";
import { createPacedQueue } from "./queue.ts";

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test("60 sends keep push order and absorb 429s", async () => {
  const tg = createFakeTelegram();
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const q = createPacedQueue({ perMinute: 1000 });
  const tooMany = {
    error_code: 429,
    description: "Too Many Requests: retry after 0",
    parameters: { retry_after: 0 },
  };
  const ps = Array.from({ length: 60 }, (_, i) =>
    q.push(async () => {
      if (i % 20 === 10) tg.failNext("sendMessage", tooMany, 1 + (i % 3));
      return bot.api.sendMessage(1, `m${i}`);
    }),
  );
  const res = await Promise.all(ps); // no rejection surfaced
  expect(res).toHaveLength(60);
  const texts = tg.callsOf("sendMessage").map((c) => c.text);
  expect(texts.length).toBeGreaterThan(60); // the 429s really were retried
  // retries repeat a text in place, so first-seen order is the delivery order
  expect([...new Set(texts)]).toEqual(
    Array.from({ length: 60 }, (_, i) => `m${i}`),
  );
  expect(res.map((m) => m.message_id)).toEqual(
    [...res.map((m) => m.message_id)].sort((a, b) => a - b),
  );
});

test("serial: one call at a time, size counts waiting + running", async () => {
  const q = createPacedQueue({ perMinute: 1000 });
  let active = 0;
  let max = 0;
  const ps = Array.from({ length: 5 }, () =>
    q.push(async () => {
      max = Math.max(max, ++active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
    }),
  );
  expect(q.size).toBe(5);
  await Promise.all(ps);
  expect(max).toBe(1);
  expect(q.size).toBe(0);
});

test("pacing: 4th start waits for the oldest to leave the window, which then slides", async () => {
  let t = 0;
  const sleeps: number[] = [];
  const q = createPacedQueue({
    perMinute: 3,
    windowMs: 60_000,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  });
  const startedAt: number[] = [];
  const job = async () => {
    startedAt.push(t);
    t += 1000; // work takes 1 s
  };
  await Promise.all([1, 2, 3, 4, 5].map(() => q.push(job)));
  // starts at 0, 1000, 2000; 4th waits until 60_000 (first leaves), 5th at 61_000 (second leaves) without sleeping
  expect(startedAt).toEqual([0, 1000, 2000, 60_000, 61_000]);
  expect(sleeps).toEqual([60_000 - 3000]);
});

test("a rejecting fn rejects only its own promise", async () => {
  const q = createPacedQueue({ perMinute: 1000 });
  const bad = q.push(async () => {
    throw new Error("boom");
  });
  const sync = q.push((() => {
    throw new Error("sync");
  }) as () => Promise<never>);
  const ok = q.push(async () => 7);
  const [b, s, o] = await Promise.allSettled([bad, sync, ok]);
  expect(b).toMatchObject({ status: "rejected" });
  expect(String((b as PromiseRejectedResult).reason)).toContain("boom");
  expect(String((s as PromiseRejectedResult).reason)).toContain("sync");
  expect(o).toEqual({ status: "fulfilled", value: 7 });
});

test("stop(): pending reject, running completes, later pushes reject", async () => {
  const q = createPacedQueue({ perMinute: 1000 });
  const gate = deferred();
  const running = q.push(async () => {
    await gate.promise;
    return "done";
  });
  let ran = false;
  const pending = q.push(async () => {
    ran = true;
  });
  q.stop();
  await expect(pending).rejects.toThrow("queue stopped");
  gate.resolve();
  expect(await running).toBe("done");
  await expect(q.push(async () => 1)).rejects.toThrow("queue stopped");
  expect(ran).toBe(false);
});

test("network error rejects quickly with HttpError (no retry loop)", async () => {
  let calls = 0;
  const bot = createBot("1:AAAA", {
    client: {
      fetch: (async () => {
        calls++;
        throw new TypeError("fetch failed");
      }) as never,
    },
    botInfo: createFakeTelegram().botInfo,
  });
  const t0 = performance.now();
  await expect(bot.api.sendMessage(1, "x")).rejects.toBeInstanceOf(HttpError);
  expect(calls).toBe(1);
  expect(performance.now() - t0).toBeLessThan(1000);
});

test("stop() wakes a pacing sleep at once; pending reject, no unhandled rejection", async () => {
  const gate = deferred();
  const q = createPacedQueue({ perMinute: 1, sleep: () => gate.promise });
  await q.push(async () => 1);
  const pending = q.push(async () => 2); // now sleeping on the injected gate
  q.stop();
  await expect(pending).rejects.toThrow("queue stopped");
  // drain left its loop: a later start would hang the test; size is 0
  expect(q.size).toBe(0);
});

test("a drained queue accepts a later push (draining flag reset)", async () => {
  const q = createPacedQueue({ perMinute: 1000 });
  expect(await q.push(async () => 1)).toBe(1);
  await new Promise((r) => setTimeout(r, 5)); // let the first drain finish
  expect(await q.push(async () => 2)).toBe(2);
});

test("invalid options throw", () => {
  expect(() => createPacedQueue({ perMinute: 0 })).toThrow();
  expect(() => createPacedQueue({ windowMs: -1 })).toThrow();
});

test("window drops the oldest start (staggered): exact start of the 5th", async () => {
  let t = 0;
  const q = createPacedQueue({
    perMinute: 3,
    windowMs: 100,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  const at: number[] = [];
  for (const gap of [0, 10, 30]) {
    t += gap;
    await q.push(async () => {
      at.push(t);
    });
  }
  await Promise.all([
    q.push(async () => at.push(t)),
    q.push(async () => at.push(t)),
  ]);
  // starts 0,10,40; 4th waits to 100 (0 leaves); 5th at 110 (10 leaves) -- pop instead of shift gives 140
  expect(at).toEqual([0, 10, 40, 100, 110]);
});

test("defaults: 20 per 60 s", async () => {
  let t = 0;
  const sleeps: number[] = [];
  const q = createPacedQueue({
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  });
  await Promise.all(Array.from({ length: 21 }, () => q.push(async () => {})));
  expect(sleeps).toEqual([60_000]);
});

test("priority items jump the queue but share the pacing", async () => {
  let t = 0;
  const slept: number[] = [];
  const q = createPacedQueue({
    perMinute: 2,
    windowMs: 1000,
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  });
  const order: string[] = [];
  const gate = deferred();
  const first = q.push(async () => {
    order.push("a");
    await gate.promise;
  });
  const rest = [
    q.push(async () => void order.push("n1")),
    q.push(async () => void order.push("n2")),
    q.push(async () => void order.push("p1"), { priority: true }),
    q.push(async () => void order.push("p2"), { priority: true }),
  ];
  gate.resolve();
  await Promise.all([first, ...rest]);
  expect(order).toEqual(["a", "p1", "p2", "n1", "n2"]);
  // 5 starts at 2 per 1000 ms: it had to wait, priority did not skip the limit
  expect(slept.length).toBeGreaterThan(0);
});
