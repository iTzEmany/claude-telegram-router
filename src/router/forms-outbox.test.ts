// Native question messages go through the outbox: they wait behind the topic's backlog, survive a restart while queued.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox, tgReject } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import { createOutbox } from "./outbox.ts";
import type { PacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);
const GROUP = -1001;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const QS = [
  {
    question: "q",
    header: "",
    multiSelect: false,
    options: [{ label: "x" }, { label: "y" }],
  },
];

function fakeApi(gate?: () => Promise<void> | undefined, fail?: () => boolean) {
  let mid = 100;
  const sends: {
    text: string;
    kb?: { inline_keyboard: { callback_data: string }[][] };
    mid: number;
  }[] = [];
  const answers: (string | undefined)[] = [];
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      o: { reply_markup?: never },
    ) => {
      await gate?.();
      if (fail?.()) throw tgReject();
      const m = ++mid;
      sends.push({ text, kb: o.reply_markup, mid: m });
      return { message_id: m };
    },
    editMessageText: async () => {},
    editMessageReplyMarkup: async () => {},
    deleteMessage: async () => true,
    answerCallbackQuery: async (_: string, o?: { text?: string }) =>
      void answers.push(o?.text),
  };
  return { api, sends, answers };
}

function formsOn(
  api: unknown,
  outbox: ReturnType<typeof testOutbox>,
  file?: string,
  fast = false, // moves a few ms after a post
) {
  const live = new Set<Session>();
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        size: 0,
      } as never,
      groupChatId: GROUP,
      outbox,
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      file,
      ...(fast ? { bumpMs: 1, moveGapMs: 0 } : {}),
      isAlive: () => true,
    },
  );
  const hello = () => {
    const s = {
      claudePid: 7,
      sessionId: "sid",
      threadId: 5,
      conn: { send() {} },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return s;
  };
  return { f, hello };
}

test("a form post waits behind the topic's queued backlog and lands after it", async () => {
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  let n = 0;
  const { api, sends } = fakeApi(() => (n++ === 0 ? g : undefined));
  const ob = testOutbox(api, { groupChatId: GROUP });
  const { f, hello } = formsOn(api, ob);
  const s = hello();
  ob.put({
    pid: 7,
    thread: 5,
    kind: "final",
    op: { m: "send", text: "mirror 1" },
  });
  ob.put({
    pid: 7,
    thread: 5,
    kind: "final",
    op: { m: "send", text: "mirror 2" },
  });
  f.openNative(s, "tu1", QS);
  await flush();
  expect(sends).toHaveLength(0); // the first mirror send is in flight
  open();
  await flush();
  expect(sends.map((x) => x.text.slice(0, 8))).toEqual([
    "mirror 1",
    "mirror 2",
    sends[2]?.text.slice(0, 8),
  ]);
  expect(sends[2]?.kb).toBeDefined(); // the question, last
  expect(f.openMids({ claudePid: 7 } as Session)[0]?.mid).toBe(sends[2]?.mid);
});

test("a restart with the post still queued: the replay gives the question its mid and a tap works", async () => {
  const dir = join(tmpDir("fo-"), "outbox");
  const file = join(tmpDir("ff-"), "forms.json");
  const q = {
    push: (fn: () => Promise<unknown>) => fn(),
  } as unknown as PacedQueue;
  // boot 1: the send never answers (the router dies with the post queued)
  const hung = fakeApi(() => new Promise<void>(() => {}));
  const ob1 = createOutbox({
    dir,
    api: hung.api as never,
    queue: q,
    groupChatId: GROUP,
    onGone: async () => null,
    stopWaitMs: 10,
  });
  ob1.start();
  const b1 = formsOn(hung.api, ob1 as never, file);
  b1.f.openNative(b1.hello(), "tu1", QS);
  await flush();
  b1.f.stop();
  await ob1.stop();
  // boot 2: same journal and forms.json
  const ok = fakeApi();
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir });
  const b2 = formsOn(ok.api, ob2, file);
  const s = b2.hello();
  await flush();
  expect(ok.sends).toHaveLength(1); // replayed once, no second post by the rebind
  const sent = ok.sends[0];
  expect(b2.f.openMids(s)[0]?.mid).toBe(sent?.mid);
  const data = sent?.kb?.inline_keyboard[0]?.[0]?.callback_data.split(
    ":",
  ) as string[];
  await b2.f.onCallback(
    { id: "c1", from: { id: 1 } } as never,
    GROUP,
    sent?.mid as number,
    data,
  );
  expect(ok.answers.at(-1)).not.toBe("chat non attiva");
});

test("a queued form post that is dropped ends the form", async () => {
  const { api, sends } = fakeApi(undefined, () => true);
  const ob = testOutbox(api, { groupChatId: GROUP });
  const { f, hello } = formsOn(api, ob);
  const s = hello();
  f.openNative(s, "tu1", QS);
  await flush();
  expect(sends).toHaveLength(0);
  expect(f.hasNative(7, "tu1")).toBe(false); // «domande annullate»: no press, Claude is not told
});

test("settled(seq): live item, remembered mid, unknown", async () => {
  const { api } = fakeApi();
  const ob = testOutbox(api, { groupChatId: GROUP });
  const { seq } = ob.put({
    pid: 1,
    thread: 5,
    kind: "form",
    op: { m: "send", text: "a" },
  });
  const r = await ob.settled(seq);
  expect(r).toEqual({ ok: true, mid: 101 });
  expect(await ob.settled(seq)).toEqual(r);
  expect(await ob.settled(9999)).toMatchObject({ ok: false, why: "gone" });
});

test("settled(seq, owner): a foreign pid or kind on a live form item resolves gone", async () => {
  const { api } = fakeApi();
  const ob = testOutbox(api, { groupChatId: GROUP });
  const { seq } = ob.put({
    pid: 1,
    thread: 5,
    kind: "form",
    op: { m: "send", text: "a" },
  });
  const gone = { ok: false, why: "gone" };
  expect(await ob.settled(seq, { pid: 2, kind: "form" })).toMatchObject(gone);
  expect(await ob.settled(seq, { pid: 1, kind: "perm" })).toMatchObject(gone);
});

// --- restart and end-of-form cases of queued posts ---
const QS2 = [
  QS[0] as (typeof QS)[0],
  { ...(QS[0] as (typeof QS)[0]), question: "q2" },
];
const hang = () => new Promise<void>(() => {});
const mkOb = (api: unknown, dir: string) =>
  createOutbox({
    dir,
    api: api as never,
    queue: {
      push: (fn: () => Promise<unknown>) => fn(),
    } as unknown as PacedQueue,
    groupChatId: GROUP,
    onGone: async () => null,
    stopWaitMs: 10,
  });
const dirs = () => ({
  dir: join(tmpDir("bo-"), "outbox"),
  file: join(tmpDir("bf-"), "forms.json"),
});
const saved = (file: string) => JSON.parse(readFileSync(file, "utf8")).forms[0];
const until = async (c: () => boolean) => {
  for (let i = 0; i < 200 && !c(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(c()).toBe(true);
};
// boot 1 with a send that never answers, the form opened; the router "dies"
async function crashed(qs = QS, gate: () => Promise<void> | undefined = hang) {
  const { dir, file } = dirs();
  const a = fakeApi(gate);
  const ob = mkOb(a.api, dir);
  ob.start();
  const b = formsOn(a.api, ob as never, file);
  const s = b.hello();
  b.f.openNative(s, "tu1", qs);
  await flush();
  return { dir, file, a, ob, b, s };
}
async function die(c: {
  b: { f: { stop(): void } };
  ob: { stop(): Promise<void> };
}) {
  c.b.f.stop();
  await c.ob.stop();
}

test("a queued first post is saved with the placeholder mid for the old reader", async () => {
  const c = await crashed();
  const f = saved(c.file);
  expect(f.mid).toBe(2147483647);
  expect(f.qs[0].seq).toBeGreaterThan(0);
  expect(f.qs[0].mid).toBeUndefined();
  await die(c);
});

test("question_end with the post in flight, then a crash: the replayed question is closed, not left live", async () => {
  const c = await crashed();
  c.b.f.closeNative("tu1", { answers: { q: "x" } }, 7);
  await flush();
  await die(c);
  const ok = fakeApi();
  const edits: { mid: number; kb: unknown }[] = [];
  (ok.api as any).editMessageText = async (
    _c: number,
    mid: number,
    _t: string,
    o: { reply_markup?: unknown },
  ) => void edits.push({ mid, kb: o.reply_markup });
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  formsOn(ok.api, ob2, c.file).hello();
  await flush();
  expect(ok.sends).toHaveLength(1);
  expect(edits).toEqual([{ mid: ok.sends[0]?.mid as number, kb: undefined }]);
});

test("restart, then question_end before the replayed post lands: it lands and is closed", async () => {
  const c = await crashed();
  await die(c);
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  const ok = fakeApi(() => g);
  const edits: number[] = [];
  (ok.api as any).editMessageText = async (_c: number, mid: number) =>
    void edits.push(mid);
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file);
  b2.hello();
  await flush();
  b2.f.closeNative("tu1", { answers: { q: "x" } }, 7);
  open();
  await flush();
  expect(edits).toEqual([ok.sends[0]?.mid as number]);
  expect(saved(c.file)).toBeUndefined(); // no form left in forms.json
});

test("a form dropped at load (its chat is gone) closes its replayed queued post", async () => {
  const c = await crashed();
  await die(c);
  const ok = fakeApi();
  const edits: number[] = [];
  (ok.api as any).editMessageText = async (_c: number, mid: number) =>
    void edits.push(mid);
  const ob2 = mkOb(ok.api, c.dir); // started after the forms are loaded, as the router does
  const f = createForms(
    {
      api: ok.api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        size: 0,
      } as never,
      groupChatId: GROUP,
      outbox: ob2,
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: () => false,
      touch() {},
      sendInTopic: (_s, send) => send(5),
      file: c.file,
      isAlive: () => false,
    },
  );
  ob2.start();
  await flush();
  f.stop();
  await ob2.stop();
  // the replayed post may already be at Telegram: it is not dropped, a ref edit closes it where it lands
  expect(ok.sends).toHaveLength(1);
  expect(edits).toEqual([ok.sends[0]?.mid as number]);
});

test("a restart with a move copy queued: the copy replaces the old message, the old one is deleted", async () => {
  const { dir, file } = dirs();
  let stuck = false;
  const a = fakeApi(() => (stuck ? hang() : undefined));
  const ob = mkOb(a.api, dir);
  ob.start();
  const b = formsOn(a.api, ob as never, file, true);
  const s = b.hello();
  b.f.openNative(s, "tu1", QS);
  await flush();
  const first = a.sends[0]?.mid as number;
  stuck = true;
  ob.put({
    pid: 7,
    thread: 5,
    kind: "final",
    op: { m: "send", text: "mirror" },
  });
  await flush();
  b.f.posted(5); // the form wants to move below the mirror post
  await until(() => saved(file).qs[0].seq !== undefined);
  expect(saved(file).qs[0].mid).toBe(first);
  await die({ b, ob });
  const ok = fakeApi();
  const dels: number[] = [];
  (ok.api as any).deleteMessage = async (_c: number, m: number) =>
    void dels.push(m);
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir });
  const b2 = formsOn(ok.api, ob2, file);
  const s2 = b2.hello();
  await until(() => dels.length === 1);
  const copy = ok.sends.find((x) => x.kb)?.mid as number;
  expect(dels).toEqual([first]);
  expect(b2.f.openMids(s2)[0]?.mid).toBe(copy);
  expect(saved(file).qs[0].seq).toBeUndefined();
});

test("q0 lands and is saved at once: a restart while q1 is queued does not post q0 again", async () => {
  let n = 0;
  const c = await crashed(QS2, () => (n++ === 0 ? undefined : hang()));
  expect(saved(c.file).qs[0].mid).toBe(c.a.sends[0]?.mid);
  expect(saved(c.file).qs[1].seq).toBeGreaterThan(0);
  await die(c);
  const ok = fakeApi();
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file);
  const s = b2.hello();
  await flush();
  expect(ok.sends.map((x) => x.text.includes("q2"))).toEqual([true]);
  expect(b2.f.openMids(s)[0]?.n).toBe(2);
});

test("a rejected post of q1 clears its saved seq and is retried", async () => {
  let n = 0;
  const { dir, file } = dirs();
  const a = fakeApi(undefined, () => ++n === 2);
  const ob = testOutbox(a.api, { groupChatId: GROUP, dir });
  const b = formsOn(a.api, ob, file, true);
  b.f.openNative(b.hello(), "tu1", QS2);
  await until(() => saved(file).qs[1].mid !== undefined); // q1 on the retry
  expect(JSON.stringify(saved(file))).not.toContain('"seq"');
  expect(a.sends.map((x) => x.text.includes("q2")).at(-1)).toBe(true);
});

test("restart: a replayed post that was rejected ends the form", async () => {
  const c = await crashed();
  await die(c);
  const ok = fakeApi(undefined, () => true);
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file);
  b2.hello();
  await flush();
  expect(b2.f.hasNative(7, "tu1")).toBe(false);
  expect(saved(c.file)).toBeUndefined();
});

test("restart: the landing is saved, and a still unposted question is posted after it", async () => {
  const c = await crashed(QS2); // q0 queued, q1 not posted yet
  await die(c);
  const ok = fakeApi();
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file, true);
  b2.hello();
  await until(() => saved(c.file).qs[1].mid !== undefined);
  expect(saved(c.file).qs[0].mid).toBeDefined();
  expect(saved(c.file).qs[0].seq).toBeUndefined();
});

test("restart: a post arriving while the first is still queued does not post it twice; no mid before it lands", async () => {
  const c = await crashed();
  await die(c);
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  const ok = fakeApi(() => g);
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file, true);
  const s = b2.hello();
  b2.f.posted(5);
  await new Promise((r) => setTimeout(r, 30));
  expect(b2.f.openMids(s)).toEqual([]); // not the placeholder, not a v1 message
  open();
  await until(() => b2.f.openMids(s).length === 1);
  await new Promise((r) => setTimeout(r, 30));
  expect(ok.sends.filter((x) => x.kb)).toHaveLength(1);
});

test("a seq of a lost journal does not adopt a foreign item", async () => {
  const c = await crashed();
  await die(c);
  const ok = fakeApi();
  const ob2 = testOutbox(ok.api, {
    groupChatId: GROUP,
    dir: join(tmpDir("bo2-"), "outbox"),
  });
  ob2.put({
    pid: 9,
    thread: 77,
    kind: "final",
    op: { m: "send", text: "unrelated" },
  });
  const b2 = formsOn(ok.api, ob2, c.file);
  const s = b2.hello();
  await flush();
  expect(b2.f.hasNative(7, "tu1")).toBe(false);
  expect(b2.f.openMids(s)).toEqual([]);
});

test("cancel(seq): drops a queued item no call has started, not one in flight", async () => {
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  const { api, sends } = fakeApi(() => g);
  const ob = testOutbox(api, { groupChatId: GROUP });
  const a = ob.put({
    pid: 1,
    thread: 5,
    kind: "form",
    op: { m: "send", text: "a" },
  });
  const b = ob.put({
    pid: 1,
    thread: 5,
    kind: "form",
    op: { m: "send", text: "b" },
  });
  await flush();
  expect(ob.cancel(a.seq, 1)).toBe(false);
  expect(ob.cancel(b.seq, 1)).toBe(true);
  expect(await b.done).toMatchObject({ ok: false, why: "dropped" });
  open();
  await a.done;
  expect(sends.map((x) => x.text)).toEqual(["a"]);
  expect(ob.cancel(a.seq, 1)).toBe(false);
});

test("cancel(seq): a wrong pid or a non-form item is refused and left untouched", async () => {
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  let n = 0;
  const { api, sends } = fakeApi(() => (n++ === 0 ? g : undefined));
  const ob = testOutbox(api, { groupChatId: GROUP });
  ob.put({ pid: 1, thread: 5, kind: "form", op: { m: "send", text: "a" } });
  const f = ob.put({
    pid: 1,
    thread: 5,
    kind: "form",
    op: { m: "send", text: "f" },
  });
  const m = ob.put({
    pid: 1,
    thread: 5,
    kind: "final",
    op: { m: "send", text: "m" },
  });
  await flush();
  expect(ob.cancel(f.seq, 2)).toBe(false);
  expect(ob.cancel(m.seq, 1)).toBe(false);
  open();
  await m.done;
  expect(sends.map((x) => x.text)).toEqual(["a", "f", "m"]);
});

test("restart with a replayed queued form post, then question_end: the landed message is closed (cancel refuses a replayed item)", async () => {
  const dir = join(tmpDir("fo-"), "outbox");
  const file = join(tmpDir("ff-"), "forms.json");
  const c = { dir, file } as { dir: string; file: string };
  // boot 1: a mirror post in flight blocks the topic, the form post queues behind it
  const a = fakeApi(hang);
  const ob = mkOb(a.api, dir);
  ob.start();
  ob.put({ pid: 7, thread: 5, kind: "final", op: { m: "send", text: "m" } });
  const b = formsOn(a.api, ob as never, file);
  b.f.openNative(b.hello(), "tu1", QS);
  await flush();
  await die({ b, ob });
  // boot 2: the same blocker is replayed first and hangs; the form post is replayed behind it
  let open!: () => void;
  const g = new Promise<void>((r) => (open = r));
  const ok = fakeApi(() => g);
  const edits: { mid: number; text: string; kb: unknown }[] = [];
  (ok.api as any).editMessageText = async (
    _c: number,
    mid: number,
    text: string,
    o?: { reply_markup?: unknown },
  ) => void edits.push({ mid, text, kb: o?.reply_markup });
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir: c.dir });
  const b2 = formsOn(ok.api, ob2, c.file);
  b2.hello();
  await flush();
  b2.f.closeNative("tu1", { answers: { q: "x" } }, 7);
  open();
  await flush();
  const formSend = ok.sends.find((x) => x.kb);
  expect(formSend).toBeDefined();
  const e = edits.find((x) => x.mid === formSend?.mid);
  expect(e).toBeDefined();
  expect(e?.kb).toBeUndefined();
});

test("multi-question move: q0's copy landed, q1's copy queued, restart: one live message per question, old ones deleted", async () => {
  const { dir, file } = dirs();
  let n = 0;
  const a = fakeApi(() => (n++ === 4 ? hang() : undefined)); // q0, q1, mirror, copy q0 land; copy q1 hangs
  const ob = mkOb(a.api, dir);
  ob.start();
  const b = formsOn(a.api, ob as never, file, true);
  const s = b.hello();
  b.f.openNative(s, "tu1", QS2);
  await flush();
  const olds = a.sends.map((x) => x.mid);
  ob.put({
    pid: 7,
    thread: 5,
    kind: "final",
    op: { m: "send", text: "mirror" },
  });
  await flush();
  b.f.posted(5);
  await until(() => saved(file).qs[1].seq !== undefined);
  const copy0 = a.sends.at(-1)?.mid as number;
  expect(saved(file).qs[0].copy).toBe(copy0);
  await die({ b, ob });
  const ok = fakeApi();
  const dels: number[] = [];
  (ok.api as any).deleteMessage = async (_c: number, m: number) =>
    void dels.push(m);
  const ob2 = testOutbox(ok.api, { groupChatId: GROUP, dir });
  const b2 = formsOn(ok.api, ob2, file);
  const s2 = b2.hello();
  await until(() => dels.length === 2);
  const copy1 = ok.sends.find((x) => x.kb)?.mid as number;
  expect([...dels].sort()).toEqual([...olds].sort());
  expect(b2.f.openMids(s2)[0]?.mid).toBe(copy0);
  expect(saved(file).qs.map((q: { mid: number }) => q.mid)).toEqual([
    copy0,
    copy1,
  ]);
  expect(saved(file).qs[0].copy).toBeUndefined();
});
