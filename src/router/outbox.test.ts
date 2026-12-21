import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Api, GrammyError } from "grammy";
import { tmpDir } from "../test/setup.ts";
import {
  createOutbox,
  type Op,
  type Outbox,
  type OutKind,
  type Result,
} from "./outbox.ts";
import { createPacedQueue, type PacedQueue } from "./queue.ts";

const CHAT = -100;
const SECRET = "very private message text";
type Call = { m: string; a: unknown[] };

// --- harness: fake clock + timers, scripted api, captured logs ---
let clock: number;
let pending: { fn: () => void; at: number }[];
const timers = {
  set: (fn: () => void, ms: number) => {
    const t = { fn, at: clock + ms };
    pending.push(t);
    return t;
  },
  clear: (t: unknown) => {
    pending = pending.filter((x) => x !== t);
  },
};
async function advance(ms: number) {
  const end = clock + ms;
  for (;;) {
    await flush();
    const due = pending
      .filter((t) => t.at <= end)
      .sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    pending = pending.filter((t) => t !== due);
    clock = Math.max(clock, due.at);
    due.fn();
  }
  clock = end;
  await flush();
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

let calls: Call[];
let mid: number;
// Returns an error to throw, a promise to wait on, or undefined (success).
let script: (m: string, a: unknown[]) => unknown;
const tgErr = (code: number, description: string, retry_after?: number) =>
  new GrammyError(
    "call failed",
    {
      ok: false,
      error_code: code,
      description,
      ...(retry_after ? { parameters: { retry_after } } : {}),
    },
    "x",
    {},
  );
const api = new Proxy(
  {},
  {
    get:
      (_t, m: string) =>
      async (...a: unknown[]) => {
        calls.push({ m, a });
        const r = script(m, a);
        if (r instanceof Promise) await r;
        else if (r) throw r;
        return m.startsWith("send") ? { message_id: ++mid } : true;
      },
  },
) as unknown as Api;

let logs: string[];
let dir: string;
let queues: PacedQueue[];
let boxes: Outbox[];
let gone: (pid: number, thread: number) => Promise<number | null>;
beforeEach(() => {
  clock = 1_000_000;
  pending = [];
  calls = [];
  mid = 500;
  script = () => undefined;
  gone = async () => null;
  logs = [];
  queues = [];
  boxes = [];
  spyOn(process.stderr, "write").mockImplementation((s) => {
    logs.push(String(s));
    return true;
  });
  dir = join(tmpDir("ob-"), "outbox");
});
afterEach(async () => {
  for (const b of boxes) await b.stop();
  for (const q of queues) q.stop();
  // no log line ever carries message text
  expect(logs.join("")).not.toContain(SECRET);
});

function make(o: Partial<Parameters<typeof createOutbox>[0]> = {}) {
  const queue = createPacedQueue({ perMinute: 10_000 });
  queues.push(queue);
  const b = createOutbox({
    dir,
    api,
    queue,
    groupChatId: CHAT,
    onGone: (p, t) => gone(p, t),
    now: () => clock,
    mono: () => clock,
    timers,
    ...o,
  });
  boxes.push(b);
  return b;
}
const put = (
  b: Outbox,
  op: Op,
  thread = 10,
  kind: OutKind = "final",
  pid = 1,
) => b.put({ pid, thread, kind, op });
const send = (text: string): Op => ({ m: "send", text });
const texts = () =>
  calls
    .filter((c) => c.m === "sendMessage")
    .map(
      (c) =>
        `${(c.a[2] as { message_thread_id: number }).message_thread_id}:${c.a[1]}`,
    );
const journal = () => readFileSync(join(dir, "journal.jsonl"), "utf8");
const logged = (ev: string) => logs.filter((l) => l.startsWith(`${ev} `));

test("put journals synchronously, before it returns", () => {
  const b = make();
  const { seq } = put(b, send(SECRET));
  expect(journal()).toContain(`"seq":${seq}`);
  expect(journal()).toContain(SECRET);
  expect(b.pending()).toBe(1);
});

test("replay after a crash resends undone items in order, skips done ones; new puts queue behind", async () => {
  const a = make();
  a.start();
  expect((await put(a, send("x1")).done).ok).toBe(true);
  let release!: () => void;
  const hang = new Promise<void>((r) => {
    release = r;
  });
  script = (m, x) => (m === "sendMessage" && x[1] === "x2" ? hang : undefined);
  put(a, send("x2"));
  put(a, send("x3"));
  await flush();
  // crash: a new outbox on the same dir, `a` never stopped
  calls = [];
  script = () => undefined;
  const b = make();
  put(b, send("x4"));
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:x2", "10:x3", "10:x4"]);
  expect(b.pending()).toBe(0);
  release();
});

test("a read error mid-load replays nothing and leaves the journal untouched", async () => {
  mkdirSync(dir, { recursive: true });
  const rec = (r: unknown) => {
    const j = JSON.stringify(r);
    return `${Bun.hash.crc32(j).toString(16).padStart(8, "0")} ${j}\n`;
  };
  const item = (seq: number, text: string) => ({
    t: "put",
    item: {
      seq,
      pid: 1,
      thread: 10,
      kind: "final",
      op: { m: "send", text },
      at: clock,
    },
  });
  const data = rec(item(1, "x1")) + rec(item(2, "y".repeat(1 << 20)));
  writeFileSync(join(dir, "journal.jsonl"), data);
  const real = fs.readSync;
  let n = 0;
  spyOn(fs, "readSync").mockImplementation(((...a: Parameters<typeof real>) => {
    if (++n === 2) throw Object.assign(new Error("io"), { code: "EIO" });
    return real(...a);
  }) as typeof real);
  const b = make();
  b.start();
  await advance(0);
  expect(b.pending()).toBe(0);
  expect(texts()).toEqual([]);
  expect(journal()).toBe(data);
});

test("per-topic order is kept across a retry", async () => {
  const b = make();
  let fails = 1;
  script = (m) =>
    m === "sendMessage" && fails-- > 0 ? tgErr(502, "Bad Gateway") : undefined;
  b.start();
  put(b, send("a"));
  put(b, send("b"));
  put(b, send("c"));
  await advance(0);
  expect(texts()).toEqual(["10:a"]);
  await advance(1000);
  expect(texts()).toEqual(["10:a", "10:a", "10:b", "10:c"]);
});

test("a topic in backoff does not stall another topic", async () => {
  const b = make();
  script = (_m, a) =>
    (a[2] as { message_thread_id: number }).message_thread_id === 10
      ? new Error("network down")
      : undefined;
  b.start();
  put(b, send("stuck"), 10);
  put(b, send("free1"), 20);
  put(b, send("free2"), 20);
  await advance(0);
  expect(texts()).toEqual(["10:stuck", "20:free1", "20:free2"]);
  expect(b.pending()).toBe(1);
  expect(logged("outbox.retry")).toHaveLength(1);
});

test("429 retry_after pauses every topic", async () => {
  const b = make();
  let once = true;
  script = () => {
    if (!once) return undefined;
    once = false;
    return tgErr(429, "Too Many Requests", 5);
  };
  b.start();
  put(b, send("a"), 10);
  await advance(0);
  put(b, send("b"), 20);
  await advance(4999);
  expect(texts()).toEqual(["10:a"]);
  await advance(1);
  expect(texts().sort()).toEqual(["10:a", "10:a", "20:b"]);
});

test("html parse error: retried once as plain text without parse_mode", async () => {
  const b = make();
  script = (_m, a) =>
    (a[2] as { parse_mode?: string }).parse_mode
      ? tgErr(400, "Bad Request: can't parse entities")
      : undefined;
  b.start();
  const r = await put(b, { m: "send", text: "plain", html: "<b>x" }).done;
  expect(r).toEqual({ ok: true, mid: 501 });
  expect(
    calls.map((c) => [c.a[1], (c.a[2] as { parse_mode?: string }).parse_mode]),
  ).toEqual([
    ["<b>x", "HTML"],
    ["plain", undefined],
  ]);
});

test("markupOptional: a 400 retries once without reply_markup", async () => {
  const b = make();
  script = (_m, a) =>
    (a[2] as { reply_markup?: unknown }).reply_markup
      ? tgErr(400, "Bad Request: BUTTON_DATA_INVALID")
      : undefined;
  b.start();
  const r = await put(b, {
    m: "send",
    text: "t",
    extra: { reply_markup: { inline_keyboard: [] } },
    markupOptional: true,
  }).done;
  expect(r.ok).toBe(true);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.a[2]).not.toHaveProperty("reply_markup");
});

test("edit: not modified is ok", async () => {
  const b = make();
  script = () => tgErr(400, "Bad Request: message is not modified");
  b.start();
  expect(
    await put(b, { m: "edit", target: { mid: 7 }, text: "t" }).done,
  ).toEqual({ ok: true, mid: 7 });
});

test("edit of a gone message: sendIfGone sends a new one, else gone", async () => {
  const b = make();
  script = (m) =>
    m === "editMessageText"
      ? tgErr(400, "Bad Request: message to edit not found")
      : undefined;
  b.start();
  const r1 = await put(b, {
    m: "edit",
    target: { mid: 7 },
    text: "new",
    sendIfGone: true,
  }).done;
  expect(r1).toEqual({ ok: true, mid: 501 });
  expect(texts()).toEqual(["10:new"]);
  const r2 = await put(b, { m: "edit", target: { mid: 7 }, text: "t" }).done;
  expect(r2.ok === false && r2.why).toBe("gone");
  expect(texts()).toEqual(["10:new"]);
});

test("ref: an edit of an earlier send uses its mid", async () => {
  const b = make();
  b.start();
  const s = put(b, send("a"));
  const e = put(b, { m: "edit", target: { ref: s.seq }, text: "b" });
  expect(await e.done).toEqual({ ok: true, mid: 501 });
  expect(calls[1]).toMatchObject({
    m: "editMessageText",
    a: [CHAT, 501, "b", {}],
  });
});

test("ref: resolved across a restart (compaction rewrites it to the mid)", async () => {
  const a = make();
  a.start();
  let release!: () => void;
  const hang = new Promise<void>((r) => {
    release = r;
  });
  script = (m) => (m === "editMessageText" ? hang : undefined);
  const s = put(a, send("a"));
  put(a, { m: "edit", target: { ref: s.seq }, text: "b" });
  await s.done;
  await flush();
  script = () => undefined;
  calls = [];
  const b = make(); // crash + restart: load compacts
  expect(journal()).toContain('"target":{"mid":501}');
  b.start();
  await advance(0);
  expect(calls).toMatchObject([
    { m: "editMessageText", a: [CHAT, 501, "b", {}] },
  ]);
  release();
});

test("ref to an item that ended without a mid counts as gone", async () => {
  const b = make();
  script = () => tgErr(403, "Forbidden");
  b.start();
  const s = put(b, send("a"));
  const e = put(b, { m: "markup", target: { ref: s.seq }, reply_markup: null });
  expect((await e.done).ok).toBe(false);
  expect(calls.map((c) => c.m)).toEqual(["sendMessage"]);
});

test("thread gone, onGone gives a new thread: queued items of the chat are retargeted", async () => {
  const b = make();
  gone = async () => 20;
  script = (_m, a) =>
    (a[2] as { message_thread_id: number }).message_thread_id === 10
      ? tgErr(400, "Bad Request: message thread not found")
      : undefined;
  put(b, send("a"));
  put(b, send("b"));
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:a", "20:a", "20:b"]);
  expect(journal()).toContain('"t":"move","pid":1,"from":10,"to":20');
});

test("thread gone, onGone null: the topic's items are dropped with one log", async () => {
  const b = make();
  script = () => tgErr(400, "Bad Request: message thread not found");
  const r1 = put(b, send("a")).done;
  const r2 = put(b, send("b")).done;
  b.start();
  expect(await r1).toMatchObject({ ok: false, why: "gone" });
  expect(await r2).toMatchObject({ ok: false, why: "gone" });
  expect(logged("outbox.topic_gone")).toEqual([
    "outbox.topic_gone thread=10 n=2\n",
  ]);
});

test("other 4xx: the item is dropped and logged by kind and code", async () => {
  const b = make();
  script = () => tgErr(403, "Forbidden: bot was kicked");
  b.start();
  expect(await put(b, send(SECRET), 10, "reply").done).toMatchObject({
    ok: false,
    why: "rejected",
  });
  expect(logged("outbox.rejected")).toEqual([
    "outbox.rejected kind=reply code=403\n",
  ]);
});

test("expiry: items older than 24 h dropped, one log and one silent notice ahead of the rest", async () => {
  const b = make();
  const r1 = put(b, send(SECRET)).done;
  put(b, send("old2"));
  await advance(24 * 3600_000 - 10);
  put(b, send("fresh"));
  put(b, send("other"), 20);
  await advance(20);
  b.start();
  await advance(0);
  expect(await r1).toMatchObject({ ok: false, why: "expired" });
  expect(texts().filter((t) => t.startsWith("10:"))).toEqual([
    "10:⚠️ <b>Messaggi non consegnati</b>\n▸ 2 durante l'interruzione",
    "10:fresh",
  ]);
  expect(texts()).toContain("20:other");
  expect(
    calls.find((c) => String(c.a[1]).includes("non consegnati"))?.a[2],
  ).toMatchObject({ disable_notification: true });
  expect(logged("outbox.expired")).toEqual(["outbox.expired thread=10 n=2\n"]);
});

test("bounds: the oldest progress goes first; final never (over_limit logged)", async () => {
  const b = make({ limits: { items: 3 } });
  put(b, send("f1"), 10, "final");
  const p1 = put(b, send("p1"), 10, "progress").done;
  put(b, send("s1"), 10, "status");
  put(b, send("p2"), 10, "progress");
  expect(await p1).toMatchObject({ ok: false, why: "dropped" });
  expect(logged("outbox.overflow")).toEqual(["outbox.overflow n=1\n"]);
  put(b, send("f2"), 10, "final"); // drops p2, then s1
  put(b, send("f3"), 10, "final");
  put(b, send("f4"), 10, "final");
  expect(b.pending()).toBe(4);
  expect(logged("outbox.over_limit")).toHaveLength(1);
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:f1", "10:f2", "10:f3", "10:f4"]);
});

test("torn tail and corrupt middle line: skipped, start not blocked", async () => {
  const a = make();
  put(a, send("a"));
  put(a, send("b"));
  put(a, send("c"));
  await a.stop();
  const p = join(dir, "journal.jsonl");
  const ls = journal().split("\n");
  ls[2] = (ls[2] as string).replace('"text":"b"', '"text":"B"');
  writeFileSync(p, `${ls.join("\n")}0123abcd {"t":"put","it`);
  const b = make();
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:a", "10:c"]);
  expect(logged("outbox.corrupt")).toEqual(["outbox.corrupt lines=2\n"]);
});

test("disk unwritable (the dir is a file): works in memory, logs once", async () => {
  dir = join(tmpDir("ob-"), "file");
  writeFileSync(dir, "x");
  const b = make();
  b.start();
  const rs: Promise<Result>[] = [
    put(b, send("a")).done,
    put(b, send("b")).done,
  ];
  expect((await Promise.all(rs)).every((r) => r.ok)).toBe(true);
  expect(logged("outbox.disk_error")).toHaveLength(1);
});

test("cancelClose drops a queued close; pending counts per pid", async () => {
  const b = make();
  put(b, send("a"), 10, "final", 1);
  const c = b.put({ pid: 1, thread: 10, kind: "notice", op: { m: "close" } });
  put(b, send("z"), 20, "final", 2);
  expect(b.pending(1)).toBe(2);
  expect(await b.cancelClose(10)).toBe(true);
  expect(await b.cancelClose(10)).toBe(false);
  expect(await c.done).toMatchObject({ ok: false, why: "dropped" });
  b.start();
  await advance(0);
  expect(calls.map((x) => x.m)).toEqual(["sendMessage", "sendMessage"]);
});

test("doc with content: sent as a document with the caption extra", async () => {
  const b = make();
  b.start();
  const r = await b.put({
    pid: 1,
    thread: 10,
    kind: "final",
    op: {
      m: "doc",
      name: "risposta.md",
      content: SECRET,
      extra: { caption: "c" },
    },
  }).done;
  expect(r).toEqual({ ok: true, mid: 501 });
  expect(calls[0]).toMatchObject({
    m: "sendDocument",
    a: [CHAT, {}, { caption: "c", message_thread_id: 10 }],
  });
});

// --- reply files: the bytes are stored at put time (blobs) ---
const blobs = () => join(dir, "blobs");
const docOp = (): Op => ({ m: "doc", name: "f.txt" });
const putDoc = (b: Outbox, data: string) =>
  b.put({
    pid: 1,
    thread: 10,
    kind: "reply",
    op: docOp(),
    data: Buffer.from(data),
  });
const sentBytes = () =>
  calls
    .filter((c) => c.m === "sendDocument")
    .map((c) => Buffer.from((c.a[1] as { fileData: Uint8Array }).fileData));

test("doc data: stored in blobs before the journal record, delivered from it, removed once done", async () => {
  const b = make();
  const { seq, done } = putDoc(b, "original");
  expect(readFileSync(join(blobs(), String(seq)), "utf8")).toBe("original");
  expect(journal()).toContain(`"blob":"${seq}"`);
  expect(journal()).not.toContain("original");
  b.start();
  expect((await done).ok).toBe(true);
  expect(sentBytes().map(String)).toEqual(["original"]);
  expect(fs.readdirSync(blobs())).toEqual([]);
});

test("restart with a pending file item: delivered from its blob", async () => {
  script = () => new Error("network down");
  const a = make();
  a.start();
  putDoc(a, "kept");
  await advance(0);
  script = () => undefined;
  calls = [];
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(sentBytes().map(String)).toEqual(["kept"]);
  expect(fs.readdirSync(blobs())).toEqual([]);
});

test("orphan blob is removed on load; a record whose blob is missing is dropped with one log", async () => {
  const a = make();
  const { seq } = putDoc(a, "lost");
  mkdirSync(blobs(), { recursive: true });
  writeFileSync(join(blobs(), "999"), "orphan");
  fs.unlinkSync(join(blobs(), String(seq)));
  const b = make();
  b.start();
  await advance(0);
  expect(fs.readdirSync(blobs())).toEqual([]);
  expect(b.pending()).toBe(0);
  expect(calls).toEqual([]);
  expect(logged("outbox.blob_missing")).toHaveLength(1);
});

test("blob bytes count toward the byte bound", () => {
  // the two records fit in 600 bytes, record + 500-byte blob do not
  const b = make({ limits: { bytes: 600 } });
  b.put({ pid: 1, thread: 10, kind: "progress", op: send("p") });
  putDoc(b, "x".repeat(500)); // a reply never goes: the progress item does
  expect(b.pending()).toBe(1);
  expect(b.room()).toBeLessThan(0);
});

test("a doc record with no blob, path or content is dropped on load (its bytes were memory only)", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(blobs(), "not a dir");
  const a = make();
  putDoc(a, "mem");
  const b = make();
  b.start();
  await advance(0);
  expect(calls).toEqual([]);
  expect(logged("outbox.blob_missing")).toHaveLength(1);
});

test("a memory-only doc gets its blob at the next compaction", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(blobs(), "not a dir");
  script = (m) =>
    m === "sendDocument" ? new Error("network down") : undefined;
  const a = make({ limits: { compactBytes: 1 } });
  const { seq } = putDoc(a, "mem");
  fs.unlinkSync(blobs()); // the disk works again
  a.start();
  for (let i = 0; i < 20; i++) put(a, send(`x${i}`), 20);
  await advance(0); // delivered sends leave dead bytes: compaction
  expect(fs.readFileSync(join(blobs(), String(seq)), "utf8")).toBe("mem");
  expect(journal()).toContain(`"blob":"${seq}"`);
});

test("a failed journal load keeps the journal's blobs: no GC, no new blob files", async () => {
  const a = make();
  const { seq } = putDoc(a, "precious");
  await a.stop();
  const jp = join(dir, "journal.jsonl");
  fs.chmodSync(jp, 0); // unreadable: memory-only load
  if (process.getuid?.() === 0) return; // root reads it anyway
  const b = make();
  expect(fs.readFileSync(join(blobs(), String(seq)), "utf8")).toBe("precious");
  const { seq: s2 } = putDoc(b, "new");
  expect(fs.readdirSync(blobs())).toEqual([String(seq)]);
  expect(s2).toBeGreaterThan(0);
  fs.chmodSync(jp, 0o600);
});

test("a journal record with a traversal blob name is rejected", () => {
  mkdirSync(dir, { recursive: true });
  const item = {
    seq: 1,
    pid: 1,
    thread: 10,
    kind: "reply",
    at: clock,
    op: { m: "doc", name: "x", blob: "../journal.jsonl" },
  };
  const json = JSON.stringify({ t: "put", item });
  const crc = Bun.hash.crc32(json).toString(16).padStart(8, "0");
  writeFileSync(join(dir, "journal.jsonl"), `${crc} ${json}\n`);
  const b = make();
  expect(b.pending()).toBe(0);
  expect(logged("outbox.corrupt")).toHaveLength(1);
});

test("a journal item of an unknown kind is not a startup error: it is sent", async () => {
  mkdirSync(dir, { recursive: true });
  const item = {
    seq: 1,
    pid: 1,
    thread: 10,
    kind: "foo",
    at: clock,
    op: send("hi"),
  };
  const json = JSON.stringify({ t: "put", item });
  const crc = Bun.hash.crc32(json).toString(16).padStart(8, "0");
  writeFileSync(join(dir, "journal.jsonl"), `${crc} ${json}\n`);
  const b = make();
  b.start();
  expect(await b.settled(1)).toMatchObject({ ok: true });
  expect(texts()).toEqual(["10:hi"]);
});

test("disk error on the blob: the bytes stay in memory and are delivered", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(blobs(), "not a dir"); // blobs/ cannot be created
  const b = make();
  b.start();
  const r = await putDoc(b, "mem").done;
  expect(r.ok).toBe(true);
  expect(sentBytes().map(String)).toEqual(["mem"]);
  expect(logged("outbox.blob_error")).toHaveLength(1);
});

test("stop: pending items resolve stopped", async () => {
  const b = make();
  const r = put(b, send("a")).done;
  await b.stop();
  expect(await r).toEqual({ ok: false, why: "stopped" });
});

// --- fix round: review findings of bf48fa3 ---

const hold = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => {
    release = r;
  });
  return { p, release };
};
const NOTICE = (n: number) =>
  `10:⚠️ <b>Messaggi non consegnati</b>\n▸ ${n} durante l'interruzione`;

test("expiry: one notice per topic; a later expiry adds to the queued one (also after a restart)", async () => {
  let up = false;
  script = () => (up ? undefined : new Error("network down"));
  const a = make({ backoff: () => 3600_000 });
  put(a, send("a"));
  await advance(3600_000);
  put(a, send("b"));
  a.start();
  await advance(25 * 3600_000 + 10); // hourly wakes: a expires at 25 h, b at 26 h
  expect(logged("outbox.expired")).toHaveLength(2);
  expect(a.pending()).toBe(1);
  up = true;
  calls = [];
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(texts()).toEqual([NOTICE(2)]);
});

test("sendIfGone: edits of a vanished message give ONE new message, then edits of it", async () => {
  const b = make();
  script = (m, a) =>
    m === "editMessageText" && a[1] === 7
      ? tgErr(400, "Bad Request: message to edit not found")
      : undefined;
  b.start();
  const edit = (text: string) =>
    put(b, { m: "edit", target: { mid: 7 }, text, sendIfGone: true }).done;
  const rs = await Promise.all([edit("e1"), edit("e2"), edit("e3")]);
  expect(rs.map((r) => r.ok && r.mid)).toEqual([501, 501, 501]);
  expect(calls.map((c) => `${c.m}:${c.a[1]}`)).toEqual([
    "editMessageText:7",
    "sendMessage:e1",
    "editMessageText:501",
    "editMessageText:501",
  ]);
});

test("sendIfGone alias survives a restart (ref to a send that failed)", async () => {
  const a = make();
  const h = hold();
  let first = true;
  script = (m) => {
    if (m === "sendMessage" && first) {
      first = false;
      return tgErr(403, "Forbidden");
    }
    return m === "editMessageText" ? h.p : undefined;
  };
  a.start();
  const s = put(a, send("w"));
  const e = (text: string) =>
    put(a, { m: "edit", target: { ref: s.seq }, text, sendIfGone: true });
  const e1 = e("e1");
  e("e2");
  e("e3");
  expect(await e1.done).toEqual({ ok: true, mid: 501 });
  await flush(); // e2 now hangs at the api
  calls = [];
  script = () => undefined;
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(calls.map((c) => `${c.m}:${c.a[1]}`)).toEqual([
    "editMessageText:501",
    "editMessageText:501",
  ]);
  h.release();
});

test("stop waits for a call in flight and journals its done", async () => {
  const a = make();
  const h = hold();
  script = () => h.p;
  a.start();
  const r = put(a, send("a")).done;
  await flush();
  const stopping = a.stop();
  h.release();
  await stopping;
  expect(await r).toEqual({ ok: true, mid: 501 });
  calls = [];
  script = () => undefined;
  const b = make();
  b.start();
  await advance(0);
  expect(calls).toEqual([]);
});

test("stop waits at most stopWaitMs; the call stays in doubt and is resent", async () => {
  const a = make({ stopWaitMs: 2000 });
  const h = hold();
  script = () => h.p;
  a.start();
  put(a, send("a"));
  await flush();
  const stopping = a.stop();
  await advance(1999);
  let over = false;
  void stopping.then(() => {
    over = true;
  });
  await flush();
  expect(over).toBe(false);
  await advance(1);
  await stopping;
  calls = [];
  script = () => undefined;
  const b = make();
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:a"]);
  h.release();
});

test("runtime compaction: threshold, refs rewritten, appends after it, correct after a restart", async () => {
  const a = make({ limits: { compactBytes: 20_000 } });
  script = (_m, x) =>
    (x[2] as { message_thread_id?: number } | undefined)?.message_thread_id ===
    20
      ? new Error("network down")
      : undefined;
  a.start();
  const first = put(a, send("s0"));
  put(a, send("live1"), 20);
  put(
    a,
    { m: "edit", target: { ref: first.seq }, text: "live2", sendIfGone: true },
    20,
  );
  for (let i = 1; i < 600; i++) put(a, send(`s${i}`));
  await advance(0);
  expect(a.pending()).toBe(2);
  const lines = journal().trim().split("\n");
  expect(lines.length).toBeLessThan(600); // compacted: > 1200 records otherwise
  expect(journal()).toContain('"target":{"mid":501}');
  put(a, send("live3"), 20);
  expect(journal().trim().split("\n")).toHaveLength(lines.length + 1);
  calls = [];
  script = () => undefined;
  const b = make();
  b.start();
  await advance(0);
  expect(calls.map((c) => `${c.m}:${c.a[1]}`)).toEqual([
    "sendMessage:live1",
    "editMessageText:501",
    "sendMessage:live3",
  ]);
});

test("append failure mid-run: memory only, one log, journal kept; written back from memory a minute later", async () => {
  const b = make();
  b.start();
  expect((await put(b, send("a")).done).ok).toBe(true);
  const w = spyOn(fs, "writeSync").mockImplementation(() => {
    throw Object.assign(new Error("no space"), { code: "ENOSPC" });
  });
  const rs = [put(b, send("b")).done, put(b, send("c")).done];
  expect((await Promise.all(rs)).every((r) => r.ok)).toBe(true);
  expect(logged("outbox.disk_error")).toEqual([
    "outbox.disk_error code=ENOSPC name=Error\n",
  ]);
  expect(journal()).toContain('"text":"a"'); // never deleted: it may hold the only copy of undelivered items
  w.mockRestore();
  await advance(60_000);
  expect((await put(b, send("d")).done).ok).toBe(true);
  expect(logs.filter((l) => l === "outbox.disk_ok\n")).toHaveLength(1);
  calls = [];
  const c = make(); // restart: nothing delivered is sent again
  c.start();
  await advance(0);
  expect(calls).toEqual([]);
});

test("backoff runs on the monotonic clock: a wall clock jump back does not hold it", async () => {
  let wall = clock;
  const b = make({ now: () => wall });
  let fails = 1;
  script = () => (fails-- > 0 ? tgErr(502, "Bad Gateway") : undefined);
  b.start();
  put(b, send("a"));
  await advance(0);
  wall -= 3600_000;
  await advance(1000);
  expect(texts()).toEqual(["10:a", "10:a"]);
});

test("bounds never drop a close", async () => {
  const b = make({ limits: { items: 1 } });
  const c = b.put({ pid: 1, thread: 10, kind: "notice", op: { m: "close" } });
  put(b, send("f"), 10, "final");
  expect(b.pending()).toBe(2);
  b.start();
  expect(await c.done).toEqual({ ok: true });
});

// --- fix round A: regression tests ---
const threadOf = (a: unknown[]) =>
  (a[2] as { message_thread_id?: number } | undefined)?.message_thread_id;
const goneIn = (thread: number) => (m: string, a: unknown[]) =>
  m === "sendMessage" && threadOf(a) === thread
    ? tgErr(400, "Bad Request: message thread not found")
    : undefined;
const crcLine = (json: string) =>
  `${Bun.hash.crc32(json).toString(16).padStart(8, "0")} ${json}\n`;

test("thread gone at a pid-0 notice: only pid 0's items drop; the live chat's final follows its own onGone", async () => {
  const b = make();
  gone = async (pid) => (pid === 1 ? 99 : null);
  script = goneIn(10);
  const n = b.put({ pid: 0, thread: 10, kind: "notice", op: send("notice") });
  const fin = put(b, send("FINAL"), 10, "final", 1);
  b.start();
  await advance(0);
  expect(await n.done).toMatchObject({ ok: false, why: "gone" });
  expect(await fin.done).toMatchObject({ ok: true });
  expect(texts()).toContain("99:FINAL");
  expect(logged("outbox.topic_gone")).toEqual([
    "outbox.topic_gone thread=10 n=1\n",
  ]);
});

test("thread gone at an ended chat's item: a live chat sharing the topic keeps its final", async () => {
  const b = make();
  gone = async (pid) => (pid === 2 ? 99 : null);
  script = goneIn(10);
  const old = put(b, send("old"), 10, "progress", 1);
  const fin = put(b, send("B-FINAL"), 10, "final", 2);
  b.start();
  await advance(0);
  expect(await old.done).toMatchObject({ ok: false, why: "gone" });
  expect(await fin.done).toMatchObject({ ok: true });
  expect(texts()).toContain("99:B-FINAL");
});

test("thread gone with two live pids in the topic: each pid's items move to its own new thread", async () => {
  const b = make();
  gone = async (pid) => (pid === 1 ? 20 : 30);
  script = goneIn(10);
  put(b, send("a"), 10, "final", 1);
  put(b, send("b"), 10, "final", 2);
  put(b, send("c"), 10, "final", 1);
  b.start();
  await advance(0);
  expect(
    texts()
      .filter((t) => !t.startsWith("10:"))
      .sort(),
  ).toEqual(["20:a", "20:c", "30:b"]);
});

test("replay: a move record retargets only its pid's items", async () => {
  const a = make();
  const h = hold();
  gone = async (pid) => (pid === 1 ? 20 : new Promise<null>(() => {}));
  script = (m, x) => (threadOf(x) === 20 ? h.p : goneIn(10)(m, x));
  put(a, send("a"), 10, "final", 1);
  put(a, send("b"), 10, "final", 2);
  a.start();
  await advance(0);
  expect(journal()).toContain('"t":"move","pid":1,"from":10,"to":20');
  calls = [];
  script = () => undefined;
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(texts().sort()).toEqual(["10:b", "20:a"]);
  h.release();
});

test("bounds: the item in flight is never dropped; the oldest queued progress goes", async () => {
  const b = make({ limits: { items: 3 } });
  const h = hold();
  script = () => h.p;
  b.start();
  const p1 = put(b, send("p1"), 10, "progress").done;
  await flush(); // p1 at the api
  put(b, send("s1"), 10, "status");
  const p2 = put(b, send("p2"), 10, "progress").done;
  const p3 = put(b, send("p3"), 10, "progress").done; // over: p2 goes, never p1 (in flight)
  expect(await p2).toMatchObject({ ok: false, why: "dropped" });
  put(b, send("p4"), 10, "progress"); // over again: p3 (oldest progress) before s1
  expect(await p3).toMatchObject({ ok: false, why: "dropped" });
  script = () => undefined;
  h.release();
  expect(await p1).toMatchObject({ ok: true });
  await advance(0);
  expect(texts()).toEqual(["10:p1", "10:s1", "10:p4"]);
});

test("429: an item already in the paced queue does not call Telegram during the pause", async () => {
  const b = make();
  let fail!: () => void;
  const first = new Promise<void>((_r, rej) => {
    fail = () => rej(tgErr(429, "Too Many Requests", 5));
  });
  let once = true;
  script = () => {
    if (!once) return undefined;
    once = false;
    return first;
  };
  b.start();
  put(b, send("a"), 10);
  await flush(); // a at the api
  put(b, send("b"), 20); // queued in the paced queue behind a
  fail();
  await advance(4999);
  expect(texts()).toEqual(["10:a"]);
  await advance(1);
  expect(texts().sort()).toEqual(["10:a", "10:a", "20:b"]);
});

test("401 is retried with back-off, not rejected", async () => {
  const b = make();
  let fails = 1;
  script = () => (fails-- > 0 ? tgErr(401, "Unauthorized") : undefined);
  b.start();
  const r = put(b, send("a")).done;
  await advance(1000);
  expect(await r).toMatchObject({ ok: true });
  expect(texts()).toEqual(["10:a", "10:a"]);
  expect(logged("outbox.rejected")).toEqual([]);
});

test("compaction keeps alias records: two restarts, an edit of the vanished target still edits the replacement", async () => {
  const a = make();
  let first = true;
  script = (m) => {
    if (m === "sendMessage" && first) {
      first = false;
      return tgErr(403, "Forbidden");
    }
    return undefined;
  };
  a.start();
  const s = put(a, send("w"));
  const e1 = put(a, {
    m: "edit",
    target: { ref: s.seq },
    text: "e1",
    sendIfGone: true,
  });
  expect(await e1.done).toEqual({ ok: true, mid: 501 });
  make(); // restart: load compacts
  const c = make(); // second restart reads the compacted file
  c.start();
  calls = [];
  put(c, { m: "edit", target: { ref: s.seq }, text: "e2", sendIfGone: true });
  await advance(0);
  expect(calls.map((x) => `${x.m}:${x.a[1]}`)).toEqual(["editMessageText:501"]);
});

test("the seq record is honoured at replay: seqs are never reused after compaction", async () => {
  const a = make();
  a.start();
  const s = put(a, send("x"));
  await s.done;
  make(); // restart: nothing live, compaction keeps only the seq record
  const c = make();
  expect(put(c, send("y")).seq).toBeGreaterThan(s.seq);
});

test("a crc-valid record of a wrong shape is skipped like a corrupt line; start not blocked", async () => {
  mkdirSync(dir, { recursive: true });
  const ok = JSON.stringify({
    t: "put",
    item: {
      seq: 3,
      pid: 1,
      thread: 10,
      kind: "final",
      op: { m: "send", text: "ok" },
      at: clock,
    },
  });
  writeFileSync(
    join(dir, "journal.jsonl"),
    crcLine("null") +
      crcLine('{"t":"put"}') +
      crcLine(
        '{"t":"put","item":{"seq":1,"pid":1,"thread":10,"kind":"edit","op":{"m":"edit"},"at":1}}',
      ) +
      crcLine('{"t":"move","pid":1}') +
      crcLine(ok),
  );
  const b = make();
  expect(b.pending()).toBe(1);
  expect(logged("outbox.corrupt")).toEqual(["outbox.corrupt lines=4\n"]);
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:ok"]);
});

test("a close replayed from the journal is in doubt: cancelClose drops it but returns false", async () => {
  const a = make();
  a.put({ pid: 0, thread: 10, kind: "notice", op: { m: "close" } });
  const b = make(); // crash + restart before the close was journaled done
  expect(await b.cancelClose(10)).toBe(false);
  expect(b.pending()).toBe(0);
  b.start();
  await advance(0);
  expect(calls).toEqual([]);
});

test("cancelClose of a close in flight waits for the attempt; a failed attempt is dropped and reported in doubt", async () => {
  const b = make();
  let fail!: () => void;
  script = (m) =>
    m === "closeForumTopic"
      ? new Promise<void>((_r, rej) => {
          fail = () => rej(new Error("network"));
        })
      : undefined;
  b.start();
  b.put({ pid: 0, thread: 10, kind: "notice", op: { m: "close" } });
  await flush(); // the close is at the api
  let res: boolean | undefined;
  void b.cancelClose(10).then((r) => {
    res = r;
  });
  await flush();
  expect(res).toBeUndefined(); // waits for the attempt
  fail();
  await flush();
  expect(res).toBe(false);
  expect(b.pending()).toBe(0);
  await advance(60_000);
  expect(calls.filter((c) => c.m === "closeForumTopic")).toHaveLength(1);
});

test("notBefore holds the item and those behind it in its topic, not other topics", async () => {
  const b = make();
  b.start();
  b.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: send("a"),
    notBefore: 1000,
  });
  put(b, send("b"), 10, "progress");
  put(b, send("c"), 20);
  await advance(999);
  expect(texts()).toEqual(["20:c"]);
  await advance(1);
  expect(texts()).toEqual(["20:c", "10:a", "10:b"]);
});

test("a non-progress item releases the held progress items of its topic, not of other topics", async () => {
  const b = make();
  b.start();
  const held = (thread: number, text: string) =>
    b.put({
      pid: 1,
      thread,
      kind: "progress",
      op: send(text),
      notBefore: 1000,
    });
  held(10, "a");
  held(20, "z");
  put(b, send("r"), 10, "reply");
  await advance(0);
  expect(texts()).toEqual(["10:a", "10:r"]);
  await advance(1000);
  expect(texts()).toEqual(["10:a", "10:r", "20:z"]);
});

test("replace: patches a queued item (op journaled, notBefore reset from now); false once started", async () => {
  const b = make();
  b.start();
  const r = b.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: send("a"),
    notBefore: 1000,
  });
  await advance(600);
  expect(b.replace(r.seq, { op: send("a2"), notBefore: 1000 })).toBe(true);
  await advance(999);
  expect(texts()).toEqual([]);
  expect(journal()).toContain('"text":"a2"');
  await advance(1);
  expect(texts()).toEqual(["10:a2"]);
  expect(await r.done).toMatchObject({ ok: true });
  expect(b.replace(r.seq, { op: send("late") })).toBe(false);
  const h = hold();
  script = () => h.p;
  const busy = put(b, send("x"));
  await flush();
  expect(b.replace(busy.seq, { op: send("y") })).toBe(false); // in flight
  h.release();
});

test("replace and notBefore across a restart: the replaced op is replayed once, ready at once", async () => {
  const a = make();
  const r = a.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: send("a"),
    notBefore: 60_000,
  });
  expect(a.replace(r.seq, { op: send("a2") })).toBe(true);
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(texts()).toEqual(["10:a2"]);
});

test("outbox dir read-only at a restart: the old journal is kept and appended to, nothing replays twice", async () => {
  script = () => new Error("network down");
  const a = make();
  a.start();
  put(a, send("ro-1"));
  put(a, send("ro-2"));
  await advance(0);
  // crash; the dir becomes read-only (the file stays writable): the initial compaction cannot write its tmp file
  fs.chmodSync(dir, 0o500);
  try {
    calls = [];
    script = () => undefined;
    const b = make();
    b.start();
    await advance(0);
    expect((await put(b, send("ro-bar")).done).ok).toBe(true);
    expect(texts()).toEqual(["10:ro-1", "10:ro-2", "10:ro-bar"]);
    expect(logged("outbox.disk_error")).toEqual([]);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  calls = [];
  const c = make(); // crash again, dir writable: only new items go
  c.start();
  await advance(0);
  expect(texts()).toEqual([]);
});

test("replace during an outage keeps the journal O(live), not O(replaces)", async () => {
  const b = make();
  const h = hold();
  script = () => h.p; // Telegram never answers
  b.start();
  put(b, send("head"));
  await flush(); // in flight: holds the topic
  const r = b.put({ pid: 1, thread: 10, kind: "progress", op: send("p") });
  const big = "x".repeat(1000);
  for (let i = 0; i < 3000; i++)
    expect(b.replace(r.seq, { op: send(`p${i} ${big}`) })).toBe(true);
  expect(Buffer.byteLength(journal())).toBeLessThan(1.5 * 1024 * 1024);
  calls = [];
  script = () => undefined;
  const c = make(); // the compacted journal replays the last text only
  c.start();
  await advance(0);
  expect(texts()).toEqual(["10:head", `10:p2999 ${big}`]);
  h.release();
});

test("10 000 queued items: the backlog is bounded, nothing but in-flight items goes over", async () => {
  script = () => new Error("network down"); // every topic in back-off: not busy, so pump looks at each
  const b = make({ limits: { items: 10_000 } });
  b.start();
  for (let i = 0; i < 3; i++) put(b, send(`h${i}`), 10 + i);
  await advance(0); // the heads failed: their topics wait in back-off
  for (let i = 0; i < 10_000; i++)
    put(b, send(`w${i}`), 10 + (i % 3), i % 2 ? "final" : "progress");
  for (let i = 0; i < 10_000; i++)
    put(
      b,
      send(`v${i}`),
      10 + (i % 3),
      i % 2 ? "final" : "progress",
      1 + (i % 5),
    );
  expect(b.pending()).toBeLessThanOrEqual(10_003); // over the bound only by the items in flight (never dropped)
  expect(b.pending(1)).toBeGreaterThan(0);
});

test("overflow: one log per minute with the running count, not one per dropped item", async () => {
  const b = make({ limits: { items: 2 } });
  put(b, send("f"), 10, "final");
  for (let i = 0; i < 50; i++) put(b, send(`p${i}`), 10, "progress");
  expect(logged("outbox.overflow")).toEqual(["outbox.overflow n=1\n"]);
  await advance(60_000);
  put(b, send("p-late"), 10, "progress");
  expect(logged("outbox.overflow")).toEqual([
    "outbox.overflow n=1\n",
    "outbox.overflow n=49\n",
  ]);
});

test("sendIfGone: an edit whose target edit was rejected edits the working message, no duplicate", async () => {
  const b = make();
  let first = true;
  script = (m) => {
    if (m !== "editMessageText" || !first) return undefined;
    first = false;
    return tgErr(400, "Bad Request: message text is empty");
  };
  b.start();
  const e1 = b.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: { m: "edit", target: { mid: 400 }, text: "e1" },
  });
  const e2 = b.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: { m: "edit", target: { ref: e1.seq }, text: "e2", sendIfGone: true },
  });
  expect(await e1.done).toMatchObject({ ok: false, why: "rejected" });
  expect(await e2.done).toMatchObject({ ok: true, mid: 400 });
  expect(calls.map((c) => `${c.m}:${c.a[1]}`)).toEqual([
    "editMessageText:400",
    "editMessageText:400",
  ]);
});

test("sendIfGone: an edit whose target edit was dropped by the bounds edits the working message, also after a restart", async () => {
  const a = make({ limits: { items: 3 } });
  const e1 = a.put({
    pid: 1,
    thread: 10,
    kind: "progress",
    op: { m: "edit", target: { mid: 400 }, text: "e1" },
  });
  a.put({
    pid: 1,
    thread: 10,
    kind: "edit",
    op: { m: "edit", target: { ref: e1.seq }, text: "e2", sendIfGone: true },
  });
  put(a, send("f1"));
  put(a, send("f2")); // over the bound: e1 goes
  expect(await e1.done).toMatchObject({ ok: false, why: "dropped" });
  const b = make(); // crash + restart
  b.start();
  await advance(0);
  expect(calls.map((c) => `${c.m}:${c.a[1]}`)).toEqual([
    "editMessageText:400",
    "sendMessage:f1",
    "sendMessage:f2",
  ]);
});

test("moveThread: the pid's queued items move ahead of later puts on the new thread, journaled for a restart", async () => {
  script = () => new Error("network down");
  const a = make();
  a.start();
  put(a, send("a1"), 10, "final", 1);
  put(a, send("a2"), 10, "final", 1);
  put(a, send("b1"), 10, "final", 2);
  await advance(0); // thread 10 in back-off, not busy
  expect(a.moveThread(1, 10, 10)).toBe(0);
  expect(a.moveThread(1, 10, 20)).toBe(2);
  expect(a.pending(1)).toBe(2);
  put(a, send("c"), 20, "final", 1);
  await advance(0);
  calls = [];
  script = () => undefined;
  const b = make(); // crash + restart: the move record is replayed
  b.start();
  await advance(0);
  expect(texts().filter((t) => t.startsWith("20:"))).toEqual([
    "20:a1",
    "20:a2",
    "20:c",
  ]);
  expect(texts()).toContain("10:b1");
});
