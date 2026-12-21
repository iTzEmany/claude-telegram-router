import { afterEach, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { createCallbacks } from "./callbacks.ts";
import { createDigest } from "./digest.ts";
import { createOutbox } from "./outbox.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
};
type Call = { m: string; text?: string; o?: Record<string, unknown> };
function fakeApi() {
  const calls: Call[] = [];
  let mid = 100;
  const gates: (() => void)[] = [];
  let hold = false;
  let failEdits = false;
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      o?: Record<string, unknown>,
    ) => {
      calls.push({ m: "send", text, o });
      if (hold)
        await new Promise<void>((r) => {
          gates.push(r);
        });
      return { message_id: ++mid };
    },
    editMessageText: async (
      _c: number,
      id: number,
      text: string,
      o?: Record<string, unknown>,
    ) => {
      if (failEdits) throw new Error("network");
      calls.push({ m: `edit${id}`, text, o });
      return true;
    },
    editMessageReplyMarkup: async () => {
      calls.push({ m: "markup" });
      return true;
    },
    answerCallbackQuery: async (_id: string, o?: { text?: string }) => {
      calls.push({ m: "answer", text: o?.text });
      return true;
    },
  };
  return {
    api,
    calls,
    hold: (v: boolean) => (hold = v),
    failEdits: (v: boolean) => (failEdits = v),
    release: () => gates.shift()?.(),
  };
}
const session = (pid = 1, thread = 7) => {
  const verdicts: unknown[] = [];
  const s = {
    claudePid: pid,
    threadId: thread,
    conn: { send: (m: unknown) => verdicts.push(m) },
  } as unknown as Session;
  return { s, verdicts };
};
function setup(
  f: ReturnType<typeof fakeApi>,
  o: {
    stateDir?: string;
    dialogShows?: (s: Session, n: string[]) => Promise<boolean>;
    each?: (s: Session, sets: string[][]) => Promise<boolean[]>;
    isLive?: (s: Session) => boolean;
    now?: () => number;
    holdMs?: number;
  } = {},
) {
  const outbox = testOutbox(f.api, { groupChatId: -1 });
  const rung: boolean[] = [];
  const cb = createCallbacks(
    {
      api: f.api as never,
      queue: { push: (fn: () => Promise<unknown>) => fn() } as never,
      groupChatId: -1,
      outbox,
      ...(o.stateDir ? { stateDir: o.stateDir } : {}),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      allowFrom: new Set(["42"]),
      isLive: o.isLive ?? (() => true),
      touch() {},
      caps: {
        renderMs: 0,
        holdMs: o.holdMs ?? 1e9,
        ...(o.now ? { now: o.now } : {}),
      },
      ...(o.each
        ? { dialogShows: o.each }
        : o.dialogShows
          ? {
              dialogShows: (s: Session, sets: string[][]) =>
                Promise.all(sets.map((n) => o.dialogShows?.(s, n) ?? false)),
            }
          : {}),
    },
  );
  const tap = (mid: number, data: string) =>
    cb.onCallback({
      id: "q",
      from: { id: 42 },
      message: { message_id: mid, chat: { id: -1 } },
      data,
    } as never);
  const req = async (
    s: Session,
    id: string,
    resent?: boolean,
    description = "run it",
    command = `cmd-${id}`,
  ) => {
    await cb.permissionRequest(s, {
      type: "permission_request",
      request_id: id,
      tool_name: "Bash",
      description,
      input_preview: JSON.stringify({ command }),
      ...(resent ? { resent } : {}),
    });
    if (resent) await flush(); // the re-send is posted by the background recheck
  };
  return { cb, tap, req, outbox, rung };
}

test("a request is posted ahead of the topic's queued backlog, ringing", async () => {
  const f = fakeApi();
  const t = setup(f);
  const { s } = session();
  f.hold(true);
  const put = (text: string) =>
    t.outbox.put({
      pid: 1,
      thread: 7,
      kind: "final",
      op: { m: "send", text },
    });
  put("first"); // in flight, blocked
  put("backlog-1");
  put("backlog-2");
  await flush();
  void t.req(s, "r1");
  await flush();
  f.hold(false);
  f.release();
  await flush();
  const texts = f.calls.filter((c) => c.m === "send").map((c) => c.text);
  expect(texts[0]).toBe("first");
  expect(texts[1]).toStartWith("🔐 <b>Permesso</b>"); // jumped the backlog
  expect(texts.slice(2)).toEqual(["backlog-1", "backlog-2"]);
  expect(f.calls[1]?.o).toMatchObject({ disable_notification: false });
});

test("verdict, «tutti» row and closing edits go through the outbox, in order, with the same buttons", async () => {
  const f = fakeApi();
  const t = setup(f);
  const { s, verdicts } = session();
  await t.req(s, "a");
  await t.req(s, "b");
  await flush();
  const rowEdits = f.calls.filter((c) => c.m === "edit102");
  expect(JSON.stringify(rowEdits.at(-1)?.o)).toContain("Consenti tutti (2)");
  await t.tap(102, "p:A:2");
  await flush();
  expect(verdicts).toEqual([
    { type: "permission", request_id: "a", behavior: "allow" },
    { type: "permission", request_id: "b", behavior: "allow" },
  ]);
  expect(
    f.calls.filter((c) => c.text?.startsWith("✅ <b>Consentito</b> (tutti)")),
  ).toHaveLength(2);
});

test("the verdict is on disk in perm-open.json before its closing edit reaches Telegram", async () => {
  const f = fakeApi();
  const stateDir = tmpDir("po-");
  const t = setup(f, { stateDir });
  const { s } = session();
  await t.req(s, "a");
  await flush();
  const seen: string[] = [];
  const real = f.api.editMessageText;
  f.api.editMessageText = async (c, id, text, o) => {
    if (text.startsWith("✅ <b>Consentito</b>")) {
      seen.push(readFileSync(join(stateDir, "perm-open.json"), "utf8"));
    }
    return real(c, id, text, o);
  };
  await t.tap(101, "p:a:1");
  await flush();
  expect(seen).toHaveLength(1);
  const open = JSON.parse(seen[0] ?? "").open as {
    mid: number;
    html: string;
  }[];
  expect(open.find((e) => e.mid === 101)?.html).toStartWith(
    "✅ <b>Consentito</b>",
  );
});

test("stop after a verdict edit settled leaves perm-open.json without it", async () => {
  const f = fakeApi();
  const stateDir = tmpDir("po-");
  const t = setup(f, { stateDir });
  const { s } = session();
  await t.req(s, "a");
  await flush();
  await t.tap(101, "p:a:1");
  await flush();
  t.cb.stop();
  const open = JSON.parse(
    readFileSync(join(stateDir, "perm-open.json"), "utf8"),
  ).open as { mid: number }[];
  expect(open.some((e) => e.mid === 101)).toBe(false);
});

test("a request already shown or in flight is not posted twice; a re-send with no dialog on the pane is not posted", async () => {
  const f = fakeApi();
  let shows = false;
  const t = setup(f, {
    dialogShows: async (_s, n) => shows && n.includes("cmd-back"),
  });
  const { s } = session();
  await Promise.all([t.req(s, "a"), t.req(s, "a")]);
  await t.req(s, "a", true);
  expect(f.calls.filter((c) => c.m === "send")).toHaveLength(1);
  await t.req(s, "gone", true); // answered in the terminal meanwhile: no dialog
  expect(f.calls.filter((c) => c.m === "send")).toHaveLength(1);
  shows = true;
  await t.req(s, "back", true);
  expect(f.calls.filter((c) => c.m === "send")).toHaveLength(2);
  expect(f.calls.at(-1)?.o).toMatchObject({ disable_notification: false });
});

const ticks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
test("stop: a held re-send is forgotten, the hold timer reads the pane no more", async () => {
  jest.useFakeTimers();
  try {
    const f = fakeApi();
    let reads = 0;
    const t = setup(f, {
      holdMs: 1000,
      each: async (_s, sets) => {
        reads++;
        return sets.map(() => false);
      },
    });
    t.cb.permissionRequest(session().s, {
      type: "permission_request",
      request_id: "h",
      tool_name: "Bash",
      description: "run it",
      input_preview: JSON.stringify({ command: "cmd-h" }),
      resent: true,
    });
    await ticks();
    jest.advanceTimersByTime(3000);
    await ticks();
    const before = reads;
    expect(before).toBeGreaterThan(1); // the timer is running
    t.cb.stop();
    jest.advanceTimersByTime(60_000);
    await ticks();
    expect(reads).toBe(before);
    expect(f.calls.filter((c) => c.m === "send")).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});

test("restart: a message of the earlier run becomes «scaduta» without buttons; a tap on it never approves", async () => {
  const f = fakeApi();
  const stateDir = tmpDir("po-");
  const t = setup(f, { stateDir });
  const a = session();
  await t.req(a.s, "a");
  await flush();
  expect(f.calls.filter((c) => c.text?.includes("Scaduta"))).toHaveLength(0);
  // a new run: new callbacks, new outbox, same state dir
  const f2 = fakeApi();
  const t2 = setup(f2, { stateDir });
  await flush();
  const exp = f2.calls.find((c) => c.m === "edit101");
  expect(exp?.text).toStartWith("⌛ <b>Scaduta</b> · ");
  expect(exp?.o?.reply_markup).toBeUndefined();
  await t2.tap(101, "p:a:1");
  await flush();
  expect(a.verdicts).toEqual([]);
  expect(f2.calls.find((c) => c.m === "answer")?.text).toBe(
    "richiesta scaduta",
  );
  // the list is empty once expired: a third run edits nothing
  const f3 = fakeApi();
  setup(f3, { stateDir });
  await flush();
  expect(f3.calls).toEqual([]);
});

test("restart: a queued permission request is dropped from the journal, never posted", async () => {
  const dir = join(tmpDir("po-"), "outbox");
  const f = fakeApi();
  const mk = () =>
    createOutbox({
      dir,
      api: f.api as never,
      queue: { push: (fn: () => Promise<unknown>) => fn() } as never,
      groupChatId: -1,
      onGone: async () => null,
    });
  const a = mk(); // never started: the item stays queued
  a.put({ pid: 1, thread: 7, kind: "perm", op: { m: "send", text: "perm" } });
  a.put({ pid: 1, thread: 7, kind: "final", op: { m: "send", text: "keep" } });
  await a.stop();
  const b = mk();
  b.start();
  await flush();
  expect(f.calls.filter((c) => c.m === "send").map((c) => c.text)).toEqual([
    "keep",
  ]);
  await b.stop();
});

const sends = (f: ReturnType<typeof fakeApi>) =>
  f.calls.filter((c) => c.m === "send");

test("a request posted in this run is never posted again, answered in the terminal or still pending", async () => {
  const f = fakeApi();
  const t = setup(f, { dialogShows: async () => true });
  const { s } = session();
  await t.req(s, "a");
  await t.req(s, "a", true); // still pending, its dialog on the pane
  expect(sends(f)).toHaveLength(1);
  t.cb.markAnsweredInTerminal(s, 1);
  await flush();
  await t.req(s, "a", true); // closed: another dialog carrying its text is up
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(1);
});

test("a re-sent request with no usable needle is never posted", async () => {
  const f = fakeApi();
  const t = setup(f, { dialogShows: async () => true });
  const { s } = session();
  await t.req(s, "a", true, "", "ls");
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(0);
});

test("a re-sent request whose dialog is not up yet waits, then is posted once it shows; it expires after 30 min", async () => {
  const f = fakeApi();
  let shows = false;
  let clock = 0;
  const t = setup(f, { dialogShows: async () => shows, now: () => clock });
  const { s } = session();
  await t.req(s, "x", true);
  await t.req(s, "old", true);
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(0);
  clock = 31 * 60_000;
  await t.req(s, "y", true); // held at 31 min
  shows = true;
  await t.cb.recheckHeld();
  expect(sends(f).map((c) => c.text)).toHaveLength(1); // x and old expired, y posted
  expect(sends(f)[0]?.text).toContain("cmd-y");
});

test("a waiting re-send is looked at again when a posted request of the chat closes", async () => {
  const f = fakeApi();
  let shows = true;
  const t = setup(f, {
    dialogShows: async (_s, n) => shows && n.includes("cmd-x"),
  });
  const { s } = session();
  await t.req(s, "w");
  shows = false;
  await t.req(s, "x", true);
  expect(sends(f)).toHaveLength(1);
  shows = true;
  await t.tap(101, "p:a:1");
  await flush();
  expect(sends(f)).toHaveLength(2);
  expect(sends(f)[1]?.text).toContain("cmd-x");
});

test("a waiting re-send is dropped with its chat", async () => {
  const f = fakeApi();
  let shows = false;
  const t = setup(f, { dialogShows: async () => shows });
  const { s } = session();
  await t.req(s, "x", true);
  t.cb.drop(s);
  shows = true;
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(0);
});

test("the chat ends or its topic changes while the pane is read: not posted, not kept", async () => {
  for (const change of ["ended", "thread"]) {
    const f = fakeApi();
    const { s } = session();
    let live = true;
    const t = setup(f, {
      isLive: () => live,
      dialogShows: async () => {
        if (change === "ended") live = false;
        else (s as { threadId: number }).threadId = 9;
        return true;
      },
    });
    await t.req(s, "x", true);
    live = true;
    await t.cb.recheckHeld();
    expect(sends(f)).toHaveLength(0);
  }
});

test("a verdict whose edit never landed before a restart is written at the next start, never «scaduta»", async () => {
  const f = fakeApi();
  const stateDir = tmpDir("po-");
  const t = setup(f, { stateDir });
  const a = session();
  await t.req(a.s, "a");
  await flush();
  f.failEdits(true);
  await t.tap(101, "p:a:1");
  await flush();
  expect(a.verdicts).toHaveLength(1);
  await t.outbox.stop();
  const f2 = fakeApi();
  const t2 = setup(f2, { stateDir });
  await flush();
  const e = f2.calls.find((c) => c.m === "edit101");
  expect(e?.text).toStartWith("✅ <b>Consentito</b> · ");
  expect(e?.o?.reply_markup).toBeUndefined();
  await t2.tap(101, "p:a:1"); // a late tap on the old message approves nothing
  expect(a.verdicts).toHaveLength(1);
});

test("an oversized perm-open file expires only the last 200 messages, fast; garbage is tolerated", async () => {
  const stateDir = tmpDir("po-");
  const big = Array.from({ length: 3000 }, (_, i) => ({
    pid: 1,
    thread: 7,
    mid: i + 1,
    html: "x",
  }));
  await Bun.write(join(stateDir, "perm-open.json"), JSON.stringify(big));
  const f = fakeApi();
  const t0 = performance.now();
  setup(f, { stateDir });
  await flush();
  expect(f.calls.filter((c) => c.m.startsWith("edit"))).toHaveLength(200);
  expect(performance.now() - t0).toBeLessThan(5000);
  const dir2 = tmpDir("po-");
  await Bun.write(join(dir2, "perm-open.json"), '{"a":1} not json');
  const g = fakeApi();
  setup(g, { stateDir: dir2 });
  await flush();
  expect(g.calls).toEqual([]);
});

const pane = (shown: () => string) => async (_s: Session, n: string[]) =>
  n.some((x) => shown().includes(x));

test("two parallel re-sends after a restart: X is posted first, Y only after X closed and Y's own dialog shows", async () => {
  const f = fakeApi();
  let up = "cmd-x";
  const t = setup(f, { dialogShows: pane(() => up) });
  const { s } = session();
  await Promise.all([t.req(s, "x", true), t.req(s, "y", true)]);
  await flush();
  expect(sends(f)).toHaveLength(1);
  expect(sends(f)[0]?.text).toContain("cmd-x");
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(1); // X still pending and shown
  up = "cmd-y";
  await t.tap(101, "p:a:1");
  await flush();
  expect(sends(f)).toHaveLength(2);
  expect(sends(f)[1]?.text).toContain("cmd-y");
});

test("a dead re-send sharing a needle with a pending request's dialog is never posted and expires", async () => {
  const f = fakeApi();
  let clock = 0;
  const t = setup(f, {
    dialogShows: pane(() => "run it cmd-x"),
    now: () => clock,
  });
  const { s } = session();
  await t.req(s, "x");
  await t.req(s, "y", true); // same description: needle «run it» is on the pane
  await t.cb.recheckHeld();
  expect(sends(f)).toHaveLength(1);
  clock = 31 * 60_000;
  await t.cb.recheckHeld();
  await t.tap(101, "p:a:1");
  await flush();
  expect(sends(f)).toHaveLength(1);
});

test("a request posted from a re-send is outside «tutti» and approved only by its own tap", async () => {
  const f = fakeApi();
  let up = "";
  const t = setup(f, { dialogShows: pane(() => up) });
  const { s, verdicts } = session();
  await t.req(s, "a");
  await t.req(s, "b");
  up = "cmd-c";
  await t.req(s, "c", true);
  expect(sends(f)).toHaveLength(3);
  await flush();
  const all = f.calls.filter((c) => JSON.stringify(c.o).includes("tutti"));
  expect(JSON.stringify(sends(f)[2]?.o)).not.toContain("tutti");
  expect(JSON.stringify(all.at(-1)?.o)).toContain("Consenti tutti (2)");
  await t.tap(102, "p:A:2");
  await flush();
  expect(verdicts).toEqual([
    { type: "permission", request_id: "a", behavior: "allow" },
    { type: "permission", request_id: "b", behavior: "allow" },
  ]);
  await t.tap(103, "p:a:3");
  expect(verdicts).toHaveLength(3);
  expect(verdicts[2]).toMatchObject({ request_id: "c" });
});

test("a recheck pass reads the pane once per chat, however many requests are held", async () => {
  const f = fakeApi();
  let reads = 0;
  const t = setup(f, {
    each: async (_s, sets) => {
      reads++;
      return sets.map(() => false);
    },
  });
  const { s } = session();
  for (const id of ["x", "y", "z"]) await t.req(s, id, true);
  reads = 0;
  await t.cb.recheckHeld();
  expect(reads).toBe(1);
  for (let i = 0; i < 12; i++) await t.req(s, `k${i}`, true);
  let sets = 0;
  const t2 = setup(f, {
    each: async (_s, v) => {
      sets = v.length;
      return v.map(() => false);
    },
  });
  for (let i = 0; i < 12; i++) await t2.req(s, `k${i}`, true);
  await t2.cb.recheckHeld();
  expect(sets).toBe(10); // held requests are capped per chat
});

// A post that lands `ms` after it started (the send is held, the fake clock moves, the send is released).
async function lateReq(
  t: ReturnType<typeof setup>,
  f: ReturnType<typeof fakeApi>,
  clock: { v: number },
  s: Session,
  ms: number,
) {
  f.hold(true);
  const p = t.req(s, "a");
  await flush();
  clock.v += ms;
  f.release();
  await p;
  await flush();
}
const edits = (f: ReturnType<typeof fakeApi>) =>
  f.calls.filter((c) => c.m === "edit101");

test("late landing (5 min) with its dialog on the pane keeps live buttons; a tap approves", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  const t = setup(f, { dialogShows: async () => true, now: () => clock.v });
  const { s, verdicts } = session();
  await lateReq(t, f, clock, s, 5 * 60_000);
  await t.tap(101, "p:a:1");
  expect(verdicts).toHaveLength(1);
});

test("late landing whose dialog is gone: «Scaduta» without buttons, a tap never approves", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  const t = setup(f, { dialogShows: async () => false, now: () => clock.v });
  const { s, verdicts } = session();
  await lateReq(t, f, clock, s, 5 * 60_000);
  expect(edits(f)[0]?.text).toContain("Scaduta");
  expect(edits(f)[0]?.o?.reply_markup).toBeUndefined();
  await t.tap(101, "p:a:1");
  expect(verdicts).toHaveLength(0);
  expect(f.calls.findLast((c) => c.m === "answer")).toEqual({
    m: "answer",
    text: "richiesta scaduta",
  });
});

test("landing over 30 min expires without reading the pane", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  let reads = 0;
  const t = setup(f, {
    dialogShows: async () => {
      reads++;
      return true;
    },
    now: () => clock.v,
  });
  const { s } = session();
  await lateReq(t, f, clock, s, 31 * 60_000);
  expect(edits(f)[0]?.text).toContain("Scaduta");
  expect(reads).toBe(0);
});

test("late landing with no needles (or no pane reader) expires", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  const t = setup(f, { dialogShows: async () => true, now: () => clock.v });
  const { s } = session();
  f.hold(true);
  const p = t.req(s, "a", false, "", "");
  await flush();
  clock.v += 5 * 60_000;
  f.release();
  await p;
  await flush();
  expect(edits(f)[0]?.text).toContain("Scaduta");
  const g = fakeApi();
  const c2 = { v: 0 };
  const t2 = setup(g, { now: () => c2.v });
  await lateReq(t2, g, c2, session(2).s, 5 * 60_000);
  expect(edits(g)[0]?.text).toContain("Scaduta");
});

test("a late close whose edit never landed is written «Scaduta» at the next start", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  const stateDir = tmpDir("po-");
  const t = setup(f, {
    stateDir,
    dialogShows: async () => false,
    now: () => clock.v,
  });
  const { s } = session();
  f.failEdits(true);
  await lateReq(t, f, clock, s, 5 * 60_000);
  await t.outbox.stop();
  const f2 = fakeApi();
  setup(f2, { stateDir });
  await flush();
  const e = f2.calls.find((c) => c.m === "edit101");
  expect(e?.text).toContain("Scaduta");
  expect(e?.o?.reply_markup).toBeUndefined();
});

test("a tap during the late pane read keeps the keyboard; once kept, a later tap approves once", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const t = setup(f, {
    dialogShows: async () => {
      await gate;
      return true;
    },
    now: () => clock.v,
  });
  const { s, verdicts } = session();
  f.hold(true);
  const p = t.req(s, "a");
  await flush();
  clock.v += 5 * 60_000;
  f.release();
  await flush(); // landed, pane read pending
  await t.tap(101, "p:a:1");
  expect(f.calls.at(-1)).toEqual({
    m: "answer",
    text: "verifica in corso, riprova",
  });
  expect(verdicts).toHaveLength(0);
  open();
  await p;
  await flush();
  await t.tap(101, "p:a:1");
  await t.tap(101, "p:a:1");
  expect(verdicts).toHaveLength(1);
  expect(f.calls.some((c) => c.m === "markup")).toBe(false);
});

test("a visible dialog that matches another pending request expires the late one", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  const t = setup(f, {
    dialogShows: pane(() => "run it cmd-b"),
    now: () => clock.v,
  });
  const { s } = session();
  await t.req(s, "b"); // on time, pending
  f.hold(true);
  const p = t.req(s, "a");
  await flush();
  clock.v += 5 * 60_000;
  f.release();
  await p;
  await flush();
  expect(edits(f).some((c) => c.text?.includes("Scaduta"))).toBe(false);
  expect(
    f.calls.some((c) => c.m === "edit102" && c.text?.includes("Scaduta")),
  ).toBe(true);
});

test("the chat ending during the late pane read closes the message and keeps it listed until the edit lands", async () => {
  const f = fakeApi();
  const clock = { v: 0 };
  let live = true;
  const stateDir = tmpDir("po-");
  const t = setup(f, {
    stateDir,
    isLive: () => live,
    dialogShows: async () => {
      live = false;
      return true;
    },
    now: () => clock.v,
  });
  const { s, verdicts } = session();
  f.failEdits(true);
  await lateReq(t, f, clock, s, 5 * 60_000);
  await t.outbox.stop();
  const f2 = fakeApi();
  setup(f2, { stateDir });
  await flush();
  expect(f2.calls.find((c) => c.m === "edit101")?.text).toContain(
    "Chat chiusa",
  );
  expect(verdicts).toHaveLength(0);
});

test("late boundaries: exactly 60 s is on time, 30 min is read, past 30 min is not; a failing read expires", async () => {
  const run = async (ms: number, shows: () => Promise<boolean>) => {
    const f = fakeApi();
    const clock = { v: 0 };
    let reads = 0;
    const t = setup(f, {
      dialogShows: async () => {
        reads++;
        return shows();
      },
      now: () => clock.v,
    });
    await lateReq(t, f, clock, session().s, ms);
    return {
      reads,
      expired: edits(f).some((c) => c.text?.includes("Scaduta")),
    };
  };
  expect(await run(60_000, async () => false)).toEqual({
    reads: 0,
    expired: false,
  });
  expect(await run(60_001, async () => false)).toEqual({
    reads: 1,
    expired: true,
  });
  expect(await run(30 * 60_000, async () => true)).toEqual({
    reads: 1,
    expired: false,
  });
  expect(await run(30 * 60_000 + 1, async () => true)).toEqual({
    reads: 0,
    expired: true,
  });
  expect(
    await run(5 * 60_000, async () => {
      throw new Error("x");
    }),
  ).toEqual({ reads: 1, expired: true });
});
