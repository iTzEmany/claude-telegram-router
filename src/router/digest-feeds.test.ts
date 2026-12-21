import { afterEach, expect, test } from "bun:test";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { createCallbacks } from "./callbacks.ts";
import { createForms } from "./forms.ts";
import { createMirror } from "./mirror.ts";
import type { Session } from "./registry.ts";
import { createRing } from "./ring.ts";
import { emptyState } from "./state.ts";
import { createStats } from "./stats.ts";
import { createStatus } from "./status.ts";

// One feed call per sender (R-101); stuck.ts is covered by its own alert test through the router harness.
const rec = () => {
  const calls: string[] = [];
  return {
    calls,
    count: (_s: Session, k: string) => void calls.push(`count:${k}`),
    final: (_s: Session, line: string) => void calls.push(`final:${line}`),
    cost: (_s: Session, usd: number) => void calls.push(`cost:${usd}`),
  };
};
const s = { claudePid: 1, threadId: 7 } as Session;
const queue = { push: (f: () => unknown) => Promise.resolve(f()) } as never;
const wait = (ms = 30) => Bun.sleep(ms);
afterEach(stopOutboxes);

test("mirror feeds a final: count and first line", async () => {
  const d = rec();
  const ring = createRing();
  const m = createMirror(
    {
      outbox: testOutbox({
        sendMessage: async () => ({ message_id: 5 }),
        editMessageReplyMarkup: async () => true,
      }),
    },
    {
      onFinal: () => {},
      events: eventsOf(d, ring),
      ring,
    },
  );
  m.handle(s, { kind: "final", text: "first\nsecond", parts: [] } as never);
  await wait();
  expect(d.calls).toContain("count:final");
  expect(d.calls).toContain("final:first");
});

test("forms feed an opened form", async () => {
  const d = rec();
  const api = { sendMessage: async () => ({ message_id: 9 }) };
  const f = createForms(
    {
      api: api as never,
      queue,
      groupChatId: -1,
      outbox: testOutbox(api as never, { groupChatId: -1 }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      isLive: () => true,
      touch() {},
      sendInTopic: (_s, send) => send(7),
      events: eventsOf(d),
    },
  );
  f.openNative(s, "t1", [
    {
      question: "a",
      header: "",
      multiSelect: false,
      options: [{ label: "x" }, { label: "y" }],
    },
  ]);
  await wait();
  expect(d.calls).toEqual(["count:form"]);
  expect(f.openMids(s)).toEqual([{ mid: 9, n: 1 }]);
  f.stop();
});

test("stats feed cost and the 80% alert", async () => {
  const costs: number[] = [];
  const d = rec();
  const statsApi = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageText: async () => true,
    pinChatMessage: async () => true,
  };
  const st = createStats(
    {
      api: statsApi as never,
      queue,
      groupChatId: -1,
      outbox: testOutbox(statsApi, { groupChatId: -1 }),
    },
    {
      state: emptyState(),
      save() {},
      sendInTopic: (x, f) => f(x.threadId as number),
      editMs: 1,
      events: eventsOf(d),
      onCost: (_s, usd) => void costs.push(usd),
    },
  );
  st.handle(s, {
    type: "stats",
    v: 1,
    claudePid: 1,
    costUsd: 2,
    tokens: 1,
    contextPct: 90,
    windowSize: null,
  } as never);
  await wait();
  // the digest's spend now comes from costs.ts deltas (wire-chat), not from stats: stats only hands the cost on
  expect(costs).toEqual([2]);
  expect(d.calls).toEqual(expect.arrayContaining(["count:alert"]));
  expect(d.calls).not.toContain("cost:2");
  st.stop();
});

test("callbacks feed a permission request", async () => {
  const d = rec();
  const api = { sendMessage: async () => ({ message_id: 3 }) };
  const cb = createCallbacks(
    {
      api: api as never,
      queue,
      groupChatId: -1,
      outbox: testOutbox(api as never, { groupChatId: -1 }),
    },
    {
      allowFrom: new Set(),
      isLive: () => true,
      touch() {},
      events: eventsOf(d),
    },
  );
  await cb.permissionRequest(s, {
    type: "permission_request",
    request_id: "r",
    tool_name: "t",
    description: "d",
    input_preview: "{}",
  });
  expect(d.calls).toEqual(["count:permission"]);
});

test("status feeds the waiting reminder", async () => {
  const d = rec();
  const statusApi = {
    getForumTopicIconStickers: async () => [],
    editForumTopic: async () => true,
    editMessageText: async () => true,
    sendMessage: async () => ({ message_id: 1 }),
    pinChatMessage: async () => true,
  };
  const st = createStatus(
    {
      api: statusApi as never,
      queue: {
        push: (f: () => unknown) => Promise.resolve(f()),
        size: 0,
      } as never,
      groupChatId: -1,
      outbox: testOutbox(statusApi, { groupChatId: -1 }),
    },
    {
      state: emptyState(),
      save() {},
      debounceMs: 1,
      reminderMs: 10,
      events: eventsOf(d),
    },
  );
  st.hold(s, "f:1");
  await wait(80);
  expect(d.calls).toEqual(["count:reminder"]);
  st.stop();
});
