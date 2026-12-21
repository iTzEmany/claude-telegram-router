import { afterEach, expect, test } from "bun:test";
import { GrammyError } from "grammy";
import { visibleLength } from "../shared/text.ts";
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
import { createDigest } from "./digest.ts";
import type { Session } from "./registry.ts";
import { emptyState } from "./state.ts";
import { createStatus, REMINDER_TEXT } from "./status.ts";

// ---- unit: fake clock + fake Bot API ----
type Call = { m: string; a: unknown[] };
function unit(
  stickers = ["⚡", "❓", "☕"],
  extra: { idleMs?: number; quietUntil?: () => number | undefined } = {},
) {
  let t = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nid = 0;
  const calls: Call[] = [];
  let editFail: Error | undefined;
  let iconFail: Error | undefined;
  let stickerFail: Error | undefined;
  let busy = 0;
  let nextId = 100;
  const api = {
    getForumTopicIconStickers: async () => {
      calls.push({ m: "stickers", a: [] });
      if (stickerFail) throw stickerFail;
      return stickers.map((e) => ({ emoji: e, custom_emoji_id: `id-${e}` }));
    },
    editForumTopic: async (...a: unknown[]) => {
      calls.push({ m: "icon", a });
      if (iconFail) throw iconFail;
    },
    editMessageText: async (...a: unknown[]) => {
      calls.push({ m: "edit", a });
      if (editFail) throw editFail;
      return true;
    },
    sendMessage: async (...a: unknown[]) => {
      calls.push({ m: "send", a });
      return { message_id: nextId++ };
    },
    pinChatMessage: async (...a: unknown[]) => void calls.push({ m: "pin", a }),
  };
  const state = emptyState();
  let saves = 0;
  const st = createStatus(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        get size() {
          return busy;
        },
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api, { groupChatId: GROUP }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      state,
      save: () => void saves++,
      now: () => t,
      idleMs: extra.idleMs ?? 3000,
      quietUntil: extra.quietUntil,
      timer: {
        set: (fn, ms) => {
          timers.push({ at: t + ms, fn, id: ++nid });
          return nid as never;
        },
        clear: (h) => {
          const i = timers.findIndex((x) => x.id === (h as never));
          if (i >= 0) timers.splice(i, 1);
        },
      },
    },
  );
  const flushMicro = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      timers.sort((x, y) => x.at - y.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      t = Math.max(t, next.at);
      next.fn();
      await flushMicro();
    }
    t = end;
    await st.settled();
    await flushMicro();
  };
  const sess = (pid: number, name = `chat${pid}`) =>
    ({ claudePid: pid, threadId: pid * 10, topicName: name }) as Session;
  const of = (m: string) => calls.filter((c) => c.m === m);
  return {
    st,
    state,
    advance,
    sess,
    of,
    saves: () => saves,
    failEdit: (e?: Error) => {
      editFail = e;
    },
    failIcon: (e?: Error) => {
      iconFail = e;
    },
    failStickers: (e?: Error) => {
      stickerFail = e;
    },
    setBusy: (n: number) => {
      busy = n;
    },
  };
}
const iconOf = (c?: Call) =>
  (c?.a[2] as { icon_custom_emoji_id: string } | undefined)
    ?.icon_custom_emoji_id;

test("icon follows state: one edit per settled change, none for a flip-flop", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(1000);
  u.st.idle(s);
  u.st.working(s);
  await u.advance(5000);
  expect(u.of("icon")).toHaveLength(1);
  expect(iconOf(u.of("icon")[0])).toBe("id-⚡");
  expect(u.of("icon")[0]?.a.slice(0, 2)).toEqual([GROUP, 10]);
  u.st.idle(s);
  await u.advance(5000);
  expect(u.of("icon")).toHaveLength(2);
  expect(iconOf(u.of("icon")[1])).toBe("id-☕");
  u.st.working(s);
  await u.advance(1000);
  u.st.idle(s); // back to what the icon already shows: nothing
  await u.advance(5000);
  expect(u.of("icon")).toHaveLength(2);
});

test("running follows the turn for 6 busy chats at once", () => {
  const u = unit();
  const all = [1, 2, 3, 4, 5, 6].map((p) => u.sess(p));
  for (const s of all) u.st.working(s);
  expect(all.every((s) => u.st.running(s))).toBe(true);
  u.st.idle(all[5] as Session);
  expect(u.st.running(all[5] as Session)).toBe(false);
});

test("waiting wins while any form or permission is open", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  u.st.hold(s, "f:1");
  u.st.hold(s, "p:1");
  await u.advance(4000);
  expect(iconOf(u.of("icon").at(-1))).toBe("id-❓");
  u.st.idle(s); // the final arrives while a permission is still pending
  u.st.release(s, "f:1");
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(1);
  u.st.release(s, "p:1");
  await u.advance(4000);
  expect(iconOf(u.of("icon").at(-1))).toBe("id-☕");
});

test("a missing emoji leaves the icon unchanged; the others still work", async () => {
  const u = unit(["⚡"]);
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(4000);
  u.st.idle(s); // ☕ is not offered
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(1);
});

test("dashboard: created and pinned once silently, edits at least 10 s apart, «aspetta da Nm»", async () => {
  const u = unit();
  await u.st.init();
  const a = u.sess(1, "alfa");
  const b = u.sess(2, "beta");
  u.st.working(a);
  u.st.hold(b, "f:1");
  await u.advance(10_000);
  expect(u.of("send")).toHaveLength(1);
  expect(u.of("send")[0]?.a[2]).toMatchObject({ disable_notification: true });
  expect(u.of("pin")[0]?.a[2]).toMatchObject({ disable_notification: true });
  expect(u.state.dashboardMessageId).toBe(100);
  expect(u.saves()).toBe(1);
  expect(String(u.of("send")[0]?.a[1])).toContain("⚡ <b>alfa</b> · al lavoro");
  u.st.idle(a);
  u.st.working(a); // a burst inside the window: nothing yet
  u.st.idle(a);
  await u.advance(9_000);
  expect(u.of("edit")).toHaveLength(0);
  await u.advance(1_000);
  expect(u.of("edit")).toHaveLength(1);
  expect(String(u.of("edit")[0]?.a[2])).toContain("☕ <b>alfa</b> · libera");
  expect(String(u.of("edit")[0]?.a[2])).toContain(
    "❓ <b>beta</b> · aspetta da 1m",
  );
  u.st.working(a);
  await u.advance(10 * 60_000);
  expect(String(u.of("edit").at(-1)?.a[2])).toContain("aspetta da");
  expect(u.of("send")).toHaveLength(1);
  expect(u.of("pin")).toHaveLength(1);
  u.st.drop(b);
  await u.advance(10_000);
  expect(String(u.of("edit").at(-1)?.a[2])).not.toContain("beta");
});

test("dashboard: a vanished message is re-created and re-pinned once", async () => {
  const u = unit();
  await u.st.init();
  const a = u.sess(1, "alfa");
  u.st.working(a);
  await u.advance(10_000);
  u.failEdit(
    new GrammyError(
      "x",
      {
        ok: false,
        error_code: 400,
        description: "Bad Request: message to edit not found",
      },
      "editMessageText",
      {},
    ),
  );
  u.st.idle(a);
  await u.advance(10_000);
  expect(u.of("send")).toHaveLength(2);
  expect(u.of("pin")).toHaveLength(2);
  expect(u.state.dashboardMessageId).toBe(101);
});

test("dashboard: a persisted id is edited, not re-posted", async () => {
  const u = unit();
  u.state.dashboardMessageId = 55;
  await u.st.init();
  u.st.working(u.sess(1, "alfa"));
  await u.advance(10_000);
  expect(u.of("send")).toHaveLength(0);
  expect(u.of("edit")[0]?.a.slice(0, 2)).toEqual([GROUP, 55]);
});

test("reminder: one ringing message 15 min after entering waiting, not repeated", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.hold(s, "p:1");
  await u.advance(14 * 60_000);
  expect(u.of("send").filter((c) => c.a[1] === REMINDER_TEXT)).toHaveLength(0);
  await u.advance(60_000);
  const r = u.of("send").filter((c) => c.a[1] === REMINDER_TEXT);
  expect(r).toHaveLength(1);
  expect(r[0]?.a[2]).toMatchObject({
    message_thread_id: 10,
    disable_notification: false,
  });
  u.st.hold(s, "p:2"); // still the same waiting period
  await u.advance(60 * 60_000);
  expect(u.of("send").filter((c) => c.a[1] === REMINDER_TEXT)).toHaveLength(1);
});

test("reminder: none when answered before; a new waiting period arms again", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.hold(s, "p:1");
  await u.advance(10 * 60_000);
  u.st.release(s, "p:1");
  await u.advance(60 * 60_000);
  expect(u.of("send").filter((c) => c.a[1] === REMINDER_TEXT)).toHaveLength(0);
  u.st.hold(s, "p:2");
  await u.advance(15 * 60_000);
  expect(u.of("send").filter((c) => c.a[1] === REMINDER_TEXT)).toHaveLength(1);
});

test("drop forgets the session: no reminder, no icon, mute gone", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  expect(u.st.toggleMute(s)).toBe(true);
  u.st.hold(s, "p:1");
  u.st.drop(s);
  await u.advance(60 * 60_000);
  expect(u.of("send").filter((c) => c.a[1] === REMINDER_TEXT)).toHaveLength(0);
  expect(u.of("icon")).toHaveLength(0);
  expect(u.st.isMuted(s)).toBe(false);
});

// ---- wiring on the real router ----
let h: Harness;
afterEach(async () => {
  await h?.stop();
  await stopOutboxes();
});
const sent = () => h.tg.callsOf("sendMessage");
const mirror = (kind: string, text: string) =>
  ({
    type: "mirror",
    v: 1,
    claudePid: 1,
    kind,
    text,
    parts: [{ html: text, plain: text }],
  }) as never;

test("/mute: finals silent; permission requests and the reminder still ring; toggles back", async () => {
  h = await startHarness({
    router: { status: { debounceMs: 10, reminderMs: 80 } },
  });
  const { c, threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const say = (text: string) =>
    h.tg.message({ chatId: GROUP, fromId: USER, threadId, text });
  say("/mute");
  await waitFor(() => sent().some((p) => p.text === "🔕 silenziato"));
  expect(h.tg.callsOf("sendMessage").at(-1)?.disable_notification).toBe(true);
  hook.send({ ...(mirror("final", "ciao") as object), claudePid: 1 } as never);
  await waitFor(() => sent().some((p) => String(p.text).includes("ciao")));
  expect(
    sent().find((p) => String(p.text).includes("ciao"))?.disable_notification,
  ).toBe(true);
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => sent().some((p) => String(p.text).startsWith("🔐")));
  expect(
    sent().find((p) => String(p.text).startsWith("🔐"))?.disable_notification,
  ).toBe(false);
  await waitFor(() => sent().some((p) => p.text === REMINDER_TEXT));
  expect(
    sent().find((p) => p.text === REMINDER_TEXT)?.disable_notification,
  ).toBe(false);
  say("/mute");
  await waitFor(() => sent().some((p) => p.text === "🔔 suoni attivi"));
  hook.send({
    ...(mirror("final", "di nuovo") as object),
    claudePid: 1,
  } as never);
  await waitFor(() => sent().some((p) => String(p.text).includes("di nuovo")));
  expect(
    sent().find((p) => String(p.text).includes("di nuovo"))
      ?.disable_notification,
  ).toBe(false);
});

test("an answered permission cancels the reminder", async () => {
  h = await startHarness({
    router: { status: { debounceMs: 10, reminderMs: 150 } },
  });
  const { c } = await h.join(1, h.project("a"));
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => sent().length === 1);
  h.tg.callback({ chatId: GROUP, fromId: USER, messageId: 1, data: "p:a:1" });
  await Bun.sleep(400);
  expect(sent().some((p) => p.text === REMINDER_TEXT)).toBe(false);
});

// ---- fix round ----
const gone = (code: number, description: string) =>
  new GrammyError(
    "x",
    { ok: false, error_code: code, description },
    "editMessageText",
    {},
  );

test("Telegram's icon list carries U+FE0F: ⚡️ and ☕️ still match", async () => {
  const u = unit(["⚡️", "❓", "☕️"]);
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(4000);
  u.st.idle(s);
  await u.advance(4000);
  expect(u.of("icon").map(iconOf)).toEqual(["id-⚡️", "id-☕️"]);
});

test("a failed icon edit is retried at the next change, not marked applied", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.failIcon(new Error("boom"));
  u.st.working(s);
  await u.advance(4000);
  u.failIcon(undefined);
  u.st.idle(s);
  u.st.working(s); // settles on ⚡ again: still not applied, so it goes
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(2);
});

test("☕ waits the long idle debounce; ⚡ does not", async () => {
  const u = unit(undefined, { idleMs: 60_000 });
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(3000);
  u.st.idle(s);
  await u.advance(59_000);
  expect(u.of("icon")).toHaveLength(1);
  await u.advance(1000);
  expect(u.of("icon")).toHaveLength(2);
});

test("icon and dashboard edits wait while the queue has a backlog, latest icon only", async () => {
  const u = unit();
  await u.st.init();
  u.setBusy(3);
  const chats = Array.from({ length: 30 }, (_, i) => u.sess(i + 1));
  for (const s of chats) u.st.working(s);
  await u.advance(60_000);
  expect(u.of("icon")).toHaveLength(0);
  expect(u.of("send")).toHaveLength(0);
  u.st.idle(chats[0] as Session);
  u.st.working(chats[0] as Session);
  u.setBusy(0);
  await u.advance(5000);
  expect(u.of("icon")).toHaveLength(30); // one per chat, however much they flapped
});

test("30 flapping chats keep icon edits bounded per minute", async () => {
  const u = unit(undefined, { idleMs: 60_000 });
  await u.st.init();
  const chats = Array.from({ length: 30 }, (_, i) => u.sess(i + 1));
  for (let tick = 0; tick < 60; tick++) {
    for (const s of chats) tick % 2 ? u.st.idle(s) : u.st.working(s);
    await u.advance(2000); // never settles for 3 s
  }
  expect(u.of("icon").length).toBeLessThanOrEqual(30);
});

test("dashboard: 'not modified' is fine, a 429 neither re-creates nor re-pins, long text is cut", async () => {
  const u = unit();
  await u.st.init();
  const a = u.sess(1, "alfa");
  u.st.working(a);
  await u.advance(10_000);
  u.failEdit(gone(400, "Bad Request: message is not modified"));
  u.st.idle(a);
  await u.advance(10_000);
  u.failEdit(gone(429, "Too Many Requests: retry after 5"));
  u.st.working(a);
  await u.advance(10_000);
  expect(u.of("send")).toHaveLength(1);
  expect(u.of("pin")).toHaveLength(1);
  u.failEdit(undefined);
  for (let i = 2; i < 400; i++) u.st.working(u.sess(i, "x".repeat(40)));
  await u.advance(40_000); // the failed write re-armed itself with a 30 s backoff
  const text = String(u.of("edit").at(-1)?.a[2]);
  expect(visibleLength(text)).toBeLessThanOrEqual(4096);
  expect(text.endsWith("\n…")).toBe(true);
  expect(u.of("edit").at(-1)?.a[3]).toMatchObject({ parse_mode: "HTML" });
});

test("a failing getForumTopicIconStickers is retried on a later change, at most every 10 min", async () => {
  const u = unit();
  u.failStickers(new Error("net"));
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(60_000);
  expect(u.of("stickers")).toHaveLength(1);
  u.failStickers(undefined);
  await u.advance(10 * 60_000);
  u.st.idle(s);
  await u.advance(4000);
  expect(u.of("stickers")).toHaveLength(2);
  expect(u.of("icon")).toHaveLength(1); // ☕ is set explicitly: no icon is assumed
  u.st.working(s);
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(2);
});

test("stop() clears every timer: no reminder, no icon, no dashboard afterwards", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.hold(s, "p:1");
  u.st.stop();
  await u.advance(60 * 60_000);
  expect(u.of("send")).toHaveLength(0);
  expect(u.of("icon")).toHaveLength(0);
});

test("leaving waiting clears the reminder: the next period counts from its own start", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  const rem = () => u.of("send").filter((c) => c.a[1] === REMINDER_TEXT);
  u.st.hold(s, "p:1");
  await u.advance(10 * 60_000);
  u.st.release(s, "p:1");
  await u.advance(2 * 60_000);
  u.st.hold(s, "p:2");
  await u.advance(5 * 60_000 + 1000); // 15 min after the FIRST hold
  expect(rem()).toHaveLength(0);
  await u.advance(10 * 60_000);
  expect(rem()).toHaveLength(1);
});

test("a debounce restarts on each change: the trailing edge carries the last state", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(2000);
  u.st.hold(s, "f:1");
  await u.advance(2000);
  expect(u.of("icon")).toHaveLength(0);
  await u.advance(1000);
  expect(u.of("icon").map(iconOf)).toEqual(["id-❓"]);
});

test("releasePerms drops p: holds only", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1);
  u.st.hold(s, "p:1");
  u.st.hold(s, "f:1");
  u.st.releasePerms(s);
  await u.advance(4000);
  expect(iconOf(u.of("icon").at(-1))).toBe("id-❓"); // the form still holds
  u.st.release(s, "f:1");
  await u.advance(4000);
  expect(iconOf(u.of("icon").at(-1))).toBe("id-☕");
});

test("a new chat gets its ☕ icon set explicitly after the idle debounce", async () => {
  const u = unit();
  await u.st.init();
  u.st.idle(u.sess(1));
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(1);
  expect(iconOf(u.of("icon")[0])).toBe("id-☕");
});

test("«aspetta da Nm» and «bloccata da Nm» are refreshed every minute", async () => {
  const u = unit();
  await u.st.init();
  const s = u.sess(1, "alfa");
  u.st.hold(s, "f:1");
  await u.advance(10_000);
  await u.advance(3 * 60_000);
  expect(String(u.of("edit").at(-1)?.a[2])).toContain("aspetta da 3m");
  u.st.release(s, "f:1");
  u.st.stuck(s, 1_000_000 + 3 * 60_000);
  await u.advance(2 * 60_000 + 10_000);
  expect(String(u.of("edit").at(-1)?.a[2])).toContain("· bloccata da 2m");
  const n = u.of("edit").length;
  u.st.stuck(s, undefined);
  await u.advance(10 * 60_000);
  expect(u.of("edit").length).toBe(n + 1); // the line is cleared once, then no refresh
});

test("a failed icon write re-arms with a backoff: 30 s, 60 s, ...", async () => {
  const u = unit();
  await u.st.init();
  u.failIcon(new Error("boom"));
  u.st.working(u.sess(1));
  await u.advance(4000);
  expect(u.of("icon")).toHaveLength(1);
  await u.advance(30_000);
  expect(u.of("icon")).toHaveLength(2);
  await u.advance(30_000);
  expect(u.of("icon")).toHaveLength(2); // next try only after 60 s
  u.failIcon(undefined);
  await u.advance(30_000);
  expect(u.of("icon")).toHaveLength(3);
  await u.advance(10 * 60_000);
  expect(u.of("icon")).toHaveLength(3); // applied: no more tries
});

test("a failed dashboard write re-arms with a backoff", async () => {
  const u = unit();
  await u.st.init();
  u.state.dashboardMessageId = 5;
  u.failEdit(new Error("boom"));
  u.st.working(u.sess(1));
  await u.advance(10_000);
  expect(u.of("edit")).toHaveLength(1);
  u.failEdit(undefined);
  await u.advance(9_000);
  expect(u.of("edit")).toHaveLength(1);
  await u.advance(30_000);
  expect(u.of("edit")).toHaveLength(2);
});

test("icon: TOPIC_NOT_MODIFIED counts as applied; a gone topic is not retried; 5 failures end the retries", async () => {
  const u = unit();
  await u.st.init();
  u.failIcon(gone(400, "Bad Request: TOPIC_NOT_MODIFIED"));
  u.st.working(u.sess(1));
  await u.advance(4000 + 10 * 60_000);
  expect(u.of("icon")).toHaveLength(1);
  const g = unit();
  await g.st.init();
  g.failIcon(gone(400, "Bad Request: message thread not found"));
  g.st.working(g.sess(1));
  await g.advance(4000 + 10 * 60_000);
  expect(g.of("icon")).toHaveLength(1);
  const f = unit();
  await f.st.init();
  f.failIcon(new Error("boom"));
  f.st.working(f.sess(1));
  await f.advance(4000 + 60 * 60_000);
  expect(f.of("icon")).toHaveLength(5);
});

test("dashboard backoff doubles up to the 10 min cap and resets after a success; stop() clears the refresh timer", async () => {
  const u = unit();
  await u.st.init();
  u.state.dashboardMessageId = 5;
  u.failEdit(new Error("boom"));
  u.st.hold(u.sess(1), "f:1");
  await u.advance(10_000);
  let last = u.of("edit").length;
  const gaps: number[] = [];
  for (let i = 0; i < 8; i++) {
    let waited = 0;
    while (u.of("edit").length === last && waited < 20 * 60_000) {
      await u.advance(10_000);
      waited += 10_000;
    }
    gaps.push(waited);
    last = u.of("edit").length;
  }
  expect(gaps.slice(0, 6)).toEqual([
    30_000, 60_000, 120_000, 240_000, 480_000, 600_000,
  ]);
  expect(gaps[7]).toBe(600_000);
  u.failEdit(undefined);
  await u.advance(600_000);
  const n = u.of("edit").length;
  u.st.stop();
  await u.advance(10 * 60_000);
  expect(u.of("edit").length).toBe(n);
});

// ---- wiring on the real router (fix round) ----
const dash = () =>
  [...sent(), ...h.tg.callsOf("editMessageText")]
    .filter((p) => p.message_thread_id === undefined)
    .map((p) => String(p.text))
    .filter((t) => t.startsWith("🗂"))
    .at(-1) ?? "";
const dashOpts = {
  status: { dashboardMs: 40, debounceMs: 10, reminderMs: 200 },
};
const hookMsg = (kind: string, text = "x") =>
  ({
    type: "mirror",
    v: 1,
    claudePid: 1,
    kind,
    text,
    parts: [{ html: text, plain: text }],
  }) as never;

test("a fresh chat is on the dashboard; mirror progress/final and /stop move it; a form makes it waiting", async () => {
  h = await startHarness({ router: { ...dashOpts } });
  const { c, threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await waitFor(() => dash().includes("☕"), 3000, "idle dashboard");
  hook.send(hookMsg("progress"));
  await waitFor(() => dash().includes("⚡"), 3000, "working");
  hook.send(hookMsg("final"));
  await waitFor(() => dash().includes("☕"), 3000, "idle");
  hook.send(hookMsg("progress"));
  await waitFor(() => dash().includes("⚡"));
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "/stop" });
  await waitFor(() => dash().includes("☕"), 3000, "stop → idle");
  openQuestion(c, [{ question: "q?", header: "h", options: ["a", "b"] }]);
  await waitFor(() => dash().includes("❓"), 3000, "form → waiting");
  hook.send(hookMsg("prompt")); // answered in the terminal
  await waitFor(() => dash().includes("⚡") && !dash().includes("❓"));
});

test("a permission answered in the terminal: no ❓ forever, no false reminder", async () => {
  h = await startHarness({ router: { ...dashOpts } });
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => dash().includes("❓"), 3000, "waiting");
  hook.send(hookMsg("final"));
  await waitFor(() => !dash().includes("❓"), 3000, "released");
  await Bun.sleep(400);
  expect(sent().some((p) => p.text === REMINDER_TEXT)).toBe(false);
});

test("/resume (same pid, new session) keeps /mute and the chat on the dashboard", async () => {
  h = await startHarness({ router: { ...dashOpts } });
  const { threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "/mute" });
  await waitFor(() => sent().some((p) => p.text === "🔕 silenziato"));
  const c2 = await h.connect(1, h.project("a"), false);
  c2.send({
    type: "hello",
    v: 1,
    claudePid: 1,
    projectDir: h.project("a"),
    sessionId: "new-session",
  } as never);
  await c2.next("welcome");
  hook.send(hookMsg("final", "dopo resume"));
  await waitFor(() =>
    sent().some((p) => String(p.text).includes("dopo resume")),
  );
  expect(
    sent().find((p) => String(p.text).includes("dopo resume"))
      ?.disable_notification,
  ).toBe(true);
});

test("bound() reports the evicted entries so their holds can be released", async () => {
  const { bound } = await import("./buttons.ts");
  const m = new Map([
    [1, "a"],
    [2, "b"],
    [3, "c"],
  ]);
  const out: [number, string][] = [];
  bound(m, 2, (k, v) => out.push([k, v]));
  expect(out).toEqual([[1, "a"]]);
  expect([...m.keys()]).toEqual([2, 3]);
});

test("a permission answered in the terminal mid-turn is released by the next prompt", async () => {
  h = await startHarness({ router: { ...dashOpts } });
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => dash().includes("❓"), 3000, "waiting");
  hook.send(hookMsg("prompt")); // a blocked turn takes no new prompt: the dialog was answered
  await waitFor(() => !dash().includes("❓"), 3000, "released");
});

test("a chat that ended while its topic was being made leaves no dashboard entry", async () => {
  h = await startHarness({ router: dashOpts });
  h.tg.setDelay("createForumTopic", 150);
  const c = await h.connect(1, h.project("ghost"));
  await Bun.sleep(30);
  c.close(); // the connection is gone before the topic exists
  await Bun.sleep(500);
  expect(dash()).toBe("");
});

test("a status or peer mirror message or progress does not release a pending permission; a prompt does", async () => {
  h = await startHarness({ router: { ...dashOpts } });
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => dash().includes("❓"), 3000, "waiting");
  hook.send(hookMsg("status", "Bash")); // PostToolUse of a parallel tool
  hook.send(hookMsg("peer"));
  hook.send(hookMsg("progress")); // text before parallel tools
  await Bun.sleep(300);
  expect(dash().includes("❓")).toBe(true);
  hook.send(hookMsg("prompt"));
  await waitFor(() => !dash().includes("❓"), 3000, "released by prompt");
});

test("a new wanted icon after 5 failures gets a fresh set of retries", async () => {
  const u = unit();
  await u.st.init();
  u.failIcon(new Error("boom"));
  const s = u.sess(1);
  u.st.working(s);
  await u.advance(4000 + 20 * 60_000);
  const n = u.of("icon").length;
  expect(n).toBe(5);
  u.st.idle(s);
  await u.advance(4000 + 60_000);
  expect(u.of("icon").length).toBeGreaterThan(n + 1); // the attempt and at least one retry
});

test("dashboard shows «🔕 silenzio fino alle H:MM» only while quiet is on", async () => {
  let until: number | undefined = 1_000_000 + 3_600_000;
  const u = unit(undefined, { quietUntil: () => until });
  await u.st.init();
  u.st.working(u.sess(1, "alfa"));
  await u.advance(10_000);
  const h = new Date(until as number);
  const hhmm = `${String(h.getHours()).padStart(2, "0")}:${String(h.getMinutes()).padStart(2, "0")}`;
  expect(String(u.of("send")[0]?.a[1])).toContain(
    `\n🔕 silenzio fino alle ${hhmm}`,
  );
  until = undefined;
  u.st.idle(u.sess(1, "alfa"));
  await u.advance(70_000);
  expect(String(u.of("edit").at(-1)?.a[2])).not.toContain("🔕");
});
