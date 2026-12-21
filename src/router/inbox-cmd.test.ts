import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallbackQuery } from "grammy/types";
import { tmpDir } from "../test/setup.ts";
import { classify, createCommands } from "./commands.ts";
import { createInboxCmd } from "./inbox-cmd.ts";

const GROUP = -100;
const OWNER = 42;

function setup() {
  const dir = tmpDir("ixc-");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "a.bin");
  writeFileSync(f, Buffer.alloc(2 * 1024 * 1024));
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
  let m = 5;
  let n = 0;
  const r = createInboxCmd(
    {
      api,
      queue: { push: (fn: () => Promise<unknown>) => fn() },
      groupChatId: GROUP,
    } as never,
    {
      allowFrom: new Set([String(OWNER)]),
      dir,
      maxMB: 500,
      mono: () => m,
      nonce: () => `n${++n}`,
    },
  );
  const tap = (data: string, from = OWNER, chat = GROUP) =>
    r.onCallback({
      id: "cb",
      from: { id: from },
      data,
      message: { chat: { id: chat }, message_id: 7 },
    } as unknown as CallbackQuery);
  const sent = () =>
    calls.filter((c) => c.m === "sendMessage").map((c) => c.a[1]);
  const answers = () =>
    calls
      .filter((c) => c.m === "answerCallbackQuery")
      .map((c) => (c.a[1] as { text?: string } | undefined)?.text);
  const edits = () =>
    calls.filter((c) => c.m === "editMessageText").map((c) => c.a[2]);
  return {
    r,
    f,
    calls,
    tap,
    sent,
    answers,
    edits,
    advance: (ms: number) => {
      m += ms;
    },
  };
}

test("/inbox shows stats; ix:e posts the confirmation; ix:y empties once", async () => {
  const s = setup();
  await s.r.ask();
  expect(s.sent()[0]).toMatch(
    /^📥 <b>Inbox<\/b>\n▸ 1 file, 2\.0 MB \(limite 500 MB\), il più vecchio \d\d\/\d\d \d\d:\d\d$/,
  );
  await s.tap("ix:e");
  expect(s.sent()[1]).toBe(
    "⚠️ <b>Svuotare l'inbox?</b>\n▸ 1 file, 2.0 MB\n▸ i file eliminati non si recuperano",
  );
  expect(existsSync(s.f)).toBe(true);
  await s.tap("ix:y:n1");
  // every message and edit with markup says parse_mode HTML
  for (const c of s.calls.filter(
    (c) => c.m === "sendMessage" || c.m === "editMessageText",
  ))
    expect(c.a.at(-1)).toMatchObject({ parse_mode: "HTML" });
  expect(existsSync(s.f)).toBe(false);
  expect(s.edits()).toEqual([
    "✅ <b>Inbox svuotata</b>\n▸ 1 file, 2.0 MB liberati",
  ]);
  await s.tap("ix:y:n1"); // double tap
  expect(s.answers().at(-1)).toBe("scaduto");
  expect(s.edits().length).toBe(1);
});

test("stale or unknown nonce: «scaduto», nothing deleted", async () => {
  const s = setup();
  await s.tap("ix:e");
  s.advance(60_001);
  await s.tap("ix:y:n1");
  await s.tap("ix:y:zzz");
  expect(s.answers()).toEqual([undefined, "scaduto", "scaduto"]);
  expect(existsSync(s.f)).toBe(true);
});

test("a non-owner or another chat is answered and ignored", async () => {
  const s = setup();
  await s.tap("ix:e", 99);
  await s.tap("ix:e", OWNER, -5);
  expect(s.sent()).toEqual([]);
  expect(s.answers()).toEqual([undefined, undefined]);
  await s.tap("ix:e");
  await s.tap("ix:y:n1", 99);
  expect(existsSync(s.f)).toBe(true);
});

test("/inbox: General asks, a topic gets the hint", async () => {
  expect(classify("/inbox", { allowRawInput: true })).toEqual({
    kind: "inbox",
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
      inbox: { ask: async () => void asked++ },
    } as never,
  );
  expect(await cmds.general({ kind: "inbox" })).toBe(true);
  await cmds.topic({ kind: "inbox" }, {} as never, 1, 55);
  expect(asked).toBe(1);
  expect(sent[0]?.[1]).toBe("ℹ️ <b>/inbox</b>: usalo nel General");
});

test("expiry boundary: exactly 60 s valid, 60 s + 1 ms stale and the button is removed", async () => {
  const s = setup();
  await s.tap("ix:e");
  s.advance(60_000);
  await s.tap("ix:y:n1");
  expect(existsSync(s.f)).toBe(false);
  const t = setup();
  await t.tap("ix:e");
  t.advance(60_001);
  await t.tap("ix:y:n1");
  expect(t.answers().at(-1)).toBe("scaduto");
  expect(t.calls.some((c) => c.m === "editMessageReplyMarkup")).toBe(true);
});

test("pending nonces are bounded: the oldest of 9 expires", async () => {
  const s = setup();
  for (let i = 0; i < 9; i++) await s.tap("ix:e");
  await s.tap("ix:y:n1");
  expect(s.answers().at(-1)).toBe("scaduto");
  expect(existsSync(s.f)).toBe(true);
  await s.tap("ix:y:n9");
  expect(existsSync(s.f)).toBe(false);
});
