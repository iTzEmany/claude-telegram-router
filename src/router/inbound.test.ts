import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Message, MessageReactionUpdated } from "grammy/types";
import type { RouterMessage } from "../shared/protocol.ts";
import {
  createFakeTelegram,
  type FakeTelegram,
} from "../test/fake-telegram.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { waitFor } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createBot } from "./bot.ts";
import type { Conn } from "./conn.ts";
import { createTopicChains } from "./deliver.ts";
import { createDigest } from "./digest.ts";
import { createInbound, HELP_TEXT, INACTIVE_TEXT } from "./inbound.ts";
import { createDownloader, type Downloader } from "./inbox.ts";
import { Ownership } from "./ownership.ts";
import { defaultPaneDeps } from "./pane.ts";
import { createPacedQueue } from "./queue.ts";
import { Registry } from "./registry.ts";
import { createRing } from "./ring.ts";

const GROUP = -100123;
const ALLOWED = 42;
class FakeConn implements Conn {
  sent: RouterMessage[] = [];
  constructor(readonly id: number) {}
  send(m: RouterMessage) {
    this.sent.push(m);
  }
  close() {}
}

let tg: FakeTelegram;
let dir: string;
let registry: Registry;
let ownership: Ownership;
let inbound: ReturnType<typeof createInbound>;
let conns: Record<number, FakeConn>;
let downloader: Downloader;
let chains = createTopicChains();

beforeEach(() => {
  spyOn(process.stderr, "write").mockImplementation(() => true);
  tg = createFakeTelegram();
  chains = createTopicChains();
  dir = tmpDir("inbound-");
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const queue = createPacedQueue({ perMinute: 1000 });
  ownership = new Ownership();
  registry = new Registry({ onEnd: () => {}, isAlive: () => true });
  downloader = createDownloader({
    api: bot.api,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: tg.fetch as never,
  });
  conns = {};
  for (const [pid, thread] of [
    [1001, 11],
    [1002, 12],
  ] as const) {
    const c = new FakeConn(pid);
    conns[pid] = c;
    registry.hello(c, {
      type: "hello",
      v: 1,
      claudePid: pid,
      projectDir: "/p",
    });
    registry.setTopic(pid, thread, `t${pid}`);
  }
  tg.topics.set(11, { name: "a", open: true });
  tg.topics.set(12, { name: "b", open: true });
  inbound = createInbound({
    ring: createRing(),
    digest: createDigest({ groupChatId: 1 }),
    api: bot.api,
    queue,
    groupChatId: GROUP,
    stateDir: dir,
    ownership,
    chains,
    downloader,
    outbox: testOutbox(tgApi(), { groupChatId: GROUP }),
    allowFrom: new Set([String(ALLOWED)]),
    registry,
    botId: tg.botId,
    terminal: { ...defaultPaneDeps, isLive: () => true },
  });
});
afterEach(async () => {
  await stopOutboxes();
  tg.stop();
  rmSync(dir, { recursive: true, force: true });
});
const tgApi = () =>
  createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo }).api;

let mid = 100;
const msg = (o: Record<string, unknown> = {}, thread?: number): Message =>
  ({
    message_id: ++mid,
    date: 1_700_000_000,
    chat: { id: GROUP, type: "supergroup" },
    from: { id: ALLOWED, is_bot: false, first_name: "U", username: "owner" },
    ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
    ...o,
  }) as never;
const sess = (pid: number) =>
  registry.byThread(pid === 1001 ? 11 : 12) as NonNullable<
    ReturnType<Registry["byThread"]>
  >;
const nothing = () => {
  expect(tg.calls).toEqual([]);
  expect(conns[1001]?.sent).toEqual([]);
  expect(conns[1002]?.sent).toEqual([]);
};

test("dropped without any effect", async () => {
  const cases: Message[] = [
    msg({ text: "x", from: { id: 7, is_bot: false, first_name: "X" } }, 11),
    msg({ forum_topic_created: { name: "n", icon_color: 1 } }, 11),
    msg(
      { text: "x", from: { id: ALLOWED, is_bot: true, first_name: "B" } },
      11,
    ),
    msg({ text: "x", chat: { id: -999, type: "supergroup" } }, 11), // allowed user, other chat
  ];
  for (const c of cases) await inbound.onMessage(c);
  nothing();
});

test("foreign group message from a stranger: leaveChat", async () => {
  await inbound.onMessage(
    msg({
      text: "x",
      chat: { id: -999, type: "supergroup" },
      from: { id: 7, is_bot: false, first_name: "X" },
    }),
  );
  expect(tg.callsOf("leaveChat")).toEqual([{ chat_id: -999 }]);
  expect(tg.callsOf("sendMessage")).toEqual([]);
});

test("General gets the help text without a thread", async () => {
  await inbound.onMessage(msg({ text: "hi" }));
  await Bun.sleep(50);
  expect(tg.callsOf("sendMessage")).toEqual([
    {
      chat_id: GROUP,
      disable_notification: true,
      text: HELP_TEXT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    },
  ]);
  nothing_delivered();
});
const nothing_delivered = () => {
  expect(conns[1001]?.sent).toEqual([]);
  expect(conns[1002]?.sent).toEqual([]);
};

test("unknown topic and session in grace: inactive notice, nothing delivered", async () => {
  tg.topics.set(13, { name: "c", open: true });
  await inbound.onMessage(msg({ text: "a" }, 13));
  registry.disconnected(conns[1002] as FakeConn);
  await inbound.onMessage(msg({ text: "b" }, 12));
  await Bun.sleep(50);
  expect(tg.callsOf("sendMessage")).toEqual([
    {
      chat_id: GROUP,
      disable_notification: true,
      message_thread_id: 13,
      text: INACTIVE_TEXT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    },
    {
      chat_id: GROUP,
      disable_notification: true,
      message_thread_id: 12,
      text: INACTIVE_TEXT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    },
  ]);
  nothing_delivered();
});

test("text and document reach only the topic's session, ownership per pid", async () => {
  const t = msg({ text: "hello" }, 11);
  await inbound.onMessage(t);
  const doc = msg(
    {
      caption: "see",
      document: {
        file_id: "D1",
        file_unique_id: "u",
        file_name: "a<b>.pdf",
        mime_type: "application/pdf",
        file_size: 5,
      },
    },
    11,
  );
  await inbound.onMessage(doc);
  await waitFor(() => conns[1001]?.sent.length === 2);
  expect(conns[1002]?.sent).toEqual([]);
  expect(conns[1001]?.sent).toEqual([
    {
      type: "inbound",
      content: "hello",
      meta: {
        chat_id: String(GROUP),
        message_id: String(t.message_id),
        user: "owner",
        user_id: "42",
        ts: "2023-11-14T22:13:20.000Z",
      },
    },
    {
      type: "inbound",
      content: "see",
      meta: {
        chat_id: String(GROUP),
        message_id: String(doc.message_id),
        user: "owner",
        user_id: "42",
        ts: "2023-11-14T22:13:20.000Z",
        attachment_kind: "document",
        attachment_file_id: "D1",
        attachment_size: "5",
        attachment_mime: "application/pdf",
        attachment_name: "a_b_.pdf",
      },
    },
  ]);
  expect(ownership.hasMessage(sess(1001), t.message_id)).toBe(true);
  expect(ownership.hasMessage(sess(1002), t.message_id)).toBe(false);
  expect(ownership.hasFile(sess(1001), "D1")).toBe(true);
  expect(ownership.hasFile(sess(1002), "D1")).toBe(false);
  expect(tg.callsOf("getFile")).toEqual([]);
});

const photo = [
  { file_id: "P-small", file_unique_id: "us", width: 1, height: 1 },
  { file_id: "P-big", file_unique_id: "ub", width: 9, height: 9 },
];

test("photo is downloaded into the inbox (0600) and its path put in meta", async () => {
  tg.addFile("P-big", "photos/f.jpg", new Uint8Array([1, 2]));
  await inbound.onMessage(msg({ photo }, 11));
  await waitFor(() => conns[1001]?.sent.length === 1);
  const m = conns[1001]?.sent[0] as Extract<RouterMessage, { type: "inbound" }>;
  expect(m.content).toBe("(photo)");
  const p = m.meta.image_path as string;
  expect(existsSync(p)).toBe(true);
  expect(statSync(p).mode & 0o777).toBe(0o600);
  expect(ownership.hasFile(sess(1001), "P-big")).toBe(true);
});

test("photo download failure: delivered without image_path", async () => {
  await inbound.onMessage(msg({ photo, caption: "c" }, 11)); // file unknown to the fake
  await waitFor(() => conns[1001]?.sent.length === 1);
  const m = conns[1001]?.sent[0] as Extract<RouterMessage, { type: "inbound" }>;
  expect(m.content).toBe("c");
  expect(m.meta.image_path).toBeUndefined();
});

test("my_chat_member: added elsewhere leaves, our group does not", async () => {
  const upd = (chatId: number, status: string, userId = tg.botId) =>
    ({
      chat: { id: chatId, type: "supergroup" },
      new_chat_member: { status, user: { id: userId, is_bot: true } },
    }) as never;
  await inbound.onMyChatMember(upd(GROUP, "member"));
  await inbound.onMyChatMember(upd(-5, "left"));
  await inbound.onMyChatMember(upd(-6, "member", 1)); // someone else
  expect(tg.callsOf("leaveChat")).toEqual([]);
  await inbound.onMyChatMember(upd(-5, "member"));
  expect(tg.callsOf("leaveChat")).toEqual([{ chat_id: -5 }]);
});

test("notices do not block onMessage behind a busy queue", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const q = createPacedQueue({ perMinute: 1000 });
  void q.push(() => gate);
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const ib = createInbound({
    ring: createRing(),
    digest: createDigest({ groupChatId: 1 }),
    api: bot.api,
    queue: q,
    groupChatId: GROUP,
    stateDir: dir,
    ownership,
    chains,
    downloader,
    outbox: testOutbox(tgApi(), { groupChatId: GROUP }),
    allowFrom: new Set([String(ALLOWED)]),
    registry,
    botId: tg.botId,
    terminal: { ...defaultPaneDeps, isLive: () => true },
  });
  const quick = (p: Promise<void>) =>
    Promise.race([p.then(() => "done"), Bun.sleep(100).then(() => "blocked")]);
  expect(await quick(ib.onMessage(msg({ text: "hi" })))).toBe("done");
  expect(await quick(ib.onMessage(msg({ text: "hi" }, 99)))).toBe("done");
  release();
});

test("bye during the photo download: inactive notice, nothing delivered, no ownership", async () => {
  tg.addFile("P-big", "photos/f.jpg", new Uint8Array([1]));
  const slow: Downloader = {
    download: async (id) => {
      registry.bye(conns[1001] as FakeConn);
      return downloader.download(id);
    },
  };
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const ib = createInbound({
    digest: createDigest({ groupChatId: 1 }),
    ring: createRing(),
    api: bot.api,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: GROUP,
    stateDir: dir,
    ownership,
    chains,
    downloader: slow,
    outbox: testOutbox(tgApi(), { groupChatId: GROUP }),
    allowFrom: new Set([String(ALLOWED)]),
    registry,
    botId: tg.botId,
    terminal: { ...defaultPaneDeps, isLive: () => true },
  });
  const m = msg({ photo }, 11);
  const s1 = sess(1001);
  await ib.onMessage(m);
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(conns[1001]?.sent).toEqual([]);
  expect(ownership.hasMessage(s1, m.message_id)).toBe(false);
  expect(tg.callsOf("sendMessage")).toEqual([
    {
      chat_id: GROUP,
      disable_notification: true,
      message_thread_id: 11,
      text: INACTIVE_TEXT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    },
  ]);
});

const mk = (over: Record<string, unknown> = {}, dl: Downloader = downloader) =>
  createInbound({
    digest: createDigest({ groupChatId: 1 }),
    ring: createRing(),
    api: createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo })
      .api,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: GROUP,
    stateDir: dir,
    ownership,
    chains,
    downloader: dl,
    outbox: testOutbox(tgApi(), { groupChatId: GROUP }),
    allowFrom: new Set([String(ALLOWED)]),
    registry,
    botId: tg.botId,
    terminal: { ...defaultPaneDeps, isLive: () => true },
    ...over,
  });

test("a live thread id without is_topic_message is General: help, not delivered", async () => {
  await inbound.onMessage(msg({ text: "hi", message_thread_id: 11 }));
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(tg.callsOf("sendMessage")).toEqual([
    {
      chat_id: GROUP,
      disable_notification: true,
      text: HELP_TEXT,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    },
  ]);
  nothing_delivered();
});

test("uploader names are sanitised: newline, semicolon and brackets", async () => {
  await inbound.onMessage(
    msg({ document: { file_id: "D", file_name: "a\nb;c[d]e.txt" } }, 11),
  );
  const m = conns[1001]?.sent[0] as Extract<RouterMessage, { type: "inbound" }>;
  expect(m.meta.attachment_name).toBe("a_b_c_d_e.txt");
  expect(m.content).toBe("(document: a_b_c_d_e.txt)");
});

test("my_chat_member: administrator in a foreign chat leaves", async () => {
  const upd = (status: string) =>
    ({
      chat: { id: -5, type: "supergroup" },
      new_chat_member: { status, user: { id: tg.botId, is_bot: true } },
    }) as never;
  await inbound.onMyChatMember(upd("administrator"));
  expect(tg.callsOf("leaveChat")).toEqual([{ chat_id: -5 }]);
  expect(tg.callsOf("leaveChat")).toHaveLength(1);
});

test("a stranger in a private chat does not trigger leaveChat", async () => {
  await inbound.onMessage(
    msg({
      text: "x",
      chat: { id: 7, type: "private" },
      from: { id: 7, is_bot: false, first_name: "X" },
    }),
  );
  expect(tg.callsOf("leaveChat")).toEqual([]);
});

test("disconnect (not bye) during the photo download: inactive notice, nothing delivered", async () => {
  tg.addFile("P-big", "photos/f.jpg", new Uint8Array([1]));
  const ib = mk(
    {},
    {
      download: async (id) => {
        registry.disconnected(conns[1001] as FakeConn);
        return downloader.download(id);
      },
    },
  );
  const m = msg({ photo }, 11);
  await ib.onMessage(m);
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(conns[1001]?.sent).toEqual([]);
  expect(ownership.hasMessage(sess(1001), m.message_id)).toBe(false);
  expect(tg.callsOf("sendMessage")[0]).toMatchObject({
    text: INACTIVE_TEXT,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
});

test("a hung photo download in topic A does not delay topic B; order within A is kept", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const ib = mk(
    {},
    {
      download: async () => {
        await gate;
        return "/inbox/p.jpg";
      },
    },
  );
  const quick = (p: Promise<void>) =>
    Promise.race([p.then(() => "done"), Bun.sleep(200).then(() => "blocked")]);
  expect(await quick(ib.onMessage(msg({ photo }, 11)))).toBe("done");
  expect(await quick(ib.onMessage(msg({ text: "second" }, 11)))).toBe("done");
  expect(await quick(ib.onMessage(msg({ text: "B" }, 12)))).toBe("done");
  expect(conns[1002]?.sent).toHaveLength(1); // B delivered at once
  expect(conns[1001]?.sent).toEqual([]);
  release();
  await waitFor(() => conns[1001]?.sent.length === 2);
  expect(
    conns[1001]?.sent.map((x) => (x as { content: string }).content),
  ).toEqual(["(photo)", "second"]);
});

test("notice flood: one help per 60 s in General, one inactive per thread per 60 s", async () => {
  let t = 1000;
  const ib = mk({ now: () => t });
  tg.topics.set(13, { name: "c", open: true });
  for (let i = 0; i < 5; i++) {
    await ib.onMessage(msg({ text: "hi" }));
    await ib.onMessage(msg({ text: "a" }, 13));
  }
  await ib.onMessage(msg({ text: "b" }, 14)); // another thread still gets its own
  await waitFor(() => tg.callsOf("sendMessage").length === 3);
  await Bun.sleep(30);
  expect(tg.callsOf("sendMessage")).toHaveLength(3);
  t += 60_000;
  await ib.onMessage(msg({ text: "hi" }));
  await waitFor(() => tg.callsOf("sendMessage").length === 4);
});

test("per-topic chain: a slow photo does not delay another topic, order within a topic is kept", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const ib = mk(
    {},
    {
      download: async () => {
        await gate;
        return "/x.jpg";
      },
    },
  );
  await ib.onMessage(msg({ photo }, 11));
  await ib.onMessage(msg({ text: "after" }, 11));
  await ib.onMessage(msg({ text: "other" }, 12));
  await waitFor(() => conns[1002]?.sent.length === 1);
  expect(conns[1001]?.sent).toEqual([]);
  release();
  await waitFor(() => conns[1001]?.sent.length === 2);
  expect(
    conns[1001]?.sent.map((m) => (m.type === "inbound" ? m.content : "")),
  ).toEqual(["(photo)", "after"]);
});

const sentContents = (pid: number) =>
  conns[pid]?.sent.map((m) => (m.type === "inbound" ? m.content : "")) ?? [];
const deferred = () => {
  let release: () => void = () => {};
  const p = new Promise<void>((r) => {
    release = r;
  });
  return { p, release };
};

test("chain: m1 done, m2 slow photo in flight, m3 text waits for m2", async () => {
  const g = deferred();
  const ib = mk(
    {},
    {
      download: async () => {
        await g.p;
        return "/x.jpg";
      },
    },
  );
  await ib.onMessage(msg({ text: "m1" }, 11));
  await waitFor(() => sentContents(1001).length === 1);
  await waitFor(() => chains.idle());
  await ib.onMessage(msg({ photo }, 11));
  await ib.onMessage(msg({ text: "m3" }, 11));
  await Bun.sleep(50);
  expect(sentContents(1001)).toEqual(["m1"]);
  g.release();
  await waitFor(() => sentContents(1001).length === 3);
  expect(sentContents(1001)).toEqual(["m1", "(photo)", "m3"]);
  await waitFor(() => chains.idle());
});

test("chain: a throwing send or download leaves the topic usable", async () => {
  const ib = mk(
    {},
    {
      download: async () => {
        throw new Error("boom");
      },
    },
  );
  const c = conns[1001] as FakeConn;
  const send = c.send.bind(c);
  c.send = () => {
    c.send = send;
    throw new Error("send failed");
  };
  await ib.onMessage(msg({ text: "lost" }, 11));
  await ib.onMessage(msg({ photo }, 11)); // download throws: delivered without image
  await ib.onMessage(msg({ text: "next" }, 11));
  await waitFor(() => sentContents(1001).length === 2);
  expect(sentContents(1001)).toEqual(["(photo)", "next"]);
  await waitFor(() => chains.idle());
});

test("lastActivity moves after an inbound", async () => {
  const s = sess(1001);
  s.lastActivity = 0;
  await inbound.onMessage(msg({ text: "hi" }, 11));
  await waitFor(() => sentContents(1001).length === 1);
  expect(s.lastActivity).toBeGreaterThan(0);
});

test("topic reassigned during the photo download: inactive notice, nothing delivered", async () => {
  const ib = mk(
    {},
    {
      download: async () => {
        registry.setTopic(1001, 99, "moved");
        return "/x.jpg";
      },
    },
  );
  await ib.onMessage(msg({ photo }, 11));
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(conns[1001]?.sent).toEqual([]);
});

test("/stop and /help run off the chain while it is blocked; typed commands wait", async () => {
  chains.enqueue(11, () => new Promise<void>(() => {})); // a slow download, say
  await inbound.onMessage(msg({ text: "/help" }, 11));
  await inbound.onMessage(msg({ text: "/stop" }, 11));
  await waitFor(() => tg.callsOf("sendMessage").length === 2);
  expect(tg.callsOf("sendMessage")[0]?.text).toBe(HELP_TEXT);
  await inbound.onMessage(msg({ text: "hello" }, 11));
  await Bun.sleep(50);
  expect(conns[1001]?.sent).toEqual([]); // ordered behind the blocked step
});

function voiceSetup(body: string, over: Record<string, unknown> = {}) {
  const p = join(dir, "t.sh");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  const received: number[] = [];
  const ib = mk({
    transcribeCmd: p,
    transcribeTimeoutMs: 300,
    presence: { received: (id: number, _s: unknown) => received.push(id) },
    ...over,
  });
  tg.addFile("V1", "voice/v.ogg", new Uint8Array([1, 2]));
  return { ib, received };
}
const sentTo = (pid: number) =>
  (conns[pid]?.sent ?? []) as Extract<RouterMessage, { type: "inbound" }>[];

test("voice: echo in the topic, transcription + path to the chat, presence", async () => {
  const { ib, received } = voiceSetup('echo "ciao mondo"');
  const m = msg({ voice: { file_id: "V1", file_size: 2 } }, 11);
  await ib.onMessage(m);
  await waitFor(() => sentTo(1001).length === 1);
  const call = tg.callsOf("sendMessage")[0] as Record<string, unknown>;
  expect(call.text).toBe("🎙 ciao mondo");
  expect(call.disable_notification).toBe(true);
  const c = sentTo(1001)[0]?.content as string;
  expect(c).toMatch(/^ciao mondo\n\(audio: .*\)$/);
  expect(received).toEqual([m.message_id]);
});

test("audio is transcribed too", async () => {
  const { ib } = voiceSetup('echo "brano"');
  await ib.onMessage(msg({ audio: { file_id: "V1", file_size: 2 } }, 11));
  await waitFor(() => sentTo(1001).length === 1);
  expect(sentTo(1001)[0]?.content).toMatch(/^brano\n\(audio: /);
});

test.each([
  ["failure exit", "exit 1"],
  ["empty output", "echo"],
  ["timeout", "sleep 5"],
])("voice %s: failure notice and untranscribed delivery", async (_n, body) => {
  const { ib, received } = voiceSetup(body);
  await ib.onMessage(msg({ voice: { file_id: "V1", file_size: 2 } }, 11));
  await waitFor(() => sentTo(1001).length === 1);
  expect(sentTo(1001)[0]?.content).toMatch(/^\(audio non trascritto: .*\)$/);
  expect(String(tg.callsOf("sendMessage")[0]?.text)).toMatch(
    /^trascrizione non riuscita: file salvato in /,
  );
  expect(received.length).toBe(1);
});

test("a slow transcription in topic A does not delay topic B", async () => {
  const { ib } = voiceSetup('sleep 1; echo "lento"', {
    transcribeTimeoutMs: 5000,
  });
  await ib.onMessage(msg({ voice: { file_id: "V1", file_size: 2 } }, 11));
  await ib.onMessage(msg({ text: "veloce" }, 12));
  await waitFor(() => sentTo(1002).length === 1);
  expect(sentTo(1001).length).toBe(0);
  await waitFor(() => sentTo(1001).length === 1, 3000);
});

test("voice: caption kept, control chars stripped, caps via cut", async () => {
  const { ib } = voiceSetup(
    'printf "a\\001b\\tc\\n"; head -c 9000 /dev/zero | tr "\\0" x',
  );
  await ib.onMessage(
    msg({ voice: { file_id: "V1", file_size: 2 }, caption: "didascalia" }, 11),
  );
  await waitFor(() => sentTo(1001).length === 1);
  const c = sentTo(1001)[0]?.content as string;
  expect(c.startsWith("didascalia\nab\tc\nxxx")).toBe(true);
  expect(c).not.toContain("\u0001");
  expect(c.length).toBeLessThan(8100 + 60 + 40);
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(String(tg.callsOf("sendMessage")[0]?.text).length).toBe(3503); // "🎙 " + 3500;
});

test("voice: delivery does not wait for the echo", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const queue = createPacedQueue({ perMinute: 1000 });
  void queue.push(() => gate); // mirror traffic holding the queue
  const { ib } = voiceSetup('echo "ciao"', { queue });
  await ib.onMessage(msg({ voice: { file_id: "V1", file_size: 2 } }, 11));
  await waitFor(() => sentTo(1001).length === 1);
  expect(tg.callsOf("sendMessage").length).toBe(0);
  release();
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
});

test("voice over 20 MB: not downloaded, notice echoed, delivered as untranscribed", async () => {
  const { ib } = voiceSetup('echo "x"');
  await ib.onMessage(
    msg({ voice: { file_id: "V1", file_size: 21 * 1024 * 1024 } }, 11),
  );
  await waitFor(() => sentTo(1001).length === 1);
  expect(sentTo(1001)[0]?.content).toBe("(audio non scaricato)");
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(String(tg.callsOf("sendMessage")[0]?.text)).toMatch(
    /^vocale non scaricato: troppo grande/,
  );
});

test("document over 20 MB: not downloaded, note in the chat, notice in the topic, no attachment fields", async () => {
  const { ib } = voiceSetup('echo "x"');
  await ib.onMessage(
    msg(
      {
        document: {
          file_id: "D9",
          file_name: "big<1>.zip",
          file_size: 25 * 1024 * 1024,
        },
      },
      11,
    ),
  );
  await waitFor(() => sentTo(1001).length === 1);
  const m = conns[1001]?.sent[0] as { content: string; meta: object };
  expect(m.content).toBe("(file big_1_.zip troppo grande, non scaricato)");
  expect(Object.keys(m.meta).some((k) => k.startsWith("attachment"))).toBe(
    false,
  );
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(String(tg.callsOf("sendMessage")[0]?.text)).toBe(
    "file troppo grande per il bot (limite 20 MB)",
  );
  expect(tg.callsOf("getFile")).toHaveLength(0);
});

test("document without file_size or exactly 20 MiB is downloaded as before; caption and control chars with a big one", async () => {
  const { ib } = voiceSetup('echo "x"');
  tg.addFile("D1", "documents/a.bin", new Uint8Array([1]));
  await ib.onMessage(
    msg({ document: { file_id: "D1", file_name: "a.bin" } }, 11),
  );
  await ib.onMessage(
    msg(
      {
        document: {
          file_id: "D1",
          file_name: "b.bin",
          file_size: 20 * 1024 * 1024,
        },
      },
      11,
    ),
  );
  await waitFor(() => sentTo(1001).length === 2);
  expect(sentTo(1001).every((x) => x.meta.attachment_file_id === "D1")).toBe(
    true,
  );
  await ib.onMessage(
    msg(
      {
        caption: "look",
        document: {
          file_id: "D2",
          file_name: `x\u0007\u202ey${"z".repeat(300)}`,
          file_size: 20 * 1024 * 1024 + 1,
        },
      },
      11,
    ),
  );
  await waitFor(() => sentTo(1001).length === 3);
  const c = sentTo(1001)[2]?.content as string;
  expect(c.startsWith("look\n(file xy")).toBe(true);
  expect(c.length).toBeLessThan(160);
});

test("voice download failure: notice echoed", async () => {
  const { ib } = voiceSetup('echo "x"');
  await ib.onMessage(msg({ voice: { file_id: "MISSING", file_size: 2 } }, 11));
  await waitFor(() => tg.callsOf("sendMessage").length === 1);
  expect(String(tg.callsOf("sendMessage")[0]?.text)).toBe(
    "vocale non scaricato: errore di scaricamento",
  );
});

test("voice echo is not sent when delivery failed (session gone)", async () => {
  const { ib } = voiceSetup('sleep 0.2; echo "x"', {
    transcribeTimeoutMs: 5000,
  });
  await ib.onMessage(msg({ voice: { file_id: "V1", file_size: 2 } }, 11));
  registry.disconnected(conns[1001] as never);
  await Bun.sleep(500);
  expect(
    tg.callsOf("sendMessage").every((c) => !String(c.text).startsWith("🎙")),
  ).toBe(true);
});

// R-62 reactions
const react = (over: Record<string, unknown> = {}, emoji = ["👍"]) =>
  ({
    chat: { id: GROUP, type: "supergroup" },
    message_id: 500,
    user: { id: ALLOWED, is_bot: false, first_name: "U", username: "owner" },
    date: 1_700_000_000,
    old_reaction: [],
    new_reaction: emoji.map((e) => ({ type: "emoji", emoji: e })),
    ...over,
  }) as unknown as MessageReactionUpdated;
const known = new Map([
  [500, { threadId: 11, claudePid: 1001, text: "hello\nworld" }],
]);
let perm = false;
const rib = () =>
  mk({
    reactions: {
      lookup: (m: number) => known.get(m),
      isPermissionMessage: () => perm,
    },
  });
const flush = () => Bun.sleep(30);
const texts = (pid: number) =>
  (conns[pid]?.sent ?? []).map((m) => (m as { content?: string }).content);

test("reaction 👍 delivers «sì» with the quote, 👎 «no»", async () => {
  const ib = rib();
  ib.onReaction(react());
  ib.onReaction(react({}, ["👎"]));
  await flush();
  expect(texts(1001)).toEqual(["sì\n> hello world", "no\n> hello world"]);
  expect(texts(1002)).toEqual([]);
});

test("reaction removal, both thumbs or another emoji deliver nothing", async () => {
  const ib = rib();
  ib.onReaction(react({ old_reaction: [{ type: "emoji", emoji: "👍" }] }, []));
  ib.onReaction(react({}, ["👍", "👎"]));
  ib.onReaction(react({}, ["❤"]));
  await flush();
  nothing_delivered();
});

test("reaction on a permission message never delivers", async () => {
  perm = true;
  rib().onReaction(react());
  await flush();
  perm = false;
  nothing_delivered();
});

test("reaction from a non-owner, another chat or an unknown message delivers nothing", async () => {
  const ib = rib();
  ib.onReaction(react({ user: { id: 7, is_bot: false, first_name: "X" } }));
  ib.onReaction(react({ chat: { id: -999, type: "supergroup" } }));
  ib.onReaction(react({ message_id: 501 })); // General or other: not in the map
  await flush();
  nothing_delivered();
});

test("reaction_seen counts owner reactions even when nothing is delivered; no text, no ids", async () => {
  const w = spyOn(process.stderr, "write");
  w.mockClear();
  const ib = rib();
  ib.onReaction(react({ message_id: 501 })); // unknown message
  ib.onReaction(react({ chat: { id: -999, type: "supergroup" } })); // not the owner in the group
  await flush();
  const out = w.mock.calls.map((c) => String(c[0])).join("");
  expect(out.match(/inbound\.reaction_seen/g)).toHaveLength(1);
  expect(out).not.toContain("inbound.reaction ");
});

test("reaction is not captured by a pending «Altro» form", async () => {
  const captureText = () => true;
  const ib = mk({
    forms: { captureText, withdrawOpen: () => 0 },
    reactions: {
      lookup: (m: number) => known.get(m),
      isPermissionMessage: () => false,
    },
  });
  ib.onReaction(react());
  await flush();
  expect(texts(1001)).toEqual(["sì\n> hello world"]);
});

test("message_reaction is requested from Telegram", async () => {
  const { ALLOWED_UPDATES } = await import("./polling.ts");
  expect(ALLOWED_UPDATES).toContain("message_reaction");
});

const up = { type: "emoji", emoji: "👍" };
test("reaction: only a newly added thumb counts (❤ added to a 👍 is nothing, 👍→👎 is «no»)", async () => {
  const ib = rib();
  ib.onReaction(react({ old_reaction: [up] }, ["👍", "❤"]));
  await flush();
  nothing_delivered();
  ib.onReaction(react({ old_reaction: [up] }, ["👎"]));
  await flush();
  expect(texts(1001)).toEqual(["no\n> hello world"]);
});

test("reaction on a message of an older session of a reused topic delivers nothing", async () => {
  known.set(502, { threadId: 11, claudePid: 999, text: "old" });
  rib().onReaction(react({ message_id: 502 }));
  await flush();
  known.delete(502);
  nothing_delivered();
});

test("reaction: session without connection or ended before the chain runs delivers nothing", async () => {
  const ib = rib();
  const gate = deferred();
  chains.enqueue(11, () => gate.p);
  ib.onReaction(react());
  registry.disconnected(conns[1001] as FakeConn);
  gate.release();
  await flush();
  nothing_delivered();
  ib.onReaction(react()); // grace: no conn
  await flush();
  nothing_delivered();
});

test("an owner message delivered to a chat clears its presence window (R-92)", async () => {
  const cleared: number[] = [];
  const ib = mk({
    ring: {
      phoneMessage: (s: { claudePid: number }) => cleared.push(s.claudePid),
    },
  });
  await ib.onMessage(msg({ text: "ciao", message_thread_id: 11 }, 11));
  await waitFor(() => sentTo(1001).length === 1);
  expect(cleared).toEqual([1001]);
});
