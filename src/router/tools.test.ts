import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ToolCall } from "../shared/protocol.ts";
import { eventsOf } from "../test/events-kit.ts";
import { createFakeTelegram } from "../test/fake-telegram.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { createBot } from "./bot.ts";
import type { RouterCtx } from "./context.ts";
import { createTopicChains } from "./deliver.ts";
import { createDigest } from "./digest.ts";
import { addSecret, resetSecrets } from "./log.ts";
import { Ownership } from "./ownership.ts";
import { createPacedQueue, type PacedQueue } from "./queue.ts";
import { createQuiet } from "./quiet.ts";
import type { Session } from "./registry.ts";
import { createRing } from "./ring.ts";
import { runTool } from "./tools.ts";

const GROUP = -1001;
const THREAD = 7;
const PID = 1001;
let tg: ReturnType<typeof createFakeTelegram>;
let ctx: RouterCtx;
let dir: string;
let downloads: string[];
let queue: PacedQueue;
let gate: Promise<void> | null;

const session = { claudePid: PID, threadId: THREAD } as Session;
const other = { claudePid: PID + 1, threadId: 8 } as Session;
// The router's layout: <state>/outbox, so a doc path is vetted against <state> when it is sent.
const outboxFor = (api: unknown) =>
  testOutbox(api, {
    groupChatId: GROUP,
    queue,
    dir: join(dir, "state", "outbox"),
  });
let n = 0;
const call = (name: ToolCall["name"], args: unknown): ToolCall => ({
  type: "tool",
  id: `c${++n}`,
  name,
  args,
});
const run = (name: ToolCall["name"], args: unknown, ackMs?: number) =>
  runTool(ctx, session, call(name, args), {
    events: eventsOf(createDigest({ groupChatId: 1 })),
    ackMs,
  });
const sends = () =>
  [
    "sendMessage",
    "sendPhoto",
    "sendDocument",
    "setMessageReaction",
    "editMessageText",
    "getFile",
  ].flatMap((m) => tg.callsOf(m));

beforeEach(() => {
  tg = createFakeTelegram();
  tg.topics.set(THREAD, { name: "t", open: true });
  dir = tmpDir("tools-");
  mkdirSync(join(dir, "state", "inbox"), { recursive: true });
  downloads = [];
  gate = null;
  const real = createPacedQueue({ perMinute: 1000 });
  queue = {
    ...real,
    push: (fn) =>
      real.push(async () => {
        await gate;
        return fn();
      }),
  } as PacedQueue;
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  ctx = {
    api: bot.api,
    queue,
    groupChatId: GROUP,
    stateDir: join(dir, "state"),
    ownership: new Ownership(),
    chains: createTopicChains(),
    outbox: outboxFor(bot.api),
    downloader: {
      download: async (id) => {
        downloads.push(id);
        return `/inbox/${id}`;
      },
    },
  };
  ctx.ownership.addMessage(session, 50);
  ctx.ownership.addFile(session, "mine");
});
afterEach(async () => {
  await stopOutboxes();
  queue.stop();
  resetSecrets();
});

test("reply goes to the session thread, chunked, reply_parameters on the first chunk only, ids owned", async () => {
  const r = await run("reply", {
    chat_id: "376", // a DM id: ignored, the topic comes from the session
    text: "x".repeat(5000),
    reply_to: "50",
  });
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringMatching(/^sent 2 parts \(ids: \d+, \d+\)$/),
  });
  const c = tg.callsOf("sendMessage");
  expect(c).toHaveLength(2);
  expect(c.map((p) => p.message_thread_id)).toEqual([THREAD, THREAD]);
  expect(c.map((p) => p.reply_parameters)).toEqual([
    { message_id: 50 },
    undefined,
  ]);
  expect(String(c[0]?.text).length).toBe(4096);
  const ids =
    String((r as { text: string }).text)
      .match(/\d+/g)
      ?.slice(1)
      .map(Number) ?? [];
  for (const id of ids)
    expect(ctx.ownership.hasMessage(session, id)).toBe(true);
  expect(ctx.ownership.hasMessage(other, ids[0] as number)).toBe(false);
});

test("react and edit go through the queue to the owned message", async () => {
  const base = { chat_id: String(GROUP), message_id: "50" };
  expect(await run("react", { ...base, emoji: "👍" })).toMatchObject({
    ok: true,
    text: "reacted",
  });
  expect(await run("edit_message", { ...base, text: "new" })).toMatchObject({
    ok: true,
    text: "edited (id: 50)",
  });
  expect(tg.callsOf("setMessageReaction")).toHaveLength(1);
  expect(tg.callsOf("editMessageText")[0]).toMatchObject({
    chat_id: GROUP,
    message_id: 50,
    text: "new",
  });
});

test("rejected without any Telegram call", async () => {
  ctx.ownership.addMessage(other, 99); // another pid's message
  ctx.ownership.addFile(other, "theirs");
  const g = String(GROUP);
  const cases: [ToolCall["name"], unknown, RegExp][] = [
    ["reply", { chat_id: g }, /invalid arguments: text/],
    [
      "reply",
      { chat_id: g, text: "a", reply_to: "99" },
      /message is not in this chat's topic/,
    ],
    [
      "reply",
      { chat_id: g, text: "a", reply_to: "abc" },
      /message is not in this chat's topic/,
    ],
    [
      "react",
      { chat_id: g, message_id: "99", emoji: "👍" },
      /message is not in this chat's topic/,
    ],
    [
      "edit_message",
      { chat_id: g, message_id: "99", text: "a" },
      /message is not in this chat's topic/,
    ],
    ["download_attachment", { file_id: "theirs" }, /not in this chat's topic/],
  ];
  for (const [name, args, re] of cases) {
    const r = await run(name, args);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(re) });
  }
  expect(sends()).toHaveLength(0);
  expect(downloads).toEqual([]);
  expect(await run("download_attachment", { file_id: "mine" })).toMatchObject({
    ok: true,
    text: "/inbox/mine",
  });
  const noTopic = await runTool(
    ctx,
    { ...session, threadId: null },
    call("reply", { chat_id: g, text: "a" }),
    { events: eventsOf(createDigest({ groupChatId: 1 })) },
  );
  expect(noTopic).toMatchObject({
    ok: false,
    error: "this chat has no topic yet",
  });
});

test("files: unsafe paths rejected, inbox and outside files sent by extension", async () => {
  const state = join(dir, "state");
  writeFileSync(join(state, ".env"), "TOKEN=x");
  symlinkSync(join(state, ".env"), join(dir, "link.txt"));
  mkdirSync(join(dir, "adir"));
  const bad = [
    "rel.txt",
    join(dir, "missing.txt"),
    join(dir, "adir"),
    join(state, ".env"),
    join(dir, "link.txt"),
  ];
  for (const f of bad) {
    const r = await run("reply", {
      chat_id: String(GROUP),
      text: "t",
      files: [f],
    });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining("files[0]"),
    });
  }
  expect(sends()).toHaveLength(0);

  writeFileSync(join(state, "inbox", "a.png"), "x");
  writeFileSync(join(dir, "b.txt"), "x");
  const r = await run("reply", {
    chat_id: String(GROUP),
    text: "t",
    files: [join(state, "inbox", "a.png"), join(dir, "b.txt")],
  });
  expect(r).toMatchObject({ ok: true });
  expect(tg.callsOf("sendPhoto")).toHaveLength(1);
  expect(tg.callsOf("sendDocument")).toHaveLength(1);
  expect(tg.callsOf("sendPhoto")[0]?.message_thread_id).toBe(String(THREAD));
  expect(tg.callsOf("sendDocument")[0]?.message_thread_id).toBe(String(THREAD));
});

test("reply: a file over the upload limit is skipped and named, text and the other files still go", async () => {
  writeFileSync(join(dir, "big.bin"), "");
  truncateSync(join(dir, "big.bin"), 60 * 1024 * 1024);
  writeFileSync(join(dir, "small.txt"), "x");
  const r = await run("reply", {
    chat_id: String(GROUP),
    text: "t",
    files: [join(dir, "big.bin"), join(dir, "small.txt")],
  });
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("non inviato, oltre 50 MB: big.bin"),
  });
  expect(tg.callsOf("sendMessage")).toHaveLength(1);
  expect(tg.callsOf("sendDocument")).toHaveLength(1);
});

test("reply: empty text and only oversize files sends nothing, ok with the note", async () => {
  writeFileSync(join(dir, "big.bin"), "");
  truncateSync(join(dir, "big.bin"), 60 * 1024 * 1024);
  const r = await run("reply", {
    chat_id: String(GROUP),
    text: "",
    files: [join(dir, "big.bin")],
  });
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("oltre 50 MB: big.bin"),
  });
  expect(sends()).toHaveLength(0);
  expect(tg.callsOf("sendDocument")).toHaveLength(0);
});

test("ack budget: a blocked send returns queued, then completes", async () => {
  let release!: () => void;
  gate = new Promise<void>((r) => {
    release = r;
  });
  const r = await run("reply", { chat_id: String(GROUP), text: "late" }, 20);
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("queued"),
  });
  expect(tg.callsOf("sendMessage")).toHaveLength(0);
  release();
  const t0 = Date.now();
  while (tg.callsOf("sendMessage").length === 0 && Date.now() - t0 < 2000)
    await Bun.sleep(5);
  expect(tg.callsOf("sendMessage")).toHaveLength(1);
});

test("download over the ack budget says still running; retry is instant from the cache", async () => {
  let release!: (p: string) => void;
  const slow = new Promise<string>((r) => {
    release = r;
  });
  ctx.downloader = { download: () => slow };
  const r = await run("download_attachment", { file_id: "mine" }, 20);
  expect(r).toMatchObject({
    ok: false,
    error: expect.stringContaining("download still running"),
  });
  release("/inbox/done");
  await Bun.sleep(5);
  expect(
    await run("download_attachment", { file_id: "mine" }, 20),
  ).toMatchObject({ ok: true, text: "/inbox/done" });
});

test("Telegram error returns an error result without the token", async () => {
  addSecret(tg.token);
  tg.failNext("sendMessage", {
    error_code: 400,
    description: `Bad Request: boom ${tg.token}`,
  });
  const r = await run("reply", { chat_id: String(GROUP), text: "a" });
  expect(r.ok).toBe(false);
  const err = (r as { error: string }).error;
  expect(err).toContain("boom");
  expect(err).not.toContain(tg.token);
  expect(err).not.toContain("A".repeat(35));
});

test("a file is read at call time: repointing a symlink and deleting the target after the ack ships the original bytes, never state", async () => {
  const state = join(dir, "state");
  writeFileSync(join(state, ".env"), "SECRET-ENV-BYTES");
  writeFileSync(join(dir, "ok.txt"), "HARMLESS");
  symlinkSync(join(dir, "ok.txt"), join(dir, "l.txt"));
  const bodies: string[] = [];
  const bot = createBot(tg.token, {
    botInfo: tg.botInfo,
    client: {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") return tg.fetch(input, init);
        const parts: Uint8Array[] = [];
        const body = init?.body as unknown;
        if (body && typeof body === "object" && Symbol.asyncIterator in body)
          for await (const c of body as AsyncIterable<Uint8Array | string>)
            parts.push(typeof c === "string" ? new TextEncoder().encode(c) : c);
        else
          parts.push(
            new Uint8Array(await new Response(init?.body).arrayBuffer()),
          );
        const buf = new Uint8Array(Buffer.concat(parts));
        bodies.push(new TextDecoder().decode(buf));
        return tg.fetch(input, { ...init, body: buf });
      }) as never,
    },
  });
  ctx.api = bot.api;
  ctx.outbox = outboxFor(bot.api);
  let release!: () => void;
  gate = new Promise<void>((r) => {
    release = r;
  });
  const r = await run(
    "reply",
    { chat_id: String(GROUP), text: "t", files: [join(dir, "l.txt")] },
    20,
  );
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("queued"),
  });
  rmSync(join(dir, "l.txt"));
  symlinkSync(join(state, ".env"), join(dir, "l.txt"));
  rmSync(join(dir, "ok.txt"));
  release();
  const t0 = Date.now();
  while (ctx.outbox.pending() > 0 && Date.now() - t0 < 2000) await Bun.sleep(5);
  expect(ctx.outbox.pending()).toBe(0);
  // the bytes were stored when `reply` ran: the repointed path is never read again
  expect(tg.callsOf("sendMessage")).toHaveLength(1);
  expect(tg.callsOf("sendDocument")).toHaveLength(1);
  expect(bodies.join("")).toContain("HARMLESS");
  expect(bodies.join("")).not.toContain("SECRET-ENV-BYTES");
});

test("reply refuses a file that does not fit the outbox bound, with an error", async () => {
  ctx.outbox = testOutbox(ctx.api, {
    groupChatId: GROUP,
    queue,
    dir: join(dir, "state", "outbox"),
    limits: { bytes: 10 },
  });
  writeFileSync(join(dir, "big.txt"), "x".repeat(50));
  expect(await replyFiles([join(dir, "big.txt")])).toMatchObject({
    ok: false,
    error: expect.stringContaining("outbox is full"),
  });
  expect(tg.callsOf("sendDocument")).toHaveLength(0);
});

test("a late failure is logged once, as tool.late_error", async () => {
  const lines: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((s: string) => {
    lines.push(String(s));
    return true;
  }) as never;
  try {
    let release!: () => void;
    gate = new Promise<void>((r) => {
      release = r;
    });
    tg.failNext("sendMessage", {
      error_code: 400,
      description: "Bad Request: x",
    });
    await run("reply", { chat_id: String(GROUP), text: "a" }, 20);
    release();
    const t0 = Date.now();
    while (
      !lines.some((l) => l.startsWith("tool.late_error")) &&
      Date.now() - t0 < 2000
    )
      await Bun.sleep(5);
  } finally {
    process.stderr.write = orig;
  }
  expect(lines.filter((l) => l.startsWith("tool.late_error"))).toHaveLength(1);
  expect(lines.filter((l) => l.startsWith("tool.error"))).toHaveLength(0);
});

test("chunk strips leading newlines of later chunks, as the official loop", async () => {
  await run("reply", {
    chat_id: String(GROUP),
    text: `${"a".repeat(4096)}\n\nb`,
  });
  expect(tg.callsOf("sendMessage").map((p) => p.text)).toEqual([
    "a".repeat(4096),
    "b",
  ]);
});

const G = () => String(GROUP);
const replyFiles = (files: string[], extra: Record<string, unknown> = {}) =>
  run("reply", { chat_id: G(), text: "t", files, ...extra });

test("a FIFO as a reply file errors fast instead of freezing the router", async () => {
  const fifo = join(dir, "p.fifo");
  spawnSync("mkfifo", [fifo]);
  const t0 = Date.now();
  const r = await replyFiles([fifo]);
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(r).toMatchObject({
    ok: false,
    error: expect.stringContaining("not a regular file"),
  });
});

test("state leaks refused: hardlink, /proc, symlinked state dir via its real path", async () => {
  const state = join(dir, "state");
  writeFileSync(join(state, ".env"), "TOKEN=x");
  linkSync(join(state, ".env"), join(dir, "leak.txt"));
  const hard = await replyFiles([join(dir, "leak.txt")]);
  expect(hard).toMatchObject({
    ok: false,
    error: expect.stringContaining("refusing to send router state"),
  });
  const proc = await replyFiles(["/proc/self/environ"]);
  expect(proc).toMatchObject({
    ok: false,
    error: expect.stringContaining("files[0]"),
  });
  symlinkSync(state, join(dir, "statelink"));
  ctx.stateDir = join(dir, "statelink");
  const viaReal = await replyFiles([join(state, ".env")]);
  expect(viaReal).toMatchObject({
    ok: false,
    error: expect.stringContaining("refusing to send router state"),
  });
  expect(sends()).toHaveLength(0);
});

test("a reply completing after bye does not re-add ownership", async () => {
  let release!: () => void;
  gate = new Promise<void>((r) => {
    release = r;
  });
  const r = await run("reply", { chat_id: G(), text: "late" }, 20);
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("queued"),
  });
  ctx.ownership.drop(session);
  release();
  const t0 = Date.now();
  while (tg.callsOf("sendMessage").length === 0 && Date.now() - t0 < 2000)
    await Bun.sleep(5);
  await Bun.sleep(20);
  const sent = tg.callsOf("sendMessage");
  expect(sent).toHaveLength(1);
  for (let id = 1; id < 100; id++)
    expect(ctx.ownership.hasMessage(session, id)).toBe(false);
});

test("a session reusing a pid is a new object and inherits nothing", async () => {
  const fresh = { claudePid: PID, threadId: THREAD } as Session;
  const r = await runTool(
    ctx,
    fresh,
    call("react", { chat_id: G(), message_id: "50", emoji: "👍" }),
    { events: eventsOf(createDigest({ groupChatId: 1 })) },
  );
  expect(r).toMatchObject({ ok: false });
});

test("chunk never splits a surrogate pair", async () => {
  await run("reply", { chat_id: G(), text: `${"a".repeat(4095)}😀tail` });
  expect(tg.callsOf("sendMessage").map((p) => p.text)).toEqual([
    "a".repeat(4095),
    "😀tail",
  ]);
});

test("exactly one chunk for 4096 chars plus a trailing newline", async () => {
  await run("reply", { chat_id: G(), text: `${"a".repeat(4096)}\n` });
  expect(tg.callsOf("sendMessage")).toHaveLength(1);
});

test("sent ids are owned: edit and react on a returned id succeed", async () => {
  const r = (await run("reply", { chat_id: G(), text: "x" })) as {
    text: string;
  };
  const id = String(r.text.match(/id: (\d+)/)?.[1]);
  expect(
    await run("edit_message", { chat_id: G(), message_id: id, text: "y" }),
  ).toMatchObject({ ok: true });
  expect(
    await run("react", { chat_id: G(), message_id: id, emoji: "👍" }),
  ).toMatchObject({ ok: true });
});

test("relative existing path and directory refused with the right message", async () => {
  expect(await replyFiles(["package.json"])).toMatchObject({
    ok: false,
    error: "files[0]: files must be absolute paths",
  });
  mkdirSync(join(dir, "d"));
  expect(await replyFiles([join(dir, "d")])).toMatchObject({
    ok: false,
    error: "files[0]: not a regular file",
  });
});

test("markdownv2 sets parse_mode on reply and edit; reply_to on documents and photos", async () => {
  writeFileSync(join(dir, "a.JPG"), "x");
  writeFileSync(join(dir, "b.txt"), "x");
  await replyFiles([join(dir, "a.JPG"), join(dir, "b.txt")], {
    format: "markdownv2",
    reply_to: "50",
  });
  expect(tg.callsOf("sendMessage")[0]?.parse_mode).toBe("MarkdownV2");
  expect(tg.callsOf("sendPhoto")).toHaveLength(1); // .JPG is a photo
  expect(tg.callsOf("sendDocument")).toHaveLength(1);
  expect(tg.callsOf("sendPhoto")[0]?.reply_parameters).toBeDefined();
  expect(tg.callsOf("sendDocument")[0]?.reply_parameters).toBeDefined();
  await run("edit_message", {
    chat_id: G(),
    message_id: "50",
    text: "e",
    format: "markdownv2",
  });
  expect(tg.callsOf("editMessageText")[0]?.parse_mode).toBe("MarkdownV2");
});

test("prefix siblings of the state dir and inbox are not inside it", async () => {
  mkdirSync(join(dir, "state2"));
  mkdirSync(join(dir, "state", "inbox2"));
  writeFileSync(join(dir, "state2", "a.txt"), "x");
  writeFileSync(join(dir, "state", "inbox2", "a.txt"), "x");
  expect(await replyFiles([join(dir, "state2", "a.txt")])).toMatchObject({
    ok: true,
  });
  expect(
    await replyFiles([join(dir, "state", "inbox2", "a.txt")]),
  ).toMatchObject({ ok: false });
});

test("the 50 MB boundary: exactly 50 MB is sent, one byte more is skipped and named", async () => {
  writeFileSync(join(dir, "ok.bin"), "");
  truncateSync(join(dir, "ok.bin"), 50_000_000);
  writeFileSync(join(dir, "over.bin"), "");
  truncateSync(join(dir, "over.bin"), 50_000_001);
  expect(await replyFiles([join(dir, "over.bin")])).toMatchObject({
    ok: true,
    text: expect.stringContaining("non inviato, oltre 50 MB: over.bin"),
  });
  const ok = await replyFiles([join(dir, "ok.bin")]);
  expect(ok).toMatchObject({ ok: true });
  expect(JSON.stringify(ok)).not.toContain("non inviato");
});

test("reply text and files take the final's ring flag: silent under quiet, presence and mute, rings otherwise (R-97, R-100)", async () => {
  writeFileSync(join(dir, "b.txt"), "x");
  const flags = () =>
    ["sendMessage", "sendDocument"].flatMap((m) =>
      tg.callsOf(m).map((p) => String(p.disable_notification)),
    );
  const go = async (ring: ReturnType<typeof createRing>) => {
    tg.calls.length = 0;
    await runTool(
      ctx,
      session,
      call("reply", { chat_id: "1", text: "hi", files: [join(dir, "b.txt")] }),
      { events: eventsOf(createDigest({ groupChatId: 1 }), ring) },
    );
    return flags();
  };
  expect(await go(createRing())).toEqual(["false", "false"]);
  expect(
    await go(createRing({ quietUntil: () => Date.now() + 60_000 })),
  ).toEqual(["true", "true"]);
  expect(await go(createRing({ isMuted: () => true }))).toEqual([
    "true",
    "true",
  ]);
  const r = createRing();
  r.terminalPrompt(session);
  expect(await go(r)).toEqual(["true", "true"]);
});

// R-104 milestones
const ms = (kind: string, text = "SECRET-MS <b>") => ({
  chat_id: "1",
  text,
  milestone: { kind, text },
});
const runMs = async (
  s: Session,
  args: unknown,
  now: number,
  digest: object = createDigest({ groupChatId: GROUP }),
) =>
  runTool(ctx, s, call("reply", args), {
    now: () => now,
    events: eventsOf(digest),
  });
const lastSend = () =>
  tg.callsOf("sendMessage").at(-1) as unknown as {
    text: string;
    disable_notification: boolean;
    reply_parameters?: unknown;
  };

test("milestone: pr silent, ci_red rings, 60 s cap, blocked uncapped, digest fed", async () => {
  const s = { claudePid: 7001, threadId: THREAD } as Session;
  const fed: unknown[] = [];
  const digest = {
    milestone: (...a: unknown[]) => fed.push(["m", ...a.slice(1)]),
    count: (_s: unknown, k: string) => fed.push(["c", k]),
  };
  await runMs(s, ms("pr"), 1000, digest);
  expect(lastSend().text).toBe("🏁 SECRET-MS <b>");
  expect(lastSend().disable_notification).toBe(true);
  await runMs(s, ms("ci_red"), 2000, digest);
  expect(lastSend().disable_notification).toBe(false);
  await runMs(s, ms("phase"), 20_000, digest);
  expect(lastSend().disable_notification).toBe(true);
  await runMs(s, ms("blocked"), 21_000, digest);
  expect(lastSend().disable_notification).toBe(false);
  await runMs(s, ms("merged"), 63_000, digest);
  expect(lastSend().disable_notification).toBe(false);
  expect(fed.filter((f) => (f as string[])[0] === "c")).toHaveLength(5);
  expect((fed[0] as unknown[])[1]).toBe("SECRET-MS <b>");
});

test("milestone: quiet silences ci_red but blocked rings; invalid kind refused", async () => {
  const s = { claudePid: 7002, threadId: THREAD } as Session;
  const ring = createRing({ quietUntil: () => 1e12, now: () => 1 });
  const go = (kind: string) =>
    runTool(ctx, s, call("reply", ms(kind)), {
      events: eventsOf(createDigest({ groupChatId: 1 }), ring),
      now: () => 1,
    });
  await go("ci_red");
  expect(lastSend().disable_notification).toBe(true);
  await go("blocked");
  expect(lastSend().disable_notification).toBe(false);
  const bad = await go("done");
  expect(bad.ok).toBe(false);
});

test("a reply is a final for quiet: the end digest rings and /riepilogo shows it", async () => {
  const s = { claudePid: 7003, threadId: THREAD, topicName: "t" } as Session;
  const digest = createDigest({ groupChatId: GROUP });
  const state: { quietUntil?: number } = {};
  const posts: { html: string; ring: boolean }[] = [];
  const quiet = createQuiet({
    state,
    save: () => {},
    digest,
    post: async (html, ring) => void posts.push({ html, ring }),
  });
  quiet.set(Date.now() + 3_600_000);
  const ring = createRing({ quietUntil: quiet.until });
  await runTool(ctx, s, call("reply", { chat_id: "1", text: "done\nmore" }), {
    events: eventsOf(digest, ring),
  });
  expect(lastSend().disable_notification).toBe(true);
  await quiet.off();
  expect(posts.at(-1)?.ring).toBe(true);
  expect(posts.at(-1)?.html).toContain("1 risposta");
  quiet.off();
});

test("milestone: exactly 60 s later rings again, 59.999 s does not; a failed send leaves the window free", async () => {
  const s = { claudePid: 7010, threadId: THREAD } as Session;
  await runMs(s, ms("ci_red"), 1000);
  expect(lastSend().disable_notification).toBe(false);
  await runMs(s, ms("ci_red"), 60_999);
  expect(lastSend().disable_notification).toBe(true);
  await runMs(s, ms("ci_red"), 61_000);
  expect(lastSend().disable_notification).toBe(false);
  const t = { claudePid: 7011, threadId: THREAD } as Session;
  tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: x",
  });
  expect((await runMs(t, ms("ci_red"), 1000)).ok).toBe(false);
  await runMs(t, ms("ci_red"), 2000);
  expect(lastSend().disable_notification).toBe(false); // the failed one did not use the window
});

test("milestone: honors reply_to, records ownership; a different text or files are also sent as a reply", async () => {
  const s = { claudePid: 7012, threadId: THREAD } as Session;
  ctx.ownership.addMessage(s, 50);
  const r = await runMs(s, { ...ms("pr", "PR up"), reply_to: "50" }, 1000);
  expect(r).toMatchObject({ ok: true });
  expect(lastSend().reply_parameters).toMatchObject({ message_id: 50 });
  const id = Number((r as { text: string }).text.match(/id: (\d+)/)?.[1]);
  expect(ctx.ownership.hasMessage(s, id)).toBe(true);
  const before = tg.callsOf("sendMessage").length;
  await runMs(
    s,
    { chat_id: "1", text: "PR up", milestone: { kind: "pr", text: "PR up" } },
    2000,
  );
  expect(tg.callsOf("sendMessage").length).toBe(before + 1); // same text: milestone only
  const both = await runMs(
    s,
    { chat_id: "1", text: "details", milestone: { kind: "pr", text: "PR up" } },
    3000,
  );
  expect(tg.callsOf("sendMessage").length).toBe(before + 3);
  expect(lastSend().text).toBe("details");
  expect((both as { text: string }).text).toMatch(/^milestone sent .*; sent /);
});

test("milestone rejected after the text landed: the error says the text was sent, the final is emitted, no throw-away", async () => {
  const s = { claudePid: 7013, threadId: THREAD } as Session;
  const fed: unknown[] = [];
  const digest = {
    milestone: () => {},
    final: () => {},
    count: (_s: unknown, k: string) => fed.push(k),
  };
  tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: message to be replied not found",
  }); // the milestone goes first
  const r = await runMs(
    s,
    { chat_id: "1", text: "details", milestone: { kind: "pr", text: "PR up" } },
    1000,
    digest,
  );
  expect(lastSend().text).toBe("details");
  expect(r).toMatchObject({ ok: false });
  const err = (r as { error: string }).error;
  expect(err).toContain("milestone failed");
  expect(err).toContain("replied not found");
  expect(err).toContain("1 of 1 part(s) sent");
  expect(fed).toContain("final"); // what landed counts
});

test("markdownv2 with a parse error falls back to plain text (D-?: the message is not lost)", async () => {
  tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: can't parse entities: character '.' is reserved",
  });
  const r = await run("reply", {
    chat_id: G(),
    text: "a.b",
    format: "markdownv2",
  });
  expect(r).toMatchObject({ ok: true });
  const s = tg.callsOf("sendMessage");
  expect(s.at(-1)?.text).toBe("a.b");
  expect(s.at(-1)?.parse_mode).toBeUndefined();
});

const until = async (cond: () => boolean, what: string) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 2000) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
};

test("reply is journaled before the tool answers and delivered, owned, once Telegram is back", async () => {
  let down = true;
  const bot = createBot(tg.token, {
    botInfo: tg.botInfo,
    client: {
      fetch: (async (i: string | URL | Request, init?: RequestInit) => {
        if (down) throw new TypeError("fetch failed"); // network outage
        return tg.fetch(i, init);
      }) as never,
    },
  });
  ctx.api = bot.api;
  ctx.outbox = testOutbox(bot.api, {
    groupChatId: GROUP,
    queue,
    dir: join(dir, "state", "outbox"),
    backoff: () => 5,
  });
  const r = await run("reply", { chat_id: G(), text: "after the outage" }, 20);
  expect(r).toMatchObject({
    ok: true,
    text: expect.stringContaining("queued"),
  });
  const journal = readFileSync(
    join(dir, "state", "outbox", "journal.jsonl"),
    "utf8",
  );
  expect(journal).toContain("after the outage");
  expect(tg.callsOf("sendMessage")).toHaveLength(0);
  down = false;
  await until(() => tg.callsOf("sendMessage").length === 1, "delivery");
  expect(tg.callsOf("sendMessage")[0]).toMatchObject({
    text: "after the outage",
    message_thread_id: THREAD,
  });
  const owned = () =>
    Array.from({ length: 100 }, (_, i) => i).filter(
      (id) => id !== 50 && ctx.ownership.hasMessage(session, id),
    );
  await until(() => owned().length === 1, "ownership on done");
});

test("edit_message of a vanished message is an error, never a new message", async () => {
  tg.failNext("editMessageText", {
    error_code: 400,
    description: "Bad Request: message to edit not found",
  });
  const r = await run("edit_message", {
    chat_id: G(),
    message_id: "50",
    text: "new",
  });
  expect(r).toMatchObject({
    ok: false,
    error: expect.stringContaining("message to edit not found"),
  });
  expect(tg.callsOf("sendMessage")).toHaveLength(0);
});
