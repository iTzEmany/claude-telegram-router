import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GrammyError } from "grammy";
import { visibleLength } from "../shared/text.ts";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { createDigest } from "./digest.ts";
import { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";
import { createStuck } from "./stuck.ts";
import type { TerminalDeps } from "./terminal.ts";

const GROUP = -1001;
const MIN = 60_000;
afterEach(stopOutboxes);
const DIALOG = "Edit file\nDo you want to proceed?\n❯ 1. Yes\nEsc to cancel";
const SECRET = "SECRET-SCREEN-TEXT";
const sess = (threadId: number) =>
  ({
    claudePid: 1000 + threadId,
    projectDir: "/p",
    tmuxSocket: "/tmp/s",
    tmuxPane: `%${threadId}`,
    identity: { starttime: 1 },
    conn: { id: 1, send() {}, close() {} },
    threadId,
    topicName: `chat${threadId}`,
    startedAt: 0,
    lastActivity: 0,
  }) as Session;

function setup(sessions: Session[]) {
  let t = 5_000_000;
  const screens: Record<string, string> = {};
  const calls: { m: string; a: unknown[] }[] = [];
  const stuckReports: [number, number | undefined][] = [];
  const waiting = new Set<number>();
  const rec =
    (m: string) =>
    (...a: unknown[]) => {
      calls.push({ m, a });
      return Promise.resolve({ message_id: 70 + calls.length });
    };
  const dead = new Set<Session>();
  const failThread = new Set<number>();
  let captures = 0;
  let gate: Promise<void> | undefined; // makes captures slow
  let sendGate: Promise<void> | undefined; // makes the topic send slow
  const send = rec("sendMessage");
  const api = {
    // Telegram's limit: more than 4096 visible characters is refused
    sendMessage: async (...a: unknown[]) => {
      await sendGate;
      const thread = (a[2] as { message_thread_id: number }).message_thread_id;
      if (failThread.has(thread))
        throw new GrammyError(
          "call failed",
          { ok: false, error_code: 400, description: "Bad Request: boom" },
          "sendMessage",
          {},
        );
      if (visibleLength(String(a[1])) > 4096)
        throw new GrammyError(
          "call failed",
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: message is too long",
          },
          "sendMessage",
          {},
        );
      return send(...a);
    },
    sendDocument: rec("doc"),
    editMessageText: rec("edit"),
  };
  const terminal: TerminalDeps = {
    procRoot: "/nonexistent",
    isLive: () => true,
    run: async (argv) => {
      const pane = argv[argv.indexOf("-t") + 1] as string;
      if (argv.includes("display-message"))
        return `${sessions.find((s) => s.tmuxPane === pane)?.claudePid}\n`;
      await gate;
      captures++;
      return screens[pane] ?? "";
    },
  };
  const digest = createDigest({ groupChatId: 1 });
  const counts: string[] = [];
  const stuck = createStuck(
    {
      api: api as never,
      queue: createPacedQueue({ perMinute: 1000 }),
      groupChatId: GROUP,
      outbox: testOutbox(api, { groupChatId: GROUP }),
    },
    {
      events: eventsOf({
        ...digest,
        count: (s: Session, k: Parameters<typeof digest.count>[1]) => {
          counts.push(k);
          digest.count(s, k);
        },
      }),
      registry: { all: () => sessions, isLive: (s) => !dead.has(s) },
      terminal,
      status: {
        waiting: (s) => waiting.has(s.claudePid),
        stuck: (s, since) => void stuckReports.push([s.claudePid, since]),
      },
      now: () => t,
      everyMs: 3_600_000,
    },
  );
  return {
    stuck,
    counts,
    captures: () => captures,
    screens,
    calls,
    stuckReports,
    waiting,
    dead,
    failThread,
    hold: (p: Promise<void> | undefined) => {
      gate = p;
    },
    holdSend: (p: Promise<void> | undefined) => {
      sendGate = p;
    },
    fx: (n: string) =>
      readFileSync(join(import.meta.dir, "fixtures", n), "utf8"),
    advance: (ms: number) => {
      t += ms;
    },
    sends: () => calls.filter((c) => c.m === "sendMessage"),
  };
}

test("marker for 11 minutes: exactly one ringing alert with the two buttons, the dashboard told", async () => {
  const a = sess(1);
  const u = setup([a]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(9 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(0);
  u.advance(2 * MIN);
  await u.stuck.tick();
  u.advance(MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(1);
  const [, text, o] = (u.sends()[0] as { a: unknown[] }).a as [
    number,
    string,
    Record<string, unknown>,
  ];
  expect(text).toContain("⚠️ chat bloccata: Edit file");
  expect(text).toContain("<pre>");
  expect(o.disable_notification).toBe(false); // rings, /mute is not consulted
  expect(o.message_thread_id).toBe(1);
  const kb = JSON.stringify(o.reply_markup);
  expect(kb).toContain("t:s:1:1001");
  expect(kb).toContain("t:n:1:1001");
  expect(u.stuckReports.at(-1)?.[1]).toBeNumber();
  u.stuck.stop();
});

test("an alert counts in the digest's stuck bucket, not reminder", async () => {
  const u = setup([sess(1)]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.counts).toEqual(["stuck"]);
  u.stuck.stop();
});

test("9 minutes then the marker goes: no alert", async () => {
  const u = setup([sess(1)]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(9 * MIN);
  await u.stuck.tick();
  u.screens["%1"] = "❯ \n? for shortcuts";
  await u.stuck.tick();
  u.advance(5 * MIN);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(5 * MIN); // the clock restarted when the marker went
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(0);
  u.stuck.stop();
});

test("marker gone: the alert is edited to «✅ sbloccata» with no keyboard; a new episode alerts again", async () => {
  const u = setup([sess(1)]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  u.screens["%1"] = "❯ \n";
  await u.stuck.tick();
  const e = u.calls.filter((c) => c.m === "edit");
  expect(e).toHaveLength(1);
  expect(e[0]?.a[1]).toBe(71);
  expect(e[0]?.a[2]).toBe("✅ sbloccata");
  expect(
    (e[0]?.a[3] as { reply_markup?: unknown } | undefined)?.reply_markup,
  ).toBeUndefined(); // no reply_markup: the keyboard goes
  expect(u.stuckReports.at(-1)?.[1]).toBeUndefined();
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(2);
  u.stuck.stop();
});

test("an open form or pending permission resets the clock", async () => {
  const a = sess(1);
  const u = setup([a]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(8 * MIN);
  u.waiting.add(a.claudePid);
  await u.stuck.tick();
  u.waiting.delete(a.claudePid);
  u.advance(8 * MIN);
  await u.stuck.tick(); // 8 min since the reset, not 16
  expect(u.sends()).toHaveLength(0);
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(1);
  u.stuck.stop();
});

test("two chats are isolated: A's alert goes only to A's topic with A's capture", async () => {
  const a = sess(1);
  const b = sess(2);
  const u = setup([a, b]);
  u.screens["%1"] = `${DIALOG}\nAAA-ONLY`;
  u.screens["%2"] = "❯ \nBBB-ONLY";
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(1);
  const [, text, o] = (u.sends()[0] as { a: unknown[] }).a as [
    number,
    string,
    Record<string, unknown>,
  ];
  expect(o.message_thread_id).toBe(1);
  expect(text).toContain("AAA-ONLY");
  expect(text).not.toContain("BBB-ONLY");
  u.stuck.stop();
});

test("drop forgets the episode; logs carry event names only", async () => {
  const w = spyOn(process.stderr, "write").mockImplementation(() => true);
  const a = sess(1);
  const u = setup([a]);
  u.screens["%1"] = `${DIALOG}\n${SECRET}`;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  u.stuck.drop(a);
  u.advance(MIN);
  await u.stuck.tick(); // a fresh episode: no second alert yet
  expect(u.sends()).toHaveLength(1);
  const out = w.mock.calls.map((c) => String(c[0])).join("");
  expect(out).toContain("stuck.alert");
  expect(out).not.toContain(SECRET);
  expect(out).not.toContain("Edit file");
  w.mockRestore();
  u.stuck.stop();
});

const alertsAfter = async (u: ReturnType<typeof setup>, screen: string) => {
  u.screens["%1"] = screen;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  return u.sends().length;
};

test("tall capture: the alert fits 4096 visible characters and the full capture follows as .txt", async () => {
  const u = setup([sess(1)]);
  const tall = `${"x".repeat(99)}\n`.repeat(60);
  const n = await alertsAfter(u, `${tall}${DIALOG}`);
  expect(n).toBe(1); // the fake refuses more than 4096 visible characters
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); // the .txt is next in the topic's outbox
  expect(u.calls.filter((c) => c.m === "doc")).toHaveLength(1);
  u.stuck.stop();
});

test("a cut emoji at the tail start does not leave a lone surrogate", async () => {
  const u = setup([sess(1)]);
  await alertsAfter(u, `😀${"a".repeat(4100)}\n${DIALOG}`);
  expect(/<pre>[\udc00-\udfff]/.test(String(u.sends()[0]?.a[1]))).toBe(false);
  u.stuck.stop();
});

test("real dialog fixtures alert; idle boxes, a code listing and marker words above a live box do not", async () => {
  for (const f of [
    "pane-dlg-80.txt",
    "pane-bash-80.txt",
    "pane-ask-200.txt",
    "pane-plan-80.txt",
  ]) {
    const u = setup([sess(1)]);
    expect(await alertsAfter(u, u.fx(f))).toBe(1);
    u.stuck.stop();
  }
  const listing =
    'const MARKERS = [\n  "Esc to cancel",\n  "Do you want to proceed?",\n];';
  for (const screen of [
    (u: ReturnType<typeof setup>) => u.fx("pane-idle-80.txt"),
    (u: ReturnType<typeof setup>) => u.fx("pane-mid-200.txt"),
    (u: ReturnType<typeof setup>) =>
      `${listing}\n\n${u.fx("pane-idle-80.txt")}`,
    (u: ReturnType<typeof setup>) =>
      `Press Esc to cancel, Enter to confirm\n${u.fx("pane-idle-200.txt")}`,
  ]) {
    const u = setup([sess(1)]);
    expect(await alertsAfter(u, screen(u))).toBe(0);
    u.stuck.stop();
  }
});

test("exactly 10 minutes alerts; just under does not", async () => {
  for (const [ms, want] of [
    [10 * MIN, 1],
    [10 * MIN - 1, 0],
  ] as const) {
    const u = setup([sess(1)]);
    u.screens["%1"] = DIALOG;
    await u.stuck.tick();
    u.advance(ms);
    await u.stuck.tick();
    expect(u.sends()).toHaveLength(want);
    u.stuck.stop();
  }
});

test("overlapping ticks (slow capture) make one alert", async () => {
  const u = setup([sess(1)]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  let open = () => {};
  u.hold(new Promise<void>((r) => (open = r)));
  const first = u.stuck.tick();
  const second = u.stuck.tick(); // returns at once: the first is still running
  await second;
  open();
  await first;
  expect(u.sends()).toHaveLength(1);
  u.stuck.stop();
});

test("a chat that fails does not stop the next one", async () => {
  const w = spyOn(process.stderr, "write").mockImplementation(() => true);
  const u = setup([sess(1), sess(2)]);
  u.screens["%1"] = DIALOG;
  u.screens["%2"] = DIALOG;
  u.failThread.add(1);
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(1);
  expect(
    ((u.sends()[0] as { a: unknown[] }).a[2] as { message_thread_id: number })
      .message_thread_id,
  ).toBe(2);
  w.mockRestore();
  u.stuck.stop();
});

test("a chat that ended during the capture records nothing", async () => {
  const a = sess(1);
  const u = setup([a]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  let open = () => {};
  u.hold(new Promise<void>((r) => (open = r)));
  const t = u.stuck.tick();
  u.dead.add(a);
  open();
  await t;
  expect(u.sends()).toHaveLength(0);
  u.stuck.stop();
});

test("drop with an open alert retires its buttons", async () => {
  const a = sess(1);
  const u = setup([a]);
  expect(await alertsAfter(u, DIALOG)).toBe(1);
  u.stuck.drop(a);
  await Bun.sleep(10);
  const e = u.calls.filter((c) => c.m === "edit");
  expect(e).toHaveLength(1);
  expect(e[0]?.a[2]).toBe("✅ sbloccata");
  u.stuck.stop();
});

test("a hold keeps an open alert and its since; with no alert it only restarts the clock", async () => {
  const a = sess(1);
  const u = setup([a]);
  await alertsAfter(u, DIALOG);
  const reports = u.stuckReports.length;
  u.waiting.add(a.claudePid);
  u.advance(MIN);
  await u.stuck.tick();
  expect(u.stuckReports.length).toBe(reports); // no reset reported
  u.waiting.delete(a.claudePid);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(1);
  expect(u.stuckReports.at(-1)?.[1]).toBeNumber();
  u.stuck.stop();
});

test("a chat dropped while its alert is being sent: the alert and its .txt land (topic exists), then «✅ sbloccata»", async () => {
  const a = sess(1);
  const u = setup([a]);
  u.screens["%1"] = `${DIALOG}\n${"x".repeat(5000)}`; // tall: a sent alert would be followed by the .txt
  await u.stuck.tick();
  u.advance(11 * MIN);
  let open = () => {};
  u.holdSend(new Promise<void>((r) => (open = r)));
  const t = u.stuck.tick();
  await Bun.sleep(20);
  u.stuck.drop(a);
  open();
  await t;
  await Bun.sleep(20);
  // outbox order in the topic: alert, .txt, then the edit retiring the alert's buttons
  expect(u.calls.map((c) => c.m)).toEqual(["sendMessage", "doc", "edit"]);
  expect(u.calls[2]?.a[1]).toBe(71);
  expect(u.calls[2]?.a[2]).toBe("✅ sbloccata");
  u.stuck.stop();
});

test("a session without identity is not captured", async () => {
  const a = { ...sess(1), identity: null } as Session;
  const u = setup([a]);
  u.screens["%1"] = DIALOG;
  await u.stuck.tick();
  u.advance(11 * MIN);
  await u.stuck.tick();
  expect(u.sends()).toHaveLength(0);
  expect(u.captures()).toBe(0);
  u.stuck.stop();
});

test("a native dialog (lower-case footer): alert with no open form, none with one", async () => {
  const dlg = readFileSync(
    join(import.meta.dir, "fixtures", "dialog", "A-initial-80.txt"),
    "utf8",
  );
  const u = setup([sess(1)]);
  expect(await alertsAfter(u, dlg)).toBe(1);
  u.stuck.stop();
  const a = sess(1);
  const w = setup([a]);
  w.waiting.add(a.claudePid);
  expect(await alertsAfter(w, dlg)).toBe(0);
  w.stuck.stop();
});
