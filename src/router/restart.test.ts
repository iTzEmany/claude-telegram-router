import { expect, test } from "bun:test";
import type { CallbackQuery } from "grammy/types";
import { classify, createCommands } from "./commands.ts";
import { announceRestart, createRestart, RESTART_ARGV } from "./restart.ts";
import type { RouterState } from "./state.ts";

const GROUP = -100;
const OWNER = 42;

function setup(opts: { run?: (a: string[]) => Promise<number> } = {}) {
  const calls: { m: string; a: unknown[] }[] = [];
  const api = new Proxy(
    {},
    {
      get:
        (_, m: string) =>
        async (...a: unknown[]) => {
          calls.push({ m, a });
          return { message_id: 7 };
        },
    },
  );
  const queue = { push: (fn: () => Promise<unknown>) => fn() };
  const state: Pick<RouterState, "restartAsked"> = {};
  const spawned: string[][] = [];
  const events: string[] = [];
  let t = 1_000_000;
  let m = 5; // monotonic, independent of the wall clock
  let n = 0;
  const r = createRestart({ api, queue, groupChatId: GROUP } as never, {
    allowFrom: new Set([String(OWNER)]),
    state,
    save: () => events.push(`save:${state.restartAsked?.at}`),
    pendingCount: () => 3,
    run: async (argv) => {
      events.push("spawn");
      spawned.push(argv);
      return opts.run ? opts.run(argv) : 0;
    },
    now: () => t,
    mono: () => m,
    nonce: () => `n${++n}`,
  });
  const tap = (data: string, from = OWNER, chat = GROUP) =>
    r.onCallback({
      id: "cb",
      from: { id: from },
      data,
      message: { chat: { id: chat }, message_id: 7 },
    } as unknown as CallbackQuery);
  const answers = () =>
    calls
      .filter((c) => c.m === "answerCallbackQuery")
      .map((c) => (c.a[1] as { text?: string } | undefined)?.text);
  return {
    r,
    calls,
    state,
    spawned,
    events,
    tap,
    answers,
    advance: (ms: number) => {
      t += ms;
      m += ms;
    },
    wallBack: (ms: number) => {
      t -= ms; // a wall-clock jump backwards: must not extend the expiry
    },
  };
}

test("confirmation states the pending count and carries rs:<nonce>", async () => {
  const s = setup();
  await s.r.ask();
  const send = s.calls.find((c) => c.m === "sendMessage");
  expect(send?.a[1]).toBe(
    "⚠️ <b>Riavviare il router?</b>\n▸ 3 richieste di permesso in attesa\n▸ il router si ferma per qualche secondo",
  );
  expect(send?.a[2]).toMatchObject({ parse_mode: "HTML" });
  // the confirm button is red (danger), its callback_data unchanged
  expect(JSON.stringify(send?.a[2])).toContain('"style":"danger"');
  expect(JSON.stringify(send?.a[2])).toContain('"callback_data":"rs:n1"');
});

test("tap: «riavvio…», marker saved before the spawn, exact argv", async () => {
  const s = setup();
  await s.r.ask();
  await s.tap("rs:n1");
  expect(s.spawned).toEqual([RESTART_ARGV]);
  expect(RESTART_ARGV).toEqual([
    "systemctl",
    "--user",
    "restart",
    "--no-block",
    "telegram-router",
  ]);
  expect(s.events).toEqual(["save:1000000", "spawn"]);
  expect(s.answers()).toEqual(["riavvio…"]);
  const edit = s.calls.find((c) => c.m === "editMessageText");
  expect(edit?.a[2]).toBe("🔄 <b>Riavvio</b> · in corso");
  expect(edit?.a[3]).toMatchObject({ parse_mode: "HTML" });
});

test("double tap spawns once; the second says scaduto", async () => {
  const s = setup();
  await s.r.ask();
  await Promise.all([s.tap("rs:n1"), s.tap("rs:n1")]);
  expect(s.spawned.length).toBe(1);
  expect(s.answers()).toEqual(["riavvio…", "scaduto"]);
});

test("expires at 60 s; unknown nonce and a replaced nonce do nothing", async () => {
  const s = setup();
  await s.r.ask();
  s.advance(60_001);
  await s.tap("rs:n1");
  expect(s.spawned).toEqual([]);
  expect(s.answers()).toEqual(["scaduto"]);

  await s.r.ask(); // n2
  await s.r.ask(); // n3 replaces n2
  await s.tap("rs:n2");
  await s.tap("rs:zzz");
  expect(s.spawned).toEqual([]);
  s.advance(60_000); // exactly 60 s still valid
  await s.tap("rs:n3");
  expect(s.spawned.length).toBe(1);
});

test("a backward wall-clock jump does not extend the 60 s expiry", async () => {
  const s = setup();
  await s.r.ask();
  s.advance(61_000);
  s.wallBack(3_600_000);
  await s.tap("rs:n1");
  expect(s.spawned).toEqual([]);
});

test("a non-owner or another chat is ignored, the nonce stays valid", async () => {
  const s = setup();
  await s.r.ask();
  await s.tap("rs:n1", 99);
  await s.tap("rs:n1", OWNER, -5);
  expect(s.answers()).toEqual([undefined, undefined]); // answered (spinner stops), no text
  expect(s.spawned).toEqual([]);
  expect(s.state.restartAsked).toBeUndefined();
  await s.tap("rs:n1");
  expect(s.spawned.length).toBe(1);
});

test("spawn failure (throw or exit code): «riavvio non riuscito», marker cleared", async () => {
  for (const run of [
    () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" })),
    () => Promise.resolve(1),
  ]) {
    const s = setup({ run });
    await s.r.ask();
    await s.tap("rs:n1");
    expect(s.state.restartAsked).toBeUndefined();
    expect(s.events).toEqual(["save:1000000", "spawn", "save:undefined"]);
    const texts = s.calls
      .filter((c) => c.m === "editMessageText")
      .map((c) => c.a[2]);
    expect(texts).toEqual([
      "🔄 <b>Riavvio</b> · in corso",
      "❌ <b>Riavvio</b>: non riuscito",
    ]);
    for (const c of s.calls.filter((c) => c.m === "editMessageText"))
      expect(c.a[3]).toMatchObject({ parse_mode: "HTML" });
  }
});

test("/riavvia: General asks, a topic gets the hint and no confirmation", async () => {
  expect(classify("/riavvia", { allowRawInput: true })).toEqual({
    kind: "restart",
  });
  const sent: unknown[][] = [];
  let asked = 0;
  const ctx = {
    api: { sendMessage: async (...a: unknown[]) => void sent.push(a) },
    queue: { push: (fn: () => Promise<unknown>) => fn() },
    groupChatId: GROUP,
  };
  const cmds = createCommands(
    ctx as never,
    {
      registry: {},
      terminal: {},
      helpText: "",
      ring: {},
      digest: {},
      restart: { ask: async () => void asked++ },
    } as never,
  );
  expect(await cmds.general({ kind: "restart" })).toBe(true);
  expect(asked).toBe(1);
  await cmds.topic({ kind: "restart" }, {} as never, 1, 55);
  expect(asked).toBe(1);
  expect(sent[0]?.[1]).toBe("ℹ️ <b>/riavvia</b>: usalo nel General");
  expect(
    (sent[0]?.[2] as { message_thread_id: number } | undefined)
      ?.message_thread_id,
  ).toBe(55);
});

test("announceRestart: fresh marker posts once and clears; old, future and none do not", () => {
  const run = (at: number | undefined) => {
    const posts: unknown[][] = [];
    const ctx = {
      api: { sendMessage: async (...a: unknown[]) => void posts.push(a) },
      queue: { push: (fn: () => Promise<unknown>) => fn() },
      groupChatId: GROUP,
    };
    const state: Pick<RouterState, "restartAsked"> = {
      restartAsked: at === undefined ? undefined : { at },
    };
    let saves = 0;
    announceRestart(ctx as never, state, () => saves++, 1_000_000);
    return { posts, saves, cleared: state.restartAsked === undefined };
  };
  const fresh = run(1_000_000 - 119_000);
  expect(fresh.posts.length).toBe(1);
  expect(fresh.posts[0]?.[1]).toBe("✅ <b>Router</b> · di nuovo attivo");
  expect(JSON.stringify(fresh.posts[0]?.[2])).toContain("disable_notification");
  expect(fresh.posts[0]?.[2]).toMatchObject({ parse_mode: "HTML" });
  expect(fresh.saves).toBe(1);
  expect(fresh.cleared).toBe(true);
  for (const at of [1_000_000 - 121_000, 1_000_000 + 5_000]) {
    const r = run(at);
    expect(r.posts.length).toBe(0);
    expect(r.saves).toBe(1);
    expect(r.cleared).toBe(true);
  }
  expect(run(undefined)).toEqual({ posts: [], saves: 0, cleared: true });
});

test("announceRestart: boundaries (0 ms fresh, 120 000 ms old), NaN, and errors never throw", () => {
  const mk = (at: number, saveThrows = false, postThrows = false) => {
    const posts: unknown[][] = [];
    const ctx = {
      api: { sendMessage: async (...a: unknown[]) => void posts.push(a) },
      queue: {
        push: (fn: () => Promise<unknown>) => {
          if (postThrows) throw new Error("boom");
          return fn();
        },
      },
      groupChatId: GROUP,
    };
    const state: Pick<RouterState, "restartAsked"> = { restartAsked: { at } };
    announceRestart(
      ctx as never,
      state,
      () => {
        if (saveThrows) throw new Error("disk");
      },
      1_000_000,
    );
    return { posts, cleared: state.restartAsked === undefined };
  };
  expect(mk(1_000_000).posts.length).toBe(1);
  expect(mk(1_000_000 - 119_999).posts.length).toBe(1);
  expect(mk(1_000_000 - 120_000).posts.length).toBe(0);
  expect(mk(Number.NaN)).toEqual({ posts: [], cleared: true });
  expect(mk(Number.POSITIVE_INFINITY)).toEqual({ posts: [], cleared: true });
  expect(mk(1_000_000, true).cleared).toBe(true); // save throws: still no throw
  expect(mk(1_000_000, false, true).posts.length).toBe(0); // queue throws: no throw
});
