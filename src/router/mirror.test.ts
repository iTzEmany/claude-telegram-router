import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { openQuestion } from "../test/native-ask.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";

let h: Harness;
afterEach(async () => {
  await h?.stop();
  await stopOutboxes();
});

const mirror = (pid: number, kind: string, text: string, extra = {}) =>
  ({
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind,
    text,
    parts: kind === "prompt" ? [] : [{ html: text, plain: text }],
    ...extra,
  }) as never;

async function setup(perMinute = 1000) {
  h = await startHarness({ router: { perMinute } });
  return h.join(1, h.project("a"));
}
const sent = () => h.tg.callsOf("sendMessage");
const hook = async (pid: number, msgs: unknown[]) => {
  const c = await h.connect(pid, "/x", false); // no hello: like the hook
  for (const m of msgs) c.send(m as never);
  return c;
};

test("long final goes out as one document with a preview caption, ringing", async () => {
  await setup();
  const text = "x".repeat(9000);
  await hook(1, [mirror(1, "final", text, { parts: [] })]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  const d = h.tg.callsOf("sendDocument")[0];
  expect(String(d?.document)).toStartWith("attach://");
  expect(d?.caption).toBe(`${"x".repeat(300)}…`);
  expect(String(d?.disable_notification)).toBe("false");
  expect(sent()).toHaveLength(0);
});

test("prompt is silent plain text, cut at 3500", async () => {
  await setup();
  await hook(1, [mirror(1, "prompt", "p".repeat(4000))]);
  await waitFor(() => sent().length === 1);
  const m = sent()[0];
  expect(m?.text).toBe(`🖥 tu: ${"p".repeat(3500)}…`);
  expect(m?.parse_mode).toBeUndefined();
  expect(m?.disable_notification).toBe(true);
});

test("refused HTML falls back to plain text", async () => {
  await setup();
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: can't parse entities: nope",
  });
  await hook(1, [
    mirror(1, "final", "<b>x", { parts: [{ html: "<b>x", plain: "x" }] }),
  ]);
  await waitFor(() => sent().length === 2);
  expect(sent()[1]).toMatchObject({ text: "x" });
  expect(sent()[1]?.parse_mode).toBeUndefined();
});

test("unknown pid is dropped and never reaches Telegram", async () => {
  await setup();
  await hook(999, [mirror(999, "final", "secret")]);
  await Bun.sleep(150);
  expect(h.tg.callsOf("sendMessage")).toHaveLength(0);
});

test("two sessions land only in their own topics", async () => {
  await setup();
  const b = await h.join(2, h.project("b"));
  const a = (await h.join(3, h.project("c"))).threadId;
  await hook(1, [mirror(1, "final", "for-a")]);
  await hook(2, [mirror(2, "final", "for-b")]);
  await waitFor(() => sent().length === 2);
  const t = (txt: string) =>
    sent().find((p) => p.text === txt)?.message_thread_id;
  expect(t("for-b")).toBe(b.threadId);
  expect(t("for-a")).not.toBe(b.threadId);
  expect(t("for-a")).not.toBe(a);
  expect(t("for-b")).toBe(b.threadId);
});

const only = (n: number) => expect(sent()).toHaveLength(n);

test("empty parts and empty html go out as plain text", async () => {
  await setup();
  await hook(1, [
    mirror(1, "final", "raw text", { parts: [] }),
    mirror(1, "final", "<b>", { parts: [{ html: "", plain: "chunk" }] }),
  ]);
  await waitFor(() => sent().length === 2);
  expect(sent().map((p) => p.text)).toEqual(["raw text", "chunk"]);
  expect(sent().every((p) => p.parse_mode === undefined)).toBe(true);
});

test("cuts never split a surrogate pair", async () => {
  await setup();
  const text = `${"x".repeat(3499)}😀tail`;
  await hook(1, [mirror(1, "prompt", text)]);
  await waitFor(() => sent().length === 1);
  expect(sent()[0]?.text).toBe(`🖥 tu: ${"x".repeat(3499)}…`);
});

test("HTML retry keeps part order", async () => {
  const pad = "-".repeat(3000);
  await setup();
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: can't parse entities",
  });
  await hook(1, [
    mirror(1, "final", "ab", {
      parts: [
        { html: `<a${pad}`, plain: `a${pad}` }, // too big to be packed with the next one
        { html: `b${pad}`, plain: `b${pad}` },
      ],
    }),
  ]);
  await waitFor(() => sent().length === 3);
  expect(sent().map((p) => String(p.text)[0])).toEqual(["<", "a", "<"]);
});

test("non-parse 400 is not retried as plain", async () => {
  await setup();
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: nope",
  });
  await hook(1, [mirror(1, "progress", "x")]);
  await Bun.sleep(200);
  only(1);
});

const edits = () => h.tg.callsOf("editMessageText");
const prog = (t: string) => mirror(1, "progress", t);

test("a terminal prompt lands between the progress posts, in order", async () => {
  await setup();
  await hook(1, [prog("a"), mirror(1, "prompt", "hey"), prog("b")]);
  await waitFor(() => sent().length === 3);
  expect(sent().map((p) => p.text)).toEqual(["a", "🖥 tu: hey", "b"]);
});

test("a progress over 4096 html chars goes out as plain", async () => {
  await setup();
  const big = "h".repeat(3990);
  await hook(1, [
    mirror(1, "progress", big, {
      parts: [{ html: "h".repeat(4100), plain: big }],
    }),
  ]);
  await waitFor(() => sent().length === 1);
  expect(sent()[0]?.parse_mode).toBeUndefined();
  expect(String(sent()[0]?.text).length).toBeLessThanOrEqual(4000);
  expect(sent()[0]?.disable_notification).toBe(true);
});

test("progress document is silent", async () => {
  await setup();
  const c = await hook(1, [prog("before")]);
  await waitFor(() => sent().length === 1);
  c.send(mirror(1, "progress", "z".repeat(4001), { parts: [] }));
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  expect(h.tg.callsOf("sendDocument")[0]?.disable_notification).toBe("true");
  expect(edits()).toHaveLength(0);
});

test("document threshold: 4000 chars use parts, 4001 a document", async () => {
  await setup();
  await hook(1, [
    mirror(1, "final", "x".repeat(4000)),
    mirror(1, "final", "y".repeat(4001), { parts: [] }),
  ]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  only(1);
});

test("a mirror final after the topic was deleted lands in the new topic, plugin welcomed", async () => {
  const a = await setup();
  h.tg.topics.delete(a.threadId);
  await hook(1, [mirror(1, "final", "hello")]);
  const welcomed = () => a.c.msgs.filter((m) => m.type === "welcome");
  await waitFor(
    () => sent().some((p) => p.text === "hello") && welcomed().length >= 2,
  );
  const welcomes = welcomed();
  expect(welcomes).toHaveLength(2);
  const fresh = (welcomes[1] as { threadId: number }).threadId;
  expect(fresh).not.toBe(a.threadId);
  expect(sent().at(-1)?.message_thread_id).toBe(fresh);
});

// Outbox (spec 1): a live chat's final is never dropped; each gone topic is recreated once, then it stops.
test("a second gone error recreates again and the final lands; no retry loop", async () => {
  const a = await setup();
  h.tg.topics.delete(a.threadId);
  h.tg.failNext(
    "sendMessage",
    { error_code: 400, description: "Bad Request: message thread not found" },
    2,
  );
  await hook(1, [mirror(1, "final", "x")]);
  await waitFor(() => sent().filter((p) => p.text === "x").length === 3);
  await Bun.sleep(150);
  expect(sent().filter((p) => p.text === "x")).toHaveLength(3); // two failed, the third landed
  expect(h.tg.callsOf("createForumTopic")).toHaveLength(3); // setup + one per gone error
  const welcome = a.c.msgs.filter((m) => m.type === "welcome").at(-1);
  expect(sent().at(-1)?.message_thread_id).toBe(
    (welcome as { threadId: number }).threadId,
  );
});

test("after an owner Telegram message the next progress is a new message", async () => {
  const { c, threadId } = await setup();
  const k = await hook(1, [prog("a")]);
  await waitFor(() => sent().length === 1);
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "next" });
  await c.next("inbound");
  k.send(prog("b"));
  await waitFor(() => sent().length === 2);
  expect(sent()[1]?.text).toBe("b");
  expect(edits()).toHaveLength(0);
});

test("an empty prompt and a blank progress post nothing", async () => {
  await setup();
  const k = await hook(1, [
    prog("a"),
    mirror(1, "prompt", ""),
    mirror(1, "progress", "  ", { parts: [{ html: "", plain: " " }] }),
  ]);
  await waitFor(() => sent().length === 1);
  k.send(prog("b"));
  await waitFor(() => sent().length === 2);
  expect(sent().map((p) => p.text)).toEqual(["a", "b"]);
});

test("a long progress with oversized html is sent as plain, text intact", async () => {
  await setup();
  const t = `${"h".repeat(3980)}END`;
  await hook(1, [
    mirror(1, "progress", t, { parts: [{ html: "x".repeat(4100), plain: t }] }),
  ]);
  await waitFor(() => sent().length === 1);
  const text = String(sent()[0]?.text);
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text.endsWith("END")).toBe(true);
});

test("a progress after the final is a new silent message", async () => {
  await setup();
  const k = await hook(1, [prog("a"), mirror(1, "final", "done")]);
  await waitFor(() => sent().length === 2);
  k.send(prog("late"));
  await waitFor(() => sent().length === 3);
  expect(sent()[2]?.text).toBe("late");
});

test("mixed parts (one without html) go out one by one, unwrapped, in order", async () => {
  await setup();
  await hook(1, [
    mirror(1, "progress", "ab", {
      parts: [
        { html: "<b>a</b>", plain: "a" },
        { html: "", plain: "b" },
      ],
    }),
  ]);
  await waitFor(() => sent().length === 2);
  expect(sent().map((p) => p.text)).toEqual(["<b>a</b>", "b"]);
});

test("html total of exactly 4096 stays HTML, 4097 goes plain", async () => {
  await setup();
  const html = (n: number) => "h".repeat(n);
  const k = await hook(1, [
    mirror(1, "progress", "x", { parts: [{ html: html(4096), plain: "x" }] }),
  ]);
  await waitFor(() => sent().length === 1);
  expect(sent()[0]?.parse_mode).toBe("HTML");
  k.send(mirror(1, "final", "f"));
  k.send(
    mirror(1, "progress", "y", { parts: [{ html: html(4097), plain: "y" }] }),
  );
  await waitFor(() => sent().length === 3);
  expect(sent()[2]?.parse_mode).toBeUndefined();
});

test("a final with empty text sends nothing", async () => {
  await setup();
  await hook(1, [mirror(1, "final", "", { parts: [] })]);
  await Bun.sleep(150);
  only(0);
});

test("peer copies are silent plain posts, never edited", async () => {
  await setup();
  await hook(1, [
    mirror(1, "progress", "work"),
    mirror(1, "peer", "ciao", { dir: "out", name: "beta" }),
    mirror(1, "peer", "salve", { dir: "in", name: "beta" }),
    mirror(1, "peer", "x", {}), // no dir/name: dropped
  ]);
  await waitFor(() => sent().length === 3);
  expect(sent().map((p) => p.text)).toEqual([
    "work",
    "📤 a beta: ciao",
    "📨 da beta: salve",
  ]);
  expect(sent()[1]?.disable_notification).toBe(true);
  expect(sent()[2]?.disable_notification).toBe(true);
  expect(h.tg.callsOf("editMessageText")).toHaveLength(0);
});

test("a peer-started final is silent, a normal final still rings", async () => {
  await setup();
  await hook(1, [
    mirror(1, "final", "risposta", { peerTurn: true }),
    mirror(1, "final", "normale"),
  ]);
  await waitFor(() => sent().length === 2);
  expect(sent().map((p) => p.disable_notification)).toEqual([true, false]);
});

test("long peer-started final goes out as a silent document", async () => {
  await setup();
  await hook(1, [
    mirror(1, "final", "x".repeat(9000), { parts: [], peerTurn: true }),
  ]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  expect(h.tg.callsOf("sendDocument")[0]?.disable_notification).toBe("true");
});

test("a long peer copy is cut at 3500 and half-filled peer messages are dropped", async () => {
  await setup();
  await hook(1, [
    mirror(1, "peer", "p".repeat(4000), { dir: "in", name: "beta" }),
    mirror(1, "peer", "a", { name: "beta" }),
    mirror(1, "peer", "b", { dir: "in" }),
  ]);
  await waitFor(() => sent().length === 1);
  await Bun.sleep(100);
  expect(sent()).toHaveLength(1);
  expect(sent()[0]?.text).toBe(`📨 da beta: ${"p".repeat(3500)}…`);
});

// chunks built like the hook's pezzi(text, 4000): whole lines, never over 4000
const hookParts = (lines: string[]) => {
  const out: string[][] = [[]];
  let n = 0;
  for (const r of lines) {
    if (n + r.length > 4000 && out[out.length - 1]?.length) {
      out.push([]);
      n = 0;
    }
    out[out.length - 1]?.push(r);
    n += r.length + 1;
  }
  return out.map((c) => ({ html: c.join("\n"), plain: c.join("\n") }));
};
const lines = (total: number) =>
  Array.from({ length: total / 100 }, () => "t".repeat(99));
const chunks = (total: number) => hookParts(lines(total));
const WRAP = "<blockquote expandable></blockquote>".length;
const fin = (
  text: string,
  parts = [{ html: text, plain: text.slice(0, 4000) }],
) => mirror(1, "final", text, { parts });

test("R-65: a 2000-char final is one collapsed message; a short one is not", async () => {
  await setup();
  await hook(1, [fin("x".repeat(2000)), fin("short")]);
  await waitFor(() => sent().length === 2);
  expect(sent()[0]?.text).toBe(
    `<blockquote expandable>${"x".repeat(2000)}</blockquote>`,
  );
  expect(sent()[1]?.text).toBe("short");
});

test("R-65: 9000 chars -> 3 collapsed messages <= 4096 visible, only the last rings", async () => {
  await setup();
  await hook(1, [fin("t".repeat(9000), chunks(9000))]);
  await waitFor(() => sent().length === 3);
  for (const m of sent()) {
    expect(String(m.text)).toStartWith("<blockquote expandable>");
    expect(String(m.text).length - WRAP).toBeLessThanOrEqual(4096);
  }
  expect(sent().map((m) => m.disable_notification)).toEqual([
    true,
    true,
    false,
  ]);
  expect(h.tg.callsOf("sendDocument")).toHaveLength(0);
});

test("R-65: 15000 chars -> one document", async () => {
  await setup();
  await hook(1, [fin("t".repeat(15000), chunks(15000))]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  expect(sent()).toHaveLength(0);
});

test("R-65: a plain (no html) long final is not wrapped", async () => {
  await setup();
  const t = "p".repeat(2000);
  await hook(1, [fin(t, [{ html: "", plain: t }])]);
  await waitFor(() => sent().length === 1);
  expect(sent()[0]).toMatchObject({ text: t });
  expect(sent()[0]?.parse_mode).toBeUndefined();
});

type Btn = {
  text: string;
  copy_text?: { text: string };
  callback_data?: string;
  style?: string;
};
const allRows = (m: unknown) =>
  (m as { reply_markup?: { inline_keyboard: Btn[][] } }).reply_markup
    ?.inline_keyboard;
// the copy rows only (R-61's quick row is checked on its own)
const buttons = (m: unknown) => {
  const r = allRows(m)?.filter((row) => !row[0]?.callback_data);
  return r?.length ? r : undefined;
};

test("R-64: PR link and a command code block become two copy buttons, one per row", async () => {
  await setup();
  const t = "Done: https://github.com/a/b/pull/7.\n```sh\nbun test\n```\nbye";
  await hook(1, [fin(t)]);
  await waitFor(() => sent().length === 1);
  const kb = buttons(sent()[0]);
  expect(kb?.map((r) => r.map((b) => b.copy_text?.text))).toEqual([
    ["https://github.com/a/b/pull/7"],
    ["bun test"],
  ]);
  expect(kb?.[0]?.[0]?.text).toBe("📋 Copia: link");
});

test("R-64: at most 3, dedupe, > 256 skipped, none when no candidate; only the last part", async () => {
  await setup();
  const many =
    "`git status` `git status` `./a.sh` /etc/hosts `npm test` `make`";
  const long = `\`git ${"x".repeat(300)}\` see /usr/bin/env`;
  await hook(1, [fin(many), fin(long), fin("nothing here, `ls`? no")]);
  await waitFor(() => sent().length === 3);
  expect(buttons(sent()[0])?.map((r) => r[0]?.copy_text?.text)).toEqual([
    "/etc/hosts",
    "git status",
    "./a.sh",
  ]);
  expect(buttons(sent()[1])?.map((r) => r[0]?.copy_text?.text)).toEqual([
    "/usr/bin/env",
  ]);
  expect(buttons(sent()[2])).toBeUndefined();
});

const texts = () => sent().map((m) => String(m.text));
const btn = (m: unknown) => buttons(m)?.map((r) => r[0]?.copy_text?.text);

test("R-65: one chunk over 4096 visible (long line, code block) goes out as a document", async () => {
  await setup();
  const big = "z".repeat(5000);
  await hook(1, [fin(big), fin(`\`\`\`\n${big}\n\`\`\``)]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 2);
  expect(sent()).toHaveLength(0);
});

test("R-65: 800 stays open, 801 collapses; 4000 is one message, two chunks over 4000 together are two", async () => {
  await setup();
  await hook(1, [
    fin("a".repeat(800)),
    fin("b".repeat(801)),
    fin("c".repeat(4000)),
  ]);
  await waitFor(() => sent().length === 3);
  expect(texts()[0]).toBe("a".repeat(800));
  expect(texts()[1]).toStartWith("<blockquote expandable>");
  expect(texts()[2]).toHaveLength(4000 + WRAP);
  const two = [
    { html: "d".repeat(2048), plain: "d".repeat(2048) },
    { html: "e".repeat(2049), plain: "e".repeat(2049) },
  ];
  (await hook(1, [fin("de".repeat(2000), two)])).send(fin("x"));
  await waitFor(() => sent().length === 6);
  expect(texts()[3]).toBe(
    `<blockquote expandable>${"d".repeat(2048)}</blockquote>`,
  );
  expect(texts()[4]).toBe(
    `<blockquote expandable>${"e".repeat(2049)}</blockquote>`,
  );
});

test("R-65: small chunks merge with a newline into one message", async () => {
  await setup();
  const p = (c: string) => ({ html: c.repeat(500), plain: c.repeat(500) });
  await hook(1, [
    fin(`${"a".repeat(500)}${"b".repeat(500)}`, [p("a"), p("b")]),
  ]);
  await waitFor(() => sent().length === 1);
  expect(texts()[0]).toBe(
    `<blockquote expandable>${"a".repeat(500)}\n${"b".repeat(500)}</blockquote>`,
  );
});

test("R-65: 9001-12000 from hook-like chunks is still 3 messages; four messages is a document", async () => {
  await setup();
  await hook(1, [
    fin("t".repeat(9900), chunks(9900)),
    fin("t".repeat(12100), chunks(12100)),
  ]);
  await waitFor(
    () => sent().length === 3 && h.tg.callsOf("sendDocument").length === 1,
  );
});

test("R-65: entity-heavy chunks pack by visible length", async () => {
  await setup();
  const amp = "&amp;".repeat(3000); // 15000 html chars, 3000 visible
  await hook(1, [
    fin("&".repeat(3000), [{ html: amp, plain: "&".repeat(3000) }]),
  ]);
  await waitFor(() => sent().length === 1);
  expect(texts()[0]).toBe(`<blockquote expandable>${amp}</blockquote>`);
});

test("R-65: mixed html/plain chunks are sent one by one, unwrapped", async () => {
  await setup();
  const t = "m".repeat(900);
  await hook(1, [
    fin(t + t, [
      { html: t, plain: t },
      { html: "", plain: t },
    ]),
  ]);
  await waitFor(() => sent().length === 2);
  expect(texts()).toEqual([t, t]);
});

test("D-287: a long plain quote becomes expandable, never nested", async () => {
  await setup();
  const h1 = `<blockquote>${"q".repeat(1000)}</blockquote>`;
  await hook(1, [
    fin("q".repeat(1000), [{ html: h1, plain: "q".repeat(1000) }]),
  ]);
  await waitFor(() => sent().length === 1);
  expect(texts()[0]).toBe(
    `<blockquote expandable>${"q".repeat(1000)}</blockquote>`,
  );
});

test("R-64: buttons only on the last part; paths in code, URL cleanup, multi-line command, exact 256", async () => {
  await setup();
  const p = (c: string, t: string) => ({ html: c.repeat(2500), plain: t });
  await hook(1, [
    fin("see /etc/hosts and https://x.io/a/b*, and `/var/log/x.log`", [
      p("a", "see /etc/hosts"),
      p("b", "and https://x.io/a/b*, and `/var/log/x.log`"),
    ]),
  ]);
  await waitFor(() => sent().length === 2);
  expect(buttons(sent()[0])).toBeUndefined();
  expect(btn(sent()[1])).toEqual([
    "/etc/hosts",
    "https://x.io/a/b",
    "/var/log/x.log",
  ]);
  const t256 = `bun ${"x".repeat(252)}`;
  const t257 = `bun ${"y".repeat(253)}`;
  await hook(1, [
    fin(
      `\`${t256}\` \`${t257}\` \`\`\`\nbun a\nbun b\n\`\`\` GET /api/v1/x ?p=/a/b`,
    ),
  ]);
  await waitFor(() => sent().length === 3);
  expect(btn(sent()[2])).toEqual([t256]);
});

test("R-64: prose links come before code, a markup 400 retries without buttons", async () => {
  await setup();
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: BUTTON_COPY_TEXT_INVALID",
  });
  await hook(1, [
    fin("`git push`\nhttps://a.io/p/1\n```\nhttps://hidden.io\n```"),
  ]);
  await waitFor(() => sent().length === 2);
  expect(buttons(sent()[0])?.map((r) => r[0]?.copy_text?.text)).toEqual([
    "https://a.io/p/1",
    "git push",
  ]);
  expect(buttons(sent()[1])).toBeUndefined();
  expect(texts()[1]).toBe(
    "`git push`\nhttps://a.io/p/1\n```\nhttps://hidden.io\n```",
  );
});

test("R-67: the first part quotes replyTo; without it no quote", async () => {
  await setup();
  const two = [
    { html: "a".repeat(4000), plain: "a".repeat(4000) },
    { html: "b".repeat(4000), plain: "b".repeat(4000) },
  ];
  await hook(1, [
    mirror(1, "final", "x", { parts: two, replyTo: 77 }),
    fin("plain"),
  ]);
  await waitFor(() => sent().length === 3);
  expect(sent()[0]?.reply_parameters).toEqual({
    message_id: 77,
    allow_sending_without_reply: true,
  });
  expect(sent()[1]?.reply_parameters).toBeUndefined();
  expect(sent()[2]?.reply_parameters).toBeUndefined();
});

test("D-286: the last part carries the copy rows labelled by kind and no quick row", async () => {
  await setup();
  await hook(1, [
    fin("run `git push` now, see https://a.example/x and /tmp/a/b"),
  ]);
  await waitFor(() => sent().length === 1);
  const rows = allRows(sent()[0]) ?? [];
  expect(rows.map((r) => r[0]?.text)).toEqual([
    "📋 Copia: link",
    "📋 Copia: percorso",
    "📋 Copia: comando",
  ]);
  expect(rows.map((r) => r[0]?.copy_text?.text)).toEqual([
    "https://a.example/x",
    "/tmp/a/b",
    "git push",
  ]);
  expect(JSON.stringify(rows)).not.toContain("k:c");
});

test("D-286: a final without copy candidates and without edits has no keyboard", async () => {
  await setup();
  await hook(1, [fin("plain words")]);
  await waitFor(() => sent().length === 1);
  expect(sent()[0]?.reply_markup).toBeUndefined();
});

test("P23: «📄 diff» (k:d) closes the keyboard only when the final is edited", async () => {
  await setup();
  await hook(1, [mirror(1, "final", "done", { edited: true })]);
  await waitFor(() => sent().length === 1);
  const rows = allRows(sent()[0]) ?? [];
  expect(rows.map((r) => r.map((b) => b.callback_data))).toEqual([["k:d"]]);
});

test("D-286: the next working message does not touch the previous final's keyboard", async () => {
  await setup();
  await hook(1, [fin("run `git push` now")]);
  await waitFor(() => sent().length === 1);
  await hook(1, [mirror(1, "progress", "next turn")]);
  await waitFor(() => sent().length === 2);
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(0);
});

test("R-43: status without an open working message is ignored", async () => {
  await setup();
  await hook(1, [mirror(1, "status", "", { tool: "Bash", parts: [] })]);
  await Bun.sleep(150);
  expect(sent()).toHaveLength(0);
  expect(h.tg.callsOf("editMessageText")).toHaveLength(0);
});

test("R-67: the document and the markup-less retry keep the quote", async () => {
  await setup();
  await hook(1, [
    mirror(1, "final", "x".repeat(9000), { parts: [], replyTo: 5 }),
  ]);
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  expect(
    JSON.parse(String(h.tg.callsOf("sendDocument")[0]?.reply_parameters)),
  ).toMatchObject({ message_id: 5 });
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: BUTTON_COPY_TEXT_INVALID",
  });
  await hook(1, [mirror(1, "final", "run `git push`", { replyTo: 6 })]);
  await waitFor(() => sent().length === 2);
  expect(sent()[1]?.reply_parameters).toMatchObject({ message_id: 6 });
  expect(sent()[1]?.reply_markup).toBeUndefined();
});

test("mirror remembers at most 200 messages, 200 characters each (R-62)", async () => {
  const { createMirror, SEEN_MAX } = await import("./mirror.ts");
  let id = 0;
  const ring = (await import("./ring.ts")).createRing();
  const m = createMirror(
    {
      outbox: testOutbox({
        sendMessage: async () => ({ message_id: ++id }),
        editMessageReplyMarkup: async () => true,
      }),
    },
    {
      onFinal: () => {},
      events: eventsOf(createDigest({ groupChatId: 1 }), ring),
      ring,
    },
  );
  const s = { claudePid: 1, threadId: 7 } as never;
  for (let i = 0; i < SEEN_MAX + 5; i++)
    m.handle(s, mirror(1, "final", "x".repeat(300)));
  await waitFor(() => id === SEEN_MAX + 5, 2000, "sends");
  expect(m.lookup(1)).toBeUndefined();
  expect(m.lookup(id)).toEqual({
    threadId: 7,
    claudePid: 1,
    text: "x".repeat(200),
  });
});

test("a terminal prompt silences the chat's next final; another chat still rings (R-91)", async () => {
  await setup();
  await h.join(2, h.project("b"));
  await hook(1, [mirror(1, "prompt", "ciao"), mirror(1, "final", "risposta")]);
  await hook(2, [mirror(2, "final", "altra")]);
  await waitFor(() => sent().length === 3);
  const flag = (t: string) =>
    sent().find((m) => m.text === t)?.disable_notification;
  expect(flag("risposta")).toBe(true);
  expect(flag("altra")).toBe(false);
});

// --- outbox (durable delivery): every mirror write is journaled when the mirror decides it ---
async function boxMirror(o: { moved?: number } = {}) {
  const { createMirror } = await import("./mirror.ts");
  const { GrammyError } = await import("grammy");
  const log: string[] = [];
  let id = 100;
  const st: { down: boolean; hold?: Promise<void>; editGone: boolean } = {
    down: false,
    editGone: false,
  };
  const gone = (m: string) =>
    new GrammyError(
      "e",
      {
        ok: false,
        error_code: 400,
        description: "Bad Request: message thread not found",
      },
      m,
      {},
    );
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      x?: { message_thread_id?: number },
    ) => {
      if (st.down) throw new TypeError("network down");
      if (o.moved && x?.message_thread_id === 7) throw gone("sendMessage");
      await st.hold;
      log.push(`send ${text}`);
      return { message_id: ++id };
    },
    editMessageText: async (_c: number, mid: number, text: string) => {
      if (st.editGone)
        throw new GrammyError(
          "e",
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: message to edit not found",
          },
          "editMessageText",
          {},
        );
      log.push(`edit ${mid} ${text}`);
      return true;
    },
    editMessageReplyMarkup: async () => true,
  };
  const dir = join(tmpDir("mob-"), "outbox");
  const s = { claudePid: 1, threadId: 7 } as {
    claudePid: number;
    threadId: number;
  };
  // stopOutboxes() closes it even when a test fails; topic gone: the chat moves to `moved` (like the router's onGone)
  const ob = testOutbox(api, {
    dir,
    backoff: () => 5,
    onGone: async () => {
      if (!o.moved) return null;
      s.threadId = o.moved;
      return o.moved;
    },
  });
  const ring = (await import("./ring.ts")).createRing();
  const m = createMirror(
    { outbox: ob },
    {
      onFinal: () => {},
      events: eventsOf(createDigest({ groupChatId: 1 }), ring),
      ring,
    },
  );
  const puts = () =>
    readFileSync(join(dir, "journal.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"t":"put"')).length;
  const stop = async () => {
    await ob.stop();
  };
  return { m, ob, s: s as never, log, st, puts, stop, dir };
}

test("outbox: handle() journals every write before it returns", async () => {
  const b = await boxMirror();
  b.st.hold = new Promise(() => {}); // Telegram never answers
  b.m.handle(b.s, mirror(1, "prompt", "p"));
  expect(b.puts()).toBe(1);
  b.m.handle(b.s, mirror(1, "progress", "working"));
  expect(b.puts()).toBe(2);
  b.m.handle(
    b.s,
    mirror(1, "peer", "hi", { name: "other", dir: "in", parts: [] }),
  );
  b.m.handle(b.s, mirror(1, "final", "done"));
  expect(b.puts()).toBeGreaterThanOrEqual(4); // peer + final (+ the flushed working edit)
  expect(b.ob.pending(1)).toBe(b.puts());
  await b.stop();
});

test("outbox: a final queued during an api outage is delivered in order after recovery", async () => {
  const b = await boxMirror();
  b.st.down = true;
  b.m.handle(b.s, mirror(1, "prompt", "p1"));
  b.m.handle(b.s, mirror(1, "final", "f1"));
  b.m.handle(b.s, mirror(1, "prompt", "p2"));
  b.m.handle(b.s, mirror(1, "final", "f2"));
  await Bun.sleep(30);
  expect(b.log).toEqual([]);
  b.st.down = false;
  await waitFor(() => b.log.length === 4);
  expect(b.log).toEqual([
    "send 🖥 tu: p1",
    "send f1",
    "send 🖥 tu: p2",
    "send f2",
  ]);
  await b.stop();
});

test("outbox: R-62 lookup records the thread the final really landed in", async () => {
  const b = await boxMirror({ moved: 9 });
  b.m.handle(b.s, mirror(1, "final", "done"));
  await waitFor(() => b.log.length === 1);
  await waitFor(() => b.m.lookup(101) !== undefined);
  expect(b.m.lookup(101)).toMatchObject({ threadId: 9, text: "done" });
  await b.stop();
});

// --- plain mirror: every text arrives as is, one message per text, nothing edited ---

test("two progress records then a final: three separate messages, in order, progress silent, final rings, none edited", async () => {
  await setup();
  await hook(1, [prog("uno"), prog("due"), mirror(1, "final", "fine")]);
  await waitFor(() => sent().length === 3);
  expect(sent().map((p) => p.text)).toEqual(["uno", "due", "fine"]);
  expect(sent().map((p) => p.disable_notification)).toEqual([
    true,
    true,
    false,
  ]);
  expect(edits()).toHaveLength(0);
});

test("a short intermediate summary followed by another progress: both stay, nothing overwritten", async () => {
  await setup();
  const k = await hook(1, [prog("riassunto breve")]);
  await waitFor(() => sent().length === 1);
  k.send(prog("altro lavoro"));
  await waitFor(() => sent().length === 2);
  expect(sent().map((p) => p.text)).toEqual([
    "riassunto breve",
    "altro lavoro",
  ]);
  expect(edits()).toHaveLength(0);
});

test("status, agent_start and agent_stop records post and edit nothing in the topic", async () => {
  await setup();
  const k = await hook(1, [
    prog("a"),
    mirror(1, "status", "", { tool: "Bash", parts: [] }),
    mirror(1, "agent_start", "", { agentId: "x", description: "d", parts: [] }),
    mirror(1, "agent_stop", "", { agentId: "x", parts: [] }),
    mirror(1, "final", "fine"),
  ]);
  await waitFor(() => sent().length === 2);
  await Bun.sleep(100); // nothing else may follow
  expect(sent().map((p) => p.text)).toEqual(["a", "fine"]);
  expect(edits()).toHaveLength(0);
  expect(h.tg.callsOf("deleteMessage")).toHaveLength(0);
  void k;
});

test("an open native form is moved below each new progress post and stays the last message", async () => {
  h = await startHarness({ router: { formBumpMs: 20, formMoveGapMs: 0 } });
  const { c } = await h.join(1, h.project("a"));
  openQuestion(c, [{ question: "D1", header: "H", options: ["uno", "due"] }]);
  await waitFor(() => sent().length === 1);
  const k = await hook(1, []);
  k.send(prog("p1"));
  await waitFor(() => sent().length === 3); // form, progress, form re-post
  k.send(prog("p2"));
  await waitFor(() => sent().length === 5);
  expect(
    sent().map((p) => (String(p.text).includes("D1") ? "form" : p.text)),
  ).toEqual(["form", "p1", "form", "p2", "form"]);
  expect(h.tg.callsOf("deleteMessage")).toHaveLength(2);
});

// Unit level: a recording outbox, to see the kind, silence and op of every put the mirror decides.
async function recMirror(rings = true) {
  const { createMirror } = await import("./mirror.ts");
  const puts: { kind: string; silent?: boolean; op: { m: string } }[] = [];
  const outbox = {
    put: (i: (typeof puts)[number]) => {
      puts.push(i);
      return { seq: puts.length, done: new Promise(() => {}) };
    },
  };
  const m = createMirror({ outbox } as never, {
    onFinal: () => {},
    events: { emit: () => ({ rings }), finalSent: () => {} } as never,
    ring: { terminalPrompt: () => {} },
  });
  const s = { claudePid: 1, threadId: 7 } as never;
  return { m, s, puts };
}

test("a progress is silent and kind progress even when the ring would ring; a final is kind final and rings", async () => {
  const { m, s, puts } = await recMirror(true);
  m.handle(s, mirror(1, "progress", "p"));
  m.handle(s, mirror(1, "final", "f"));
  expect(puts.map((p) => [p.kind, p.silent, p.op.m])).toEqual([
    ["progress", true, "send"],
    ["final", false, "send"],
  ]);
});

test("a progress with a blank part and a text part is still posted", async () => {
  const { m, s, puts } = await recMirror();
  m.handle(
    s,
    mirror(1, "progress", " x", {
      parts: [
        { html: "", plain: " " },
        { html: "", plain: "x" },
      ],
    }),
  );
  expect(puts.map((p) => p.kind)).toEqual(["progress", "progress"]);
});

test("a long progress is packed and split like a final: two parts of 3000 are two messages, one of 5000 a document", async () => {
  const { m, s, puts } = await recMirror();
  const a = "a".repeat(3000);
  const b = "b".repeat(3000);
  m.handle(
    s,
    mirror(1, "progress", `${a}\n${b}`, {
      parts: [
        { html: a, plain: a },
        { html: b, plain: b },
      ],
    }),
  );
  expect(puts.map((p) => [p.kind, p.silent, p.op.m])).toEqual([
    ["progress", true, "send"],
    ["progress", true, "send"],
  ]);
  const big = "c".repeat(5000);
  m.handle(
    s,
    mirror(1, "progress", big, { parts: [{ html: big, plain: big }] }),
  );
  expect(puts.slice(2).map((p) => [p.kind, p.silent, p.op.m])).toEqual([
    ["progress", true, "doc"],
  ]);
});

test("D-287: per-block collapse: long prose and plain quotes fold, headings, lists and <pre> stay visible", async () => {
  const { collapseBlocks } = await import("./mirror-format.ts");
  const long = "w ".repeat(500).trim();
  const pre = `<pre><code>${"x\n\n".repeat(500)}</code></pre>`;
  const html = `▌<b>H</b>\n${long}\n\n• a\n• b\n\n${pre}\n\nshort`;
  expect(collapseBlocks(html)).toBe(
    `▌<b>H</b>\n<blockquote expandable>${long}</blockquote>\n\n• a\n• b\n\n${pre}\n\nshort`,
  );
  expect(collapseBlocks(pre)).toBe(pre);
});

test("D-287: a long paragraph right after a <pre> part folds (joined with a single newline)", async () => {
  const { toMessages } = await import("./mirror-format.ts");
  const long = "word ".repeat(200).trim();
  const [m] = toMessages([
    { html: "<pre>x</pre>", plain: "x" },
    { html: long, plain: long },
  ]);
  expect(m?.html).toBe(
    `<pre>x</pre>\n<blockquote expandable>${long}</blockquote>`,
  );
});
