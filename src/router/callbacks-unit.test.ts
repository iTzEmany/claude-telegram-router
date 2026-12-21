import { afterEach, expect, test } from "bun:test";
import { GrammyError } from "grammy";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { data } from "./buttons.ts";
import { createCallbacks } from "./callbacks.ts";
import { createDigest } from "./digest.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

// Direct tests of the stores with a stub Bot API: caps and malformed input.
function setup(
  caps: { perms?: number; answered?: number; renderMs?: number },
  failEdit?: () => unknown,
) {
  const edits: unknown[][] = [];
  const answers: (string | undefined)[] = [];
  const sentToPlugin: unknown[] = [];
  const touched: Session[] = [];
  const acts: [number, string][] = [];
  // same pid as `s`, a new Session without a connection: a reused pid after the chat ended
  const ended = { claudePid: 1, threadId: 7, conn: null } as unknown as Session;
  let mid = 100;
  const api = {
    sendMessage: async () => ({ message_id: ++mid }),
    answerCallbackQuery: async (_: string, o?: { text?: string }) => {
      answers.push(o?.text);
    },
    editMessageText: async (...a: unknown[]) => {
      const e = failEdit?.();
      if (e) throw e;
      edits.push(a);
    },
    editMessageReplyMarkup: async () => true,
  };
  const s = {
    claudePid: 1,
    threadId: 7,
    conn: { send: (m: unknown) => sentToPlugin.push(m) },
  } as unknown as Session;
  const cb = createCallbacks(
    {
      api: api as never,
      queue: { push: (f: () => Promise<unknown>) => f() } as never,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      allowFrom: new Set(["42"]),
      isLive: (x: Session) => x.conn !== null, // registered stays true in the grace (isRegistered defaults to isLive: set below)
      isRegistered: () => true,
      touch: (x: Session) => touched.push(x),
      caps,
      pc: { render: async () => ({ html: "<b>PC</b>" }) },
      quick: {
        peek: () => undefined,
        diff: async () => {},
        capStop: (n: string) => (n === "1" ? s : n === "2" ? ended : undefined),
        act: (x: Session, a: string) => void acts.push([x.claudePid, a]),
      },
    },
  );
  const tap = (messageId: number, d: string, from = 42) =>
    cb.onCallback({
      id: "q",
      from: { id: from },
      message: { message_id: messageId, chat: { id: -1 } },
      data: d,
    } as never);
  const req = (id: string, tool = "t") =>
    cb.permissionRequest(s, {
      type: "permission_request",
      request_id: id,
      tool_name: tool,
      description: "d",
      input_preview: "{}",
    });
  return { cb, s, tap, req, edits, answers, sentToPlugin, touched, acts };
}

test("pending permissions are bounded: oldest evicted, newest kept", async () => {
  const t = setup({ perms: 3 });
  for (const id of ["r1", "r2", "r3", "r4", "r5"]) await t.req(id);
  await t.tap(101, "p:a:1"); // evicted: expired (R-88), not «non attiva»
  expect(t.answers.at(-1)).toBe("richiesta scaduta");
  expect(t.sentToPlugin).toHaveLength(0);
  await t.tap(105, "p:a:5");
  expect(t.sentToPlugin).toEqual([
    { type: "permission", request_id: "r5", behavior: "allow" },
  ]);
});

test("answered seqs are bounded", async () => {
  const t = setup({ answered: 3 });
  for (const id of ["r1", "r2", "r3", "r4", "r5"]) await t.req(id);
  for (let i = 1; i <= 5; i++) await t.tap(100 + i, `p:a:${i}`);
  expect(t.sentToPlugin).toHaveLength(5);
  await t.tap(105, "p:a:5");
  expect(t.answers.at(-1)).toBe("già risposto");
  await t.tap(101, "p:a:1"); // forgotten: not «già risposto» any more
  expect(t.answers.at(-1)).toBe("richiesta scaduta");
  expect(t.sentToPlugin).toHaveLength(5);
});

test("malformed seq or index never reaches a handler", async () => {
  const t = setup({});
  await t.req("r1");
  for (const bad of [
    "p:a:1e0",
    "p:a:0x1",
    "p:a: 1",
    "p:a:",
    "p:a:-1",
    "p:a:01x",
  ])
    await t.tap(101, bad);
  expect(t.sentToPlugin).toHaveLength(0);
  expect(t.answers.every((a) => a === undefined)).toBe(true);
});

test("callback data over 64 bytes throws", () => {
  expect(() => data("x".repeat(65))).toThrow();
  expect(data("x".repeat(64))).toHaveLength(64);
});

test("pc:r edits the tapped message with a fresh render and the same button; a non-owner is ignored", async () => {
  const t = setup({});
  await t.tap(55, "pc:r", 99);
  await Bun.sleep(10);
  expect(t.edits).toEqual([]);
  const before = t.answers.length;
  await t.tap(55, "pc:r");
  await Bun.sleep(10);
  expect(t.answers.length).toBe(before + 1); // the tap is answered (no spinner)
  expect(t.edits).toHaveLength(1);
  expect(t.edits[0]?.slice(0, 3)).toEqual([-1, 55, "<b>PC</b>"]);
  expect(JSON.stringify(t.edits[0]?.[3])).toContain("pc:r");
});

const kb = (e: unknown[] | undefined) =>
  JSON.stringify((e?.[3] as { reply_markup?: unknown } | undefined) ?? "");
const lastEditOf = (t: ReturnType<typeof setup>, mid: number) =>
  t.edits.filter((e) => e[1] === mid).at(-1);

test("R-89: conn null keeps the request pending, nothing sent; after reconnect the tap delivers", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  const conn = t.s.conn;
  t.s.conn = null;
  await t.tap(101, "p:a:1");
  expect(t.answers.at(-1)).toBe("chat non connessa: riprova tra poco");
  expect(t.sentToPlugin).toHaveLength(0);
  expect(t.cb.pendingFor(t.s)).toHaveLength(1);
  t.s.conn = conn;
  await t.tap(101, "p:a:1");
  expect(t.sentToPlugin).toEqual([
    { type: "permission", request_id: "r1", behavior: "allow" },
  ]);
});

test("R-88: a seq this run never issued answers «richiesta scaduta»", async () => {
  const t = setup({});
  await t.tap(101, "p:a:77");
  expect(t.answers.at(-1)).toBe("richiesta scaduta");
  expect(t.sentToPlugin).toHaveLength(0);
});

test("R-87: drop edits pending messages to «chat chiusa» without buttons", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  t.cb.drop(t.s);
  await Bun.sleep(10);
  expect(String(lastEditOf(t, 101)?.[2])).toStartWith("🔒 <b>Chat chiusa</b>");
  expect(kb(lastEditOf(t, 101))).not.toContain("reply_markup");
});

test("R-85: 3 pending put «Consenti tutti (3)» on the newest only; one pending has the usual buttons", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  await Bun.sleep(10);
  expect(t.edits).toHaveLength(0); // one pending: nothing to render
  await t.req("r2", "Edit");
  await t.req("r3");
  await Bun.sleep(20);
  const newest = lastEditOf(t, 103);
  expect(String(newest?.[2])).toContain("in attesa: t ×2, Edit");
  expect(kb(newest)).toContain("Consenti tutti (3)");
  expect(kb(newest)).toContain("p:A:3");
  expect(kb(lastEditOf(t, 102))).not.toContain("tutti");
  expect(t.cb.pendingFor(t.s).map((p) => p.seq)).toEqual([1, 2, 3]);
});

test("R-85: «tutti» answers exactly the snapshot; a later request keeps its own buttons", async () => {
  const t = setup({ renderMs: 0 });
  for (const id of ["r1", "r2", "r3"]) await t.req(id);
  await t.tap(103, "p:A:3");
  await t.req("r4"); // arrives after the tap
  await Bun.sleep(20);
  expect(
    t.sentToPlugin.map((m) => (m as { request_id: string }).request_id),
  ).toEqual(["r1", "r2", "r3"]);
  expect(String(lastEditOf(t, 101)?.[2])).toStartWith(
    "✅ <b>Consentito</b> (tutti) · <code>t</code>\n",
  );
  expect(t.cb.pendingFor(t.s).map((p) => p.seq)).toEqual([4]);
  expect(lastEditOf(t, 104)).toBeUndefined(); // still its own single buttons
});

test("R-85: a request arriving between render and tap is not answered by the older row", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  await t.req("r2");
  await Bun.sleep(20); // row (2) on message 102
  await t.req("r3");
  await t.tap(102, "p:A:2");
  expect(t.sentToPlugin).toHaveLength(2);
  await Bun.sleep(20);
  expect(t.cb.pendingFor(t.s).map((p) => p.seq)).toEqual([3]);
});

test("R-85: Nega tutti denies exactly the snapshot", async () => {
  const t = setup({ renderMs: 0 });
  for (const id of ["r1", "r2"]) await t.req(id);
  await t.tap(102, "p:D:2");
  expect(t.sentToPlugin).toEqual([
    { type: "permission", request_id: "r1", behavior: "deny" },
    { type: "permission", request_id: "r2", behavior: "deny" },
  ]);
  expect(t.answers.at(-1)).toBe("❌ Negato (tutti)");
});

test("R-85: a stranger's «tutti» tap is ignored; conn null keeps all pending", async () => {
  const t = setup({ renderMs: 0 });
  for (const id of ["r1", "r2"]) await t.req(id);
  await t.tap(102, "p:A:2", 99);
  expect(t.sentToPlugin).toHaveLength(0);
  const conn = t.s.conn;
  t.s.conn = null;
  await t.tap(102, "p:A:2");
  expect(t.answers.at(-1)).toBe("chat non connessa: riprova tra poco");
  t.s.conn = conn;
  expect(t.cb.pendingFor(t.s)).toHaveLength(2);
});

test("markAnsweredInTerminal closes that message and re-renders the row", async () => {
  const t = setup({ renderMs: 0 });
  for (const id of ["r1", "r2", "r3"]) await t.req(id);
  await Bun.sleep(20);
  t.cb.markAnsweredInTerminal(t.s, 2);
  await Bun.sleep(20);
  expect(String(lastEditOf(t, 102)?.[2])).toStartWith(
    "⌨️ <b>Risposto nel terminale</b>",
  );
  expect(kb(lastEditOf(t, 103))).toContain("Consenti tutti (2)");
  t.cb.markAnsweredInTerminal(t.s, 3);
  await Bun.sleep(20);
  expect(kb(lastEditOf(t, 101))).not.toContain("tutti"); // one left: usual buttons
  expect(t.cb.pendingFor(t.s).map((p) => p.seq)).toEqual([1]);
  await t.tap(102, "p:a:2");
  expect(t.answers.at(-1)).toBe("già risposto");
});

test("a 429 on the row edit backs off, then retries", async () => {
  let fail = 1;
  const t = setup(
    { renderMs: 0 },
    () =>
      fail-- > 0 &&
      new GrammyError(
        "429",
        {
          ok: false,
          error_code: 429,
          description: "x",
          parameters: { retry_after: 1 },
        },
        "editMessageText",
        {},
      ),
  );
  await t.req("r1");
  await t.req("r2");
  await Bun.sleep(100);
  expect(t.edits).toHaveLength(0); // backing off, no storm
  await Bun.sleep(1100);
  expect(kb(lastEditOf(t, 102))).toContain("tutti");
});

const other = (t: ReturnType<typeof setup>) => {
  const sent: unknown[] = [];
  const s2 = {
    claudePid: 2,
    threadId: 8,
    conn: { send: (m: unknown) => sent.push(m) },
  } as unknown as Session;
  const req = (id: string) =>
    t.cb.permissionRequest(s2, {
      type: "permission_request",
      request_id: id,
      tool_name: "t",
      description: "d",
      input_preview: "{}",
    });
  return { s2, sent, req };
};

test("«tutti» of one session never answers another session's requests", async () => {
  const t = setup({ renderMs: 0 });
  const o = other(t);
  await t.req("a1"); // seq 1, mid 101
  await o.req("b2"); // seq 2
  await t.req("a3"); // seq 3, mid 103
  await Bun.sleep(20);
  await t.tap(103, "p:A:3");
  expect(
    t.sentToPlugin.map((m) => (m as { request_id: string }).request_id),
  ).toEqual(["a1", "a3"]);
  expect(o.sent).toHaveLength(0);
  expect(t.cb.pendingFor(o.s2).map((p) => p.seq)).toEqual([2]);
});

test("double tap on «tutti»: one set of verdicts, the second is «già risposto»", async () => {
  const t = setup({ renderMs: 0 });
  for (const id of ["r1", "r2"]) await t.req(id);
  await Bun.sleep(20);
  await Promise.all([t.tap(102, "p:A:2"), t.tap(102, "p:A:2")]);
  expect(t.sentToPlugin).toHaveLength(2);
  expect(t.answers).toContain("già risposto");
});

test("terminal marks act only on the session's own requests; cancelled marks send no verdict", async () => {
  const t = setup({ renderMs: 0 });
  const o = other(t);
  await t.req("a1");
  await o.req("b2");
  await t.req("a3");
  t.cb.markAnsweredInTerminal(o.s2, 1); // seq 1 is not session 2's
  expect(t.cb.pendingFor(t.s).map((p) => p.seq)).toEqual([1, 3]);
  t.cb.markCancelledInTerminal(t.s, [3]);
  await Bun.sleep(20);
  expect(String(lastEditOf(t, 103)?.[2])).toStartWith(
    "⌨️ <b>Annullata nel terminale</b>",
  );
  t.cb.markAnsweredInTerminal(t.s, 1);
  expect(t.cb.pendingFor(t.s)).toEqual([]);
  expect(t.cb.pendingFor(o.s2)).toHaveLength(1);
  expect(t.sentToPlugin).toHaveLength(0);
  expect(o.sent).toHaveLength(0);
});

test("R-88: a seq of an ended chat says «chat non attiva», an unknown one «richiesta scaduta» even below the counter", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  await t.req("r2");
  t.cb.drop(t.s);
  await t.tap(101, "p:a:1");
  expect(t.answers.at(-1)).toBe("chat non attiva");
  await t.tap(101, "p:a:2"); // mid does not belong to seq 2, unknown mid: still the closed seq 2
  await t.tap(150, "p:a:99");
  expect(t.answers.at(-1)).toBe("richiesta scaduta");
});

test("R-88: an old button whose seq a later run reused (other message id) says «richiesta scaduta»", async () => {
  const t = setup({ renderMs: 0 });
  await t.req("r1");
  await t.tap(555, "p:a:1"); // seq 1 is pending, but under message 101
  expect(t.answers.at(-1)).toBe("richiesta scaduta");
  expect(t.sentToPlugin).toHaveLength(0);
  expect(t.cb.pendingFor(t.s)).toHaveLength(1);
});

test("the «in attesa» line is capped: many long tool names still render", async () => {
  const t = setup({ renderMs: 0 });
  for (let i = 0; i < 3; i++) await t.req(`r${i}`, `T${i}`.repeat(600));
  await Bun.sleep(30);
  expect(String(lastEditOf(t, 103)?.[2]).length).toBeLessThanOrEqual(4096);
  expect(kb(lastEditOf(t, 103))).toContain("Consenti tutti (3)");
});

test("q: taps act like /silenzio behind the owner gate and edit the message", async () => {
  const applied: string[] = [];
  const edits: unknown[][] = [];
  const api = {
    answerCallbackQuery: async () => true,
    editMessageText: async (...a: unknown[]) => void edits.push(a),
    editMessageReplyMarkup: async () => true,
  };
  const cb = createCallbacks(
    {
      api: api as never,
      queue: { push: (f: () => Promise<unknown>) => f() } as never,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      allowFrom: new Set(["42"]),
      isLive: () => true,
      touch: () => {},
      quiet: {
        apply: async (arg) => {
          applied.push(arg);
          return arg === "off" ? undefined : `ok ${arg}`;
        },
      },
    },
  );
  const tap = (id: number, d: string) =>
    cb.onCallback({
      id: "q",
      from: { id },
      message: { message_id: 9, chat: { id: -1 } },
      data: d,
    } as never);
  await tap(7, "q:1h"); // not the owner
  expect(applied).toEqual([]);
  await tap(42, "q:1h");
  await tap(42, "q:off");
  expect(applied).toEqual(["1h", "off"]);
  expect(edits.map((e) => e[2])).toEqual([
    "ok 1h",
    "🔔 <b>Silenzio finito</b>",
  ]);
});

test("cs:<nonce>: stops exactly its live session; everything else says «chat chiusa» or is ignored", async () => {
  const t = setup({});
  await t.tap(5, "cs:1");
  expect(t.acts).toEqual([[1, "s"]]);
  for (const bad of ["cs:99", "cs:1x", "cs:", "cs:1:2", "cs:2"]) {
    await t.tap(5, bad); // unknown, malformed, extra part, reused pid with a new Session
    expect(t.answers.at(-1)).toBe(bad === "cs:1:2" ? undefined : "chat chiusa");
  }
  await t.cb.onCallback({
    id: "q",
    from: { id: 42 },
    message: { message_id: 5, chat: { id: -2 } }, // another group
    data: "cs:1",
  } as never);
  await t.tap(5, "cs:1", 7); // not the owner
  (t.s as { conn: unknown }).conn = null; // the session ended
  await t.tap(5, "cs:1");
  expect(t.answers.at(-1)).toBe("chat chiusa");
  expect(t.acts).toHaveLength(1);
});
