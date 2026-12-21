import { afterEach, expect, test } from "bun:test";
import { GrammyError } from "grammy";
import { createFakeTelegram } from "../test/fake-telegram.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { createBot } from "./bot.ts";
import { createPacedQueue } from "./queue.ts";
import { createTopicApi } from "./topic-api.ts";
import { TopicGoneError } from "./topics.ts";

const GROUP = -1001;
afterEach(stopOutboxes);
function setup(o: { backoff?: (n: number) => number } = {}) {
  const tg = createFakeTelegram();
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  let gate: Promise<void> | undefined; // holds the outbox (an outage) while set
  const real = createPacedQueue({ perMinute: 1000 });
  const outbox = testOutbox(bot.api, {
    groupChatId: GROUP,
    ...o,
    queue: {
      push: (fn) =>
        real.push(async () => {
          await gate;
          return fn();
        }),
    },
  });
  const api = createTopicApi({
    api: bot.api,
    queue: real,
    groupChatId: GROUP,
    outbox,
  });
  return {
    tg,
    api,
    outbox,
    hold: (p: Promise<void> | undefined) => {
      gate = p;
    },
  };
}
const until = async (cond: () => boolean, what: string) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 2000) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
};
const bad = (description: string) => ({
  error_code: 400,
  description: `Bad Request: ${description}`,
});

test("create returns the thread id and goes to the group", async () => {
  const { tg, api } = setup();
  const id = await api.create("proj");
  expect(tg.topics.get(id)?.name).toBe("proj");
  expect(tg.callsOf("createForumTopic")[0]).toMatchObject({
    chat_id: GROUP,
    name: "proj",
  });
});

test("close and reopen toggle the topic", async () => {
  const { tg, api } = setup();
  const id = await api.create("p");
  await api.close(id); // queued in the outbox, not awaited
  await until(() => tg.topics.get(id)?.open === false, "close");
  await api.reopen(id);
  expect(tg.topics.get(id)?.open).toBe(true);
});

test.each(["TOPIC_ID_INVALID", "TOPIC_DELETED"])(
  "a 400 %s means the topic is gone (a close of a gone topic is done)",
  async (d) => {
    const { tg, api, outbox } = setup();
    tg.failNext("closeForumTopic", bad(d));
    await api.close(5);
    await until(() => outbox.pending() === 0, "close settles");
    tg.failNext("reopenForumTopic", bad(d));
    await expect(api.reopen(5)).rejects.toBeInstanceOf(TopicGoneError);
  },
);

test("a missing thread (fake answers 'message thread not found') is gone", async () => {
  const { api } = setup();
  await expect(api.reopen(999)).rejects.toBeInstanceOf(TopicGoneError);
});

test("TOPIC_NOT_MODIFIED is success", async () => {
  const { tg, api } = setup();
  tg.failNext("closeForumTopic", bad("TOPIC_NOT_MODIFIED"));
  await api.close(5);
  tg.failNext("reopenForumTopic", bad("TOPIC_NOT_MODIFIED"));
  await api.reopen(5);
});

test("any other 400 is rethrown as is", async () => {
  const { tg, api } = setup();
  tg.failNext("reopenForumTopic", bad("chat not found"));
  const e = await api.reopen(5).catch((x) => x);
  expect(e).toBeInstanceOf(GrammyError);
  expect(e).not.toBeInstanceOf(TopicGoneError);
});

test("rename sends the name only", async () => {
  const { tg, api } = setup();
  const id = await api.create("p");
  await api.rename(id, "p · auth");
  expect(tg.topics.get(id)?.name).toBe("p · auth");
  const call = tg.callsOf("editForumTopic")[0] as Record<string, unknown>;
  expect(call).toMatchObject({ message_thread_id: id, name: "p · auth" });
  expect(call).not.toHaveProperty("icon_custom_emoji_id");
});

test("close waits behind the topic's outbox backlog; other topics are not held", async () => {
  const { tg, api, outbox } = setup({ backoff: () => 100 });
  const id = await api.create("p");
  const other = await api.create("q");
  // the topic's backlog backs off (5xx are retried inside grammY's autoRetry; a 401 reaches the outbox's back-off)
  tg.failNext("sendMessage", { error_code: 401, description: "Unauthorized" });
  outbox.put({
    pid: 1,
    thread: id,
    kind: "final",
    op: { m: "send", text: "last words" },
  });
  await api.close(id);
  outbox.put({
    pid: 2,
    thread: other,
    kind: "final",
    op: { m: "send", text: "elsewhere" },
  });
  await until(
    () => tg.callsOf("sendMessage").some((p) => p.text === "elsewhere"),
    "other topic delivered while held",
  );
  expect(tg.callsOf("closeForumTopic")).toHaveLength(0);
  await until(() => tg.topics.get(id)?.open === false, "close");
  const order = tg.calls
    .filter((c) => c.payload.message_thread_id === id)
    .map((c) => c.method)
    .filter((m) => m === "sendMessage" || m === "closeForumTopic");
  expect(order).toEqual(["sendMessage", "sendMessage", "closeForumTopic"]);
});

test("reopen while the close is in flight and the close fails: the topic ends open", async () => {
  const { tg, api, outbox } = setup({ backoff: () => 30 });
  const id = await api.create("p");
  tg.setDelay("closeForumTopic", 50);
  tg.failNext("closeForumTopic", {
    error_code: 401,
    description: "Unauthorized",
  }); // back-off, see above
  await api.close(id);
  await until(
    () => tg.callsOf("closeForumTopic").length === 1,
    "close at the api",
  );
  await api.reopen(id);
  expect(outbox.pending()).toBe(0);
  await Bun.sleep(120); // past the close's back-off: no retried close
  const ops = tg.calls
    .map((c) => c.method)
    .filter((m) => m === "closeForumTopic" || m === "reopenForumTopic");
  expect(ops).toEqual(["closeForumTopic", "reopenForumTopic"]);
  expect(tg.topics.get(id)?.open).toBe(true);
});

test("reopen while the close is in flight and the close lands: the topic ends open", async () => {
  const { tg, api } = setup();
  const id = await api.create("p");
  tg.setDelay("closeForumTopic", 50);
  await api.close(id);
  await until(
    () => tg.callsOf("closeForumTopic").length === 1,
    "close at the api",
  );
  await api.reopen(id);
  expect(tg.topics.get(id)?.open).toBe(true);
});

test("reopen cancels a close still queued: no close and no reopen reach Telegram", async () => {
  const { tg, api, outbox, hold } = setup();
  const id = await api.create("p");
  let open = () => {};
  hold(new Promise<void>((r) => (open = r)));
  outbox.put({
    pid: 1,
    thread: id,
    kind: "final",
    op: { m: "send", text: "x" },
  });
  await api.close(id);
  await api.reopen(id);
  hold(undefined);
  open();
  await until(() => outbox.pending() === 0, "backlog drained");
  expect(tg.callsOf("closeForumTopic")).toHaveLength(0);
  expect(tg.callsOf("reopenForumTopic")).toHaveLength(0);
  expect(tg.topics.get(id)?.open).toBe(true);
});
