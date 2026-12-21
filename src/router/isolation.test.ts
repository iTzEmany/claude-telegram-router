// Phase 1 proof: three chats at once, no message ever crosses topics.

import { afterEach, expect, test } from "bun:test";
import { openQuestion } from "../test/native-ask.ts";
import {
  type Client,
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";
import { createScreen } from "./screen.ts";

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

// fixed-seed LCG: the same shuffle on every run
function shuffle<T>(a: T[], seed = 12345): T[] {
  const out = [...a];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) % 2 ** 32;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}
const inbound = (c: Client) =>
  c.msgs.flatMap((m) => (m.type === "inbound" ? [m] : []));
const tool = (c: Client, id: string, name: string, args: unknown) => {
  c.send({ type: "tool", id, name: name as never, args });
  return c
    .next("result", c.msgs.length)
    .then(() => c.msgs.find((m) => m.type === "result" && m.id === id));
};
const mutating = () =>
  [
    "sendMessage",
    "sendDocument",
    "sendPhoto",
    "setMessageReaction",
    "editMessageText",
    "getFile",
  ].flatMap((m) => h.tg.callsOf(m));

test("3 chats x 30 messages: each client gets exactly its own, replies land in its own thread", async () => {
  h = await startHarness();
  const same = h.project("proj");
  const chats = [
    await h.join(1001, same),
    await h.join(1002, same),
    await h.join(1003, h.project("other")),
  ];
  expect(new Set(chats.map((c) => c.threadId)).size).toBe(3);

  const plan = shuffle(
    chats.flatMap((_c, k) => Array.from({ length: 10 }, (_, i) => ({ k, i }))),
  );
  expect(plan.length).toBe(30);
  const ids: Record<number, number[]> = { 0: [], 1: [], 2: [] };
  const docFile = "FILE-OF-CHAT-1";
  for (const { k, i } of plan) {
    const chat = chats[k] as (typeof chats)[number];
    const u =
      k === 1 && i === 0
        ? h.tg.message({
            chatId: GROUP,
            fromId: USER,
            threadId: chat.threadId,
            caption: `chat${k}-msg${i}`,
            document: {
              file_id: docFile,
              file_unique_id: "u1",
              file_name: "a.txt",
            },
          })
        : h.tg.message({
            chatId: GROUP,
            fromId: USER,
            threadId: chat.threadId,
            text: `chat${k}-msg${i}`,
          });
    ids[k]?.push(u.message?.message_id as number);
  }
  await waitFor(
    () => chats.every((c) => inbound(c.c).length >= 10),
    2000,
    "10 each",
  );

  // 0 crossed, nothing extra, nothing lost
  chats.forEach((chat, k) => {
    const got = inbound(chat.c);
    expect(got.length).toBe(10);
    expect(got.every((m) => m.content.startsWith(`chat${k}-`))).toBe(true);
    expect(got.map((m) => m.meta.message_id).sort()).toEqual(
      (ids[k] as number[]).map(String).sort(),
    );
    expect(got.every((m) => m.meta.chat_id === String(GROUP))).toBe(true);
  });

  // outbound: each reply lands in its own thread
  for (const [k, chat] of chats.entries()) {
    const r = await tool(chat.c, `r${k}`, "reply", {
      chat_id: String(GROUP),
      text: `reply-from-${k}`,
    });
    expect(r).toMatchObject({ ok: true });
  }
  chats.forEach((chat, k) => {
    const sent = h.tg
      .callsOf("sendMessage")
      .filter((p) => p.text === `reply-from-${k}`);
    expect(sent.map((p) => p.message_thread_id)).toEqual([chat.threadId]);
  });

  // foreign ids: chat 0 tries to use chat 1's message and file
  const [a, b] = [chats[0], chats[1]] as [
    (typeof chats)[number],
    (typeof chats)[number],
  ];
  const foreignMsg = String((ids[1] as number[])[0]);
  const before = mutating().length;
  const bad = [
    await tool(a.c, "f1", "reply", {
      chat_id: String(GROUP),
      text: "x",
      reply_to: foreignMsg,
    }),
    await tool(a.c, "f2", "react", {
      chat_id: String(GROUP),
      message_id: foreignMsg,
      emoji: "👍",
    }),
    await tool(a.c, "f3", "edit_message", {
      chat_id: String(GROUP),
      message_id: foreignMsg,
      text: "x",
    }),
    await tool(a.c, "f4", "download_attachment", { file_id: docFile }),
  ];
  expect(bad.map((r) => (r as { error?: string }).error)).toEqual([
    "message is not in this chat's topic",
    "message is not in this chat's topic",
    "message is not in this chat's topic",
    "file is not in this chat's topic",
  ]);
  expect(mutating().length).toBe(before);
  // control: the owner may use them
  expect(
    await tool(b.c, "ok1", "react", {
      chat_id: String(GROUP),
      message_id: foreignMsg,
      emoji: "👍",
    }),
  ).toMatchObject({ ok: true });
  // control for downloads: only the owner of the document may fetch it
  h.tg.addFile(docFile, "documents/a.txt", new TextEncoder().encode("hello"));
  const third = chats[2] as (typeof chats)[number];
  expect(
    await tool(third.c, "d3", "download_attachment", { file_id: docFile }),
  ).toMatchObject({ ok: false });
  expect(
    await tool(b.c, "d2", "download_attachment", { file_id: docFile }),
  ).toMatchObject({ ok: true });
});

// Every message the router puts in a topic goes to the thread id it holds for that session; a message id
// edited belongs to a message that was sent in that same thread. Covers the call kinds that exist today
// (send, edit, answerCallbackQuery); pin / delete tests are added with the steps that introduce them.
test("two sessions, a recreated topic and a stranger's tap: every send and edit stays in the session's own thread", async () => {
  h = await startHarness({ router: {} });
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const mirror = async (pid: number, kind: string, text: string) => {
    const hook = await h.connect(pid, "/x", false);
    hook.send({
      type: "mirror",
      v: 1,
      claudePid: pid,
      kind,
      text,
      parts: kind === "prompt" ? [] : [{ html: text, plain: text }],
    } as never);
  };
  const ask = (c: Client, _id: string) =>
    openQuestion(c, [{ question: "Q?", options: ["uno", "due"] }]);
  const sends = () => h.tg.callsOf("sendMessage");
  const ids = () =>
    // fake ids: one counter over sends (edits and the rest do not matter before the first edit)
    new Map(sends().map((p, i) => [i + 1, p.message_thread_id as number]));

  await mirror(1, "final", "for-a");
  await mirror(2, "final", "for-b");
  ask(a.c, "qa");
  ask(b.c, "qb");
  await waitFor(() => sends().length === 4);
  const askA = sends().findIndex((p) => String(p.text).startsWith("❓")) + 1;
  const askB =
    sends().findLastIndex((p) => String(p.text).startsWith("❓")) + 1;
  expect(ids().get(askA)).toBe(a.threadId);
  expect(ids().get(askB)).toBe(b.threadId);

  // a stranger taps A's question: nothing is edited, nothing is sent
  const kb = (sends()[askA - 1] as never as { reply_markup: Markup })
    .reply_markup.inline_keyboard;
  const data = kb[0]?.[0]?.callback_data as string; // row 1: «a) uno»
  const before = h.tg.calls.length;
  h.tg.callback({ chatId: GROUP, fromId: 999, messageId: askA, data });
  await Bun.sleep(100);
  expect(
    h.tg.calls.slice(before).filter((x) => x.method !== "answerCallbackQuery")
      .length,
  ).toBe(0);

  // the owner taps it: the edit targets A's message
  h.tg.callback({ chatId: GROUP, fromId: USER, messageId: askA, data });
  await waitFor(() => h.tg.callsOf("editMessageText").length === 1);
  expect(h.tg.callsOf("editMessageText")[0]).toMatchObject({
    chat_id: GROUP,
    message_id: askA,
  });

  // A's topic is deleted and recreated: its next message goes to the new thread, B is untouched
  h.tg.topics.delete(a.threadId);
  await mirror(1, "final", "after-delete");
  await waitFor(
    () =>
      sends().some((p) => p.text === "after-delete") &&
      a.c.msgs.filter((m) => m.type === "welcome").length === 2,
  );
  const fresh = (
    a.c.msgs.filter((m) => m.type === "welcome").at(-1) as { threadId: number }
  ).threadId;
  expect(fresh).not.toBe(a.threadId);
  await mirror(2, "final", "b-again");
  await waitFor(() => sends().some((p) => p.text === "b-again"));

  const threadOf = (text: string) =>
    sends().findLast((p) => p.text === text)?.message_thread_id;
  expect(threadOf("after-delete")).toBe(fresh);
  expect(threadOf("b-again")).toBe(b.threadId);
  // per thread: A's old thread saw its two messages and the one refused attempt, then nothing
  const Q1 = "❓ <b>Domanda 1/1</b>\nQ?";
  const texts = (t: number) =>
    sends()
      .filter((p) => p.message_thread_id === t)
      .map((p) => p.text);
  expect(texts(a.threadId)).toEqual([
    "for-a",
    Q1,
    "⚠️ <b>non riesco a rispondere</b>: rispondi nel terminale", // no terminal to press into in this harness
    "after-delete",
  ]);
  expect(texts(fresh)).toEqual(["after-delete"]);
  expect(texts(b.threadId)).toEqual(["for-b", Q1, "b-again"]);
});
type Markup = { inline_keyboard: { callback_data: string }[][] };

test("/terminale: a chat's capture is its own pane, never another's", async () => {
  const mk = (pid: number, thread: number, pane: string) =>
    ({
      claudePid: pid,
      projectDir: "/p",
      tmuxSocket: "/tmp/s",
      tmuxPane: pane,
      identity: { starttime: 1 },
      conn: { id: pid, send() {}, close() {} },
      threadId: thread,
      topicName: `c${thread}`,
      startedAt: 0,
      lastActivity: 0,
    }) as Session;
  const [a, b] = [mk(1001, 11, "%1"), mk(1002, 12, "%2")] as [Session, Session];
  const texts: string[] = [];
  const api = {
    sendMessage: async (_c: number, t: string) => (
      texts.push(t), { message_id: 1 }
    ),
  };
  const screen = createScreen(
    {
      api: api as never,
      queue: createPacedQueue({ perMinute: 1000 }),
      groupChatId: 1,
    },
    {
      registry: {
        byThread: (n) => [a, b].find((s) => s.threadId === n),
        all: () => [a, b],
        isLive: () => true,
      },
      terminal: {
        procRoot: "/nonexistent",
        isLive: () => true,
        run: async (argv) => {
          const pane = argv[argv.indexOf("-t") + 1];
          if (argv.includes("display-message"))
            return pane === "%1" ? "1001" : "1002";
          return pane === "%1" ? "SCREEN-A" : "SCREEN-B";
        },
      },
    },
  );
  await screen.post(a, 11);
  await screen.post(b, 12);
  expect(texts).toEqual([
    expect.stringMatching(/^🖼 <b>Terminale<\/b> · .+\n<pre>SCREEN-A<\/pre>$/),
    expect.stringMatching(/^🖼 <b>Terminale<\/b> · .+\n<pre>SCREEN-B<\/pre>$/),
  ]);
  // a session whose pane really belongs to another process is refused, not captured
  const liar = { ...a, claudePid: 1002 } as Session;
  await screen.post(liar, 11);
  expect(texts.length).toBe(3);
  expect(texts[2]).not.toContain("SCREEN");
});
