import { expect, test } from "bun:test";
import { Registry, type Session } from "./registry.ts";
import {
  createSessionRegistry,
  createSessions,
  lateRegistry,
} from "./sessions.ts";
import { emptyState } from "./state.ts";

const s = (pid: number, topicName: string | null): Session =>
  ({ claudePid: pid, topicName }) as unknown as Session;

test("liveChats: named live sessions in registry order; unnamed and non-live (grace/ended) dropped", () => {
  const a = s(1, "a");
  const unnamed = s(2, null);
  const grace = s(3, "grace");
  const b = s(4, "b");
  const live = new Set([a, unnamed, b]);
  const reg = {
    all: () => [a, unnamed, grace, b],
    isLive: (x: Session) => live.has(x),
  } as unknown as Registry;
  const got = lateRegistry(() => reg).liveChats();
  expect(got.map((x) => x.claudePid)).toEqual([1, 4]);
  expect(got[0] as Session).toBe(a);
  expect(lateRegistry(() => undefined).liveChats()).toEqual([]);
});

// Ends a session through the registry and returns what was recorded and the call order.
function endWith(
  reason: "bye" | "timeout" | "dead",
  st: "idle" | "working" | "waiting" | "stuck" | undefined,
  save: () => void = () => {},
  label?: string,
) {
  const calls: string[] = [];
  const state = emptyState();
  if (label)
    state.topics.push({
      root: "/p",
      base: "p",
      n: 1,
      name: "p · 1",
      threadId: 5,
      open: true,
      claudePid: 7,
      label,
    });
  const reg = createSessionRegistry({
    isAlive: () => reason !== "dead",
    digest: { ended: () => {} },
    ownership: { drop: () => {} },
    status: { drop: () => {}, stateOf: () => st },
    topics: {
      labelOf: (id: number) =>
        state.topics.find((t) => t.threadId === id)?.label,
      release: async () => {
        calls.push(`release:${state.ended?.length ?? 0}`);
      },
    },
    dropSessionState: (_s: unknown, chatEnded?: boolean) => {
      calls.push(chatEnded ? "drop" : "drop-no-end");
      return 1.5;
    },
    state,
    save: () => {
      calls.push("save");
      save();
    },
    now: () => new Date(2026, 11, 8, 15, 0).getTime(),
  } as unknown as Parameters<typeof createSessionRegistry>[0]);
  const conn = { send() {}, close() {} } as never;
  if (reason === "dead") {
    reg.restore([
      { claudePid: 7, threadId: 5, topicName: "p · 1", projectDir: "/p" },
    ]);
  } else {
    const { session } = reg.hello(conn, {
      claudePid: 7,
      projectDir: "/p",
    } as never);
    reg.setTopic(7, 5, "p · 1");
    session.startedAt = 42;
    if (reason === "bye") reg.bye(conn);
    else {
      reg.disconnected(conn);
      reg.stop();
      (reg as unknown as { end(s: unknown, r: string): void }).end(
        session,
        "timeout",
      );
    }
  }
  return { ended: state.ended, calls };
}

test.each([
  ["bye", "idle", "finita"],
  ["bye", "working", "interrotta"],
  ["bye", "waiting", "interrotta"],
  ["bye", "stuck", "interrotta"],
  ["timeout", "idle", "caduta"],
  ["bye", undefined, "chiusa"],
  ["dead", undefined, "caduta"],
  ["dead", "working", "caduta"],
] as const)("onEnd %s with state %s -> %s", (reason, st, how) => {
  const { ended } = endWith(reason, st);
  expect(ended?.[0]).toMatchObject({ threadId: 5, name: "p · 1", how });
});

test("onEnd: the ended row gets the cost from dropSessionState and is saved before topics.release", () => {
  const { ended, calls } = endWith("bye", "idle");
  expect(ended?.[0]).toMatchObject({ costUsd: 1.5, startedAt: 42 });
  expect(calls).toEqual(["drop", "save", "release:1"]);
});

test("onEnd: a failing save still releases the topic", () => {
  const { calls } = endWith("bye", "idle", () => {
    throw new Error("disk full");
  });
  expect(calls).toEqual(["drop", "save", "release:1"]);
});

test("a same-pid /resume drops state without ending the cost record; the real end does", async () => {
  const drops: (boolean | undefined)[] = [];
  const reg = new Registry({ onEnd: () => {}, isAlive: () => true });
  const sessions = createSessions({
    ctx: {},
    registry: reg,
    topics: { assign: async () => ({ threadId: 5, name: "p · 1" }) },
    refuse: () => {},
    status: { idle: () => {} },
    topicSend: { welcome: () => {}, recreate: async () => false },
    dropSessionState: (_s: unknown, chatEnded?: boolean) => {
      drops.push(chatEnded);
      return 0;
    },
  } as unknown as Parameters<typeof createSessions>[0]);
  const conn = { send() {}, close() {} } as never;
  const hello = (sessionId: string) =>
    sessions.dispatch(conn, {
      type: "hello",
      claudePid: 7,
      sessionId,
      projectDir: "/p",
    } as never);
  hello("a");
  await new Promise((r) => setTimeout(r, 10));
  hello("b");
  await new Promise((r) => setTimeout(r, 10));
  expect(drops).toEqual([undefined]);
});

test("onEnd: the ended row keeps the topic label", () => {
  expect(endWith("bye", "idle", undefined, "auth").ended?.[0]?.label).toBe(
    "auth",
  );
  expect(endWith("bye", "idle").ended?.[0]?.label).toBeUndefined();
});
