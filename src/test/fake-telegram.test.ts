import { describe, expect, test } from "bun:test";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, InputFile } from "grammy";
import { createFakeTelegram } from "./fake-telegram.ts";

function setup() {
  const tg = createFakeTelegram();
  const bot = new Bot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  return { tg, bot };
}

describe("getUpdates long-poll", () => {
  test("pending until push, then resolves; offset drops delivered updates", async () => {
    const { tg, bot } = setup();
    let settled = false;
    const p = bot.api.getUpdates({ timeout: 30 }).then((u) => {
      settled = true;
      return u;
    });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    const u = tg.message({ chatId: -100, fromId: 1, text: "hi" });
    expect((await p).map((x) => x.update_id)).toEqual([u.update_id]);
    expect(await bot.api.getUpdates({ offset: u.update_id + 1 })).toEqual([]);
    expect(tg.calls).toEqual([]); // getUpdates is not recorded
  });

  test("abort rejects", async () => {
    const { bot } = setup();
    const ac = new AbortController();
    const p = bot.api.getUpdates({ timeout: 30 }, ac.signal as never);
    ac.abort();
    await expect(p).rejects.toBeDefined();
  });
});

test("failNext rejects with GrammyError 429 then recovers", async () => {
  const { tg, bot } = setup();
  tg.failNext("sendMessage", {
    error_code: 429,
    description: "Too Many Requests",
    parameters: { retry_after: 7 },
  });
  const err = await bot.api.sendMessage(-100, "x").catch((e) => e);
  expect(err).toBeInstanceOf(GrammyError);
  expect(err.error_code).toBe(429);
  expect(err.parameters.retry_after).toBe(7);
  expect((await bot.api.sendMessage(-100, "y")).text).toBe("y");
});

test("autoRetry installed on the bot wraps the fake: 429 is retried", async () => {
  const { tg, bot } = setup();
  bot.api.config.use(autoRetry());
  tg.failNext("sendMessage", {
    error_code: 429,
    description: "Too Many Requests",
    parameters: { retry_after: 0 },
  });
  expect((await bot.api.sendMessage(-100, "x")).text).toBe("x");
  expect(tg.callsOf("sendMessage")).toHaveLength(2);
});

test("a stopped fake does not make later long-polls return at once", async () => {
  const { tg, bot } = setup();
  tg.stop();
  const ac = new AbortController();
  let settled = false;
  const p = bot.api
    .getUpdates({ timeout: 30 }, ac.signal as never)
    .catch(() => {
      settled = true;
    });
  await Bun.sleep(30); // timers still fire
  expect(settled).toBe(false);
  ac.abort();
  await p;
  expect(settled).toBe(true);
});

test("stop resolves a long-poll already waiting", async () => {
  const { tg, bot } = setup();
  const p = bot.api.getUpdates({ timeout: 30 });
  await Bun.sleep(10);
  tg.stop();
  expect(await p).toEqual([]);
});

test("deleted topic rejects sends; limit 0 means 100; multipart upload works", async () => {
  const { tg, bot } = setup();
  const t = await bot.api.createForumTopic(-100, "t");
  tg.topics.delete(t.message_thread_id);
  await expect(
    bot.api.sendMessage(-100, "x", { message_thread_id: t.message_thread_id }),
  ).rejects.toThrow("message thread not found");
  tg.message({ chatId: -100, fromId: 1, text: "a" });
  expect(await bot.api.getUpdates({ limit: 0 })).toHaveLength(1);
  tg.topics.set(9, { name: "n", open: true });
  const d = await bot.api.sendDocument(
    -100,
    new InputFile(new Uint8Array([1]), "a.txt"),
    { message_thread_id: 9, caption: "c" },
  );
  expect(d.caption).toBe("c");
});

test("calls and results", async () => {
  const { tg, bot } = setup();
  tg.topics.set(1, { name: "seed", open: true });
  const m = await bot.api.sendMessage(-100, "hello", { message_thread_id: 1 });
  expect(m.message_id).toBeGreaterThan(0);
  expect(m.chat.id).toBe(-100);
  expect(tg.callsOf("sendMessage")[0]?.text).toBe("hello");
  const t = await bot.api.createForumTopic(-100, "topic");
  expect(tg.topics.get(t.message_thread_id)).toEqual({
    name: "topic",
    open: true,
  });
  await bot.api.closeForumTopic(-100, t.message_thread_id);
  expect(tg.topics.get(t.message_thread_id)?.open).toBe(false);
  await expect(bot.api.reopenForumTopic(-100, 9999)).rejects.toThrow(
    "message thread not found",
  );
});

test("file download", async () => {
  const { tg, bot } = setup();
  tg.addFile("f1", "docs/a.bin", new Uint8Array([1, 2, 3]));
  const f = await bot.api.getFile("f1");
  const ok = await tg.fetch(
    `https://api.telegram.org/file/bot${tg.token}/${f.file_path}`,
  );
  expect(new Uint8Array(await ok.arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  expect(
    (await tg.fetch(`https://api.telegram.org/file/bot${tg.token}/nope`))
      .status,
  ).toBe(404);
});

test("bot.start receives a pushed message and bot.stop ends cleanly", async () => {
  const { tg, bot } = setup();
  const got = Promise.withResolvers<string | undefined>();
  bot.on("message", (ctx) => got.resolve(ctx.message.text));
  const started = bot.start();
  await Bun.sleep(20);
  tg.message({ chatId: -100, fromId: 1, threadId: 5, text: "ping" });
  expect(await got.promise).toBe("ping");
  await bot.stop();
  await started;
  tg.stop();
});
