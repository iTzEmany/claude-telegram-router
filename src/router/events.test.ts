import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import type { RouterCtx } from "./context.ts";
import { createEvents } from "./events.ts";
import { createMirror } from "./mirror.ts";
import type { Session } from "./registry.ts";
import { createRing, type Kind } from "./ring.ts";
import { emptyState } from "./state.ts";
import { createStats } from "./stats.ts";
import { runTool } from "./tools.ts";

// One table over every router event kind: what reaches the digest and whether it rings, through today's real callers.
// Phase 19 points the same rows at `events.emit(kind, s)`; `run` is the only thing that changes.
type Outcome = {
  counts: string[]; // digest.count kinds, in order
  rang: boolean;
  noted: number; // quiet.note() calls (events with no chat)
};
type Row = {
  name: string;
  run: (quiet: boolean) => Promise<Outcome>;
  counts: string[];
  rings: { open: boolean; quiet: boolean }; // R-100 outcome with no quiet / under /silenzio
  noted?: number; // under quiet only
};

const flag = (p: unknown) =>
  (p as { disable_notification?: boolean }).disable_notification;
const quietUntil = (quiet: boolean) => ({
  quietUntil: () => (quiet ? Date.now() + 60_000 : undefined),
});
const feed = () => {
  const counts: string[] = [];
  const calls: unknown[][] = []; // every digest call, in order
  return {
    counts,
    calls,
    digest: {
      count: (_s: Session, k: string) => {
        counts.push(k);
        calls.push(["count", k]);
      },
      final: (_s: Session, line: string, id?: number) =>
        void calls.push(["final", line, id]),
      milestone: (_s: Session, text: string, id?: number) =>
        void calls.push(["milestone", text, id]),
      cost: (_s: Session, usd: number) => void calls.push(["cost", usd]),
    },
  };
};
const queue = { push: (f: () => unknown) => Promise.resolve(f()) } as never;
const sendSpy = () => {
  const sent: unknown[] = [];
  return {
    sent,
    api: {
      sendMessage: async (_c: number, _t: string, o: unknown) => {
        sent.push(o);
        return { message_id: 100 + sent.length };
      },
      editMessageText: async () => true,
      editMessageReplyMarkup: async () => true,
      pinChatMessage: async () => true,
    } as never,
  };
};
let pid = 100;
const sess = () => ({ claudePid: ++pid, threadId: 7 }) as Session;

const mirrorFinal: Row["run"] = async (quiet) => {
  const f = feed();
  const { sent, api } = sendSpy();
  const ring = createRing(quietUntil(quiet));
  const m = createMirror(
    { outbox: testOutbox(api) },
    {
      onFinal: () => {},
      events: eventsOf(f.digest, ring),
      ring,
    },
  );
  m.handle(sess(), {
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind: "final",
    text: "done",
    parts: [{ html: "done", plain: "done" }],
  } as never);
  await waitFor(() => sent.length === 1);
  return { counts: f.counts, rang: flag(sent[0]) === false, noted: 0 };
};

const milestone =
  (kind: string): Row["run"] =>
  async (quiet) => {
    const f = feed();
    const { sent, api } = sendSpy();
    const ctx = {
      api,
      queue,
      groupChatId: 1,
      stateDir: tmpDir("ev-"),
      ownership: { addMessage() {}, hasMessage: () => true },
      outbox: testOutbox(api),
    } as unknown as RouterCtx;
    const r = await runTool(
      ctx,
      sess(),
      {
        type: "tool",
        id: "c",
        name: "reply",
        args: { chat_id: "1", text: "x", milestone: { kind, text: "x" } },
      },
      { events: eventsOf(f.digest, createRing(quietUntil(quiet))) },
    );
    expect(r.ok).toBe(true);
    return { counts: f.counts, rang: flag(sent[0]) === false, noted: 0 };
  };

const statsAlert: Row["run"] = async (quiet) => {
  const f = feed();
  const { sent, api } = sendSpy();
  const st = createStats(
    {
      api,
      queue,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      state: emptyState(),
      save() {},
      sendInTopic: (x, send) => send(x.threadId as number),
      editMs: 1,
      events: eventsOf(f.digest, createRing(quietUntil(quiet))),
    },
  );
  st.handle(sess(), {
    type: "stats",
    v: 1,
    claudePid: pid,
    costUsd: 2,
    tokens: 1,
    contextPct: 90,
    windowSize: null,
  } as never);
  // the alert is the first send, the stats message follows
  await waitFor(() => sent.length >= 1);
  st.stop();
  return { counts: f.counts, rang: flag(sent[0]) === false, noted: 0 };
};

// The PC notifier is wired inside router.ts: run the real router with a low battery.
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  await stopOutboxes();
});
const pcAlert: Row["run"] = async (quiet) => {
  const proc = tmpDir("ev-p-");
  const sys = tmpDir("ev-s-");
  writeFileSync(
    join(proc, "meminfo"),
    "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n",
  );
  const bat = join(sys, "class/power_supply/BAT0");
  mkdirSync(bat, { recursive: true });
  writeFileSync(join(bat, "type"), "Battery\n");
  // reads "100" until quiet is applied, then "5": the loop re-reads it on every check
  writeFileSync(join(bat, "capacity"), "100\n");
  writeFileSync(join(bat, "status"), "Discharging\n");
  const GB = 1e9;
  h = await startHarness({
    router: {
      pc: {
        procRoot: proc,
        sysRoot: sys,
        sleep: async () => {},
        which: () => null,
        vitals: async () => [],
        disk: async () => ({ free: 50 * GB, total: 200 * GB, dev: 1 }),
        alertMs: 20,
      },
    },
  });
  const sent = () => h?.tg.callsOf("sendMessage") ?? [];
  const find = (t: string) => sent().find((m) => String(m.text).includes(t));
  if (quiet) {
    h.tg.message({ chatId: GROUP, fromId: USER, text: "/silenzio 30m" });
    await waitFor(() => find("fino alle") !== undefined);
  }
  writeFileSync(join(bat, "capacity"), "5\n");
  await waitFor(() => find("Batteria scarica") !== undefined);
  const rang = flag(find("Batteria scarica")) === false;
  let noted = 0;
  if (quiet) {
    // quiet.note() shows in the end digest: «Silenzio finito · N avvisi del PC», ringing
    h.tg.message({ chatId: GROUP, fromId: USER, text: "/silenzio off" });
    await waitFor(() => find("Silenzio finito") !== undefined);
    noted = Number(
      / · (\d+) avvis/.exec(String(find("Silenzio finito")?.text))?.[1],
    );
  }
  return { counts: [], rang, noted };
};

const TABLE: Row[] = [
  {
    name: "mirror final",
    run: mirrorFinal,
    counts: ["final"],
    rings: { open: true, quiet: false },
  },
  {
    name: "milestone ci_red",
    run: milestone("ci_red"),
    counts: ["milestone"],
    rings: { open: true, quiet: false },
  },
  {
    name: "milestone pr",
    run: milestone("pr"),
    counts: ["milestone"],
    rings: { open: false, quiet: false },
  },
  {
    name: "milestone blocked",
    run: milestone("blocked"),
    counts: ["milestone"],
    rings: { open: true, quiet: true },
  },
  {
    name: "stats context alert",
    run: statsAlert,
    counts: ["alert"],
    rings: { open: true, quiet: false },
  },
  {
    name: "pc_alert",
    run: pcAlert,
    counts: [], // not a digest kind: quiet counts it itself
    rings: { open: true, quiet: true },
    noted: 1,
  },
];

// The same kinds straight through `emit`: the counts and the ring come from events.ts alone.
const EMIT: {
  name: string;
  kind: Kind;
  counts: string[];
  rings: Row["rings"];
  noted?: number;
}[] = [
  {
    name: "final",
    kind: "final",
    counts: ["final"],
    rings: { open: true, quiet: false },
  },
  {
    name: "peer_final",
    kind: "peer_final",
    counts: ["final"],
    rings: { open: false, quiet: false },
  },
  {
    name: "form",
    kind: "form",
    counts: ["form"],
    rings: { open: true, quiet: false },
  },
  {
    name: "milestone_pr",
    kind: "milestone_pr",
    counts: ["milestone"],
    rings: { open: false, quiet: false },
  },
  {
    name: "milestone",
    kind: "milestone",
    counts: ["milestone"],
    rings: { open: true, quiet: false },
  },
  {
    name: "milestone_blocked",
    kind: "milestone_blocked",
    counts: ["milestone"],
    rings: { open: true, quiet: true },
  },
  {
    name: "context_warning",
    kind: "context_warning",
    counts: ["alert"],
    rings: { open: true, quiet: false },
  },
  {
    name: "cost_warning",
    kind: "cost_warning",
    counts: ["alert"],
    rings: { open: false, quiet: false },
  },
  {
    name: "cost_cap",
    kind: "cost_cap",
    counts: ["alert"],
    rings: { open: true, quiet: true },
  },
  {
    name: "permission",
    kind: "permission",
    counts: ["permission"],
    rings: { open: true, quiet: true },
  },
  {
    name: "reminder",
    kind: "reminder",
    counts: ["reminder"],
    rings: { open: true, quiet: true },
  },
  {
    name: "stuck",
    kind: "stuck",
    counts: ["stuck"],
    rings: { open: true, quiet: true },
  },
  {
    name: "pc_alert",
    kind: "pc_alert",
    counts: [],
    rings: { open: true, quiet: true },
    noted: 1,
  },
  {
    name: "silent",
    kind: "silent",
    counts: [],
    rings: { open: false, quiet: false },
  },
];
for (const row of EMIT)
  for (const quiet of [false, true])
    test(`emit ${row.name}${quiet ? " under quiet" : ""}: digest count and ring outcome`, () => {
      const f = feed();
      let noted = 0;
      const ev = createEvents({
        digest: f.digest as never,
        ring: createRing(quietUntil(quiet)),
        quiet: { note: () => void noted++ },
      });
      const { rings } = ev.emit(row.kind as "final", sess(), {
        text: "t",
        line: "l",
      });
      expect(f.counts).toEqual(row.counts);
      expect(rings).toBe(quiet ? row.rings.quiet : row.rings.open);
      expect(noted).toBe(row.noted ?? 0); // quiet.note() decides for itself whether it is quiet
    });

for (const row of TABLE)
  for (const quiet of [false, true])
    test(`event ${row.name}${quiet ? " under quiet" : ""}: digest count and ring outcome`, async () => {
      const o = await row.run(quiet);
      expect(o.counts).toEqual(row.counts);
      expect(o.rang).toBe(quiet ? row.rings.quiet : row.rings.open);
      expect(o.noted).toBe(quiet ? (row.noted ?? 0) : 0);
    });

// Digest payloads and their order, straight through `emit`.
const plain = () => {
  const f = feed();
  return {
    f,
    ev: createEvents({
      digest: f.digest as never,
      ring: createRing(),
      quiet: { note() {} },
    }),
  };
};
test("emit final: count, then the first line with the message id; finalSent adds the posted id", () => {
  const { f, ev } = plain();
  ev.emit("final", sess(), { line: "l", messageId: 5 });
  ev.finalSent(sess(), "l2", 9);
  expect(f.calls).toEqual([
    ["count", "final"],
    ["final", "l", 5],
    ["final", "l2", 9],
  ]);
});
test("emit milestone: text and message id, then the count; cost passes through", () => {
  const { f, ev } = plain();
  ev.emit("milestone", sess(), { text: "t", messageId: 7 });
  ev.cost(sess(), 1.5);
  expect(f.calls).toEqual([
    ["milestone", "t", 7],
    ["count", "milestone"],
    ["cost", 1.5],
  ]);
});
test("emit pc_alert without a session notes quiet, rings and touches no digest", () => {
  const f = feed();
  let noted = 0;
  const ev = createEvents({
    digest: f.digest as never,
    ring: createRing(),
    quiet: { note: () => void noted++ },
  });
  expect(ev.emit("pc_alert")).toEqual({ rings: true });
  expect(noted).toBe(1);
  expect(f.calls).toEqual([]);
});

// The through-caller mutants: the session reaches the ring, the message id reaches the digest.
const muted = createRing({ isMuted: () => true });
const toolCtx = (api: unknown) =>
  ({
    api,
    queue,
    groupChatId: 1,
    stateDir: tmpDir("ev-"),
    ownership: { addMessage() {}, hasMessage: () => true },
    outbox: testOutbox(api),
  }) as unknown as RouterCtx;
const tool = (args: unknown) =>
  ({ type: "tool", id: "c", name: "reply", args }) as never;
test("tools: a milestone on a muted chat does not ring and the digest gets its text and message id", async () => {
  const f = feed();
  const { sent, api } = sendSpy();
  const r = await runTool(
    toolCtx(api),
    sess(),
    tool({ chat_id: "1", text: "x", milestone: { kind: "ci_red", text: "x" } }),
    { events: eventsOf(f.digest, muted) },
  );
  expect(r.ok).toBe(true);
  expect(flag(sent[0])).toBe(true);
  expect(f.calls).toEqual([
    ["milestone", "x", 101],
    ["count", "milestone"],
  ]);
});
test("tools: a reply counts as a final with its first line and last message id", async () => {
  const f = feed();
  const { sent, api } = sendSpy();
  await runTool(
    toolCtx(api),
    sess(),
    tool({ chat_id: "1", text: "first\nsecond" }),
    { events: eventsOf(f.digest, muted) },
  );
  expect(flag(sent[0])).toBe(true);
  expect(f.calls).toEqual([
    ["count", "final"],
    ["final", "first", 101],
  ]);
});
test("stats: the context warning on a muted chat does not ring", async () => {
  const f = feed();
  const { sent, api } = sendSpy();
  const st = createStats(
    {
      api,
      queue,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      state: emptyState(),
      save() {},
      sendInTopic: (x, send) => send(x.threadId as number),
      editMs: 1,
      events: eventsOf(f.digest, muted),
    },
  );
  st.handle(sess(), {
    type: "stats",
    v: 1,
    claudePid: pid,
    costUsd: 2,
    tokens: 1,
    contextPct: 90,
    windowSize: null,
  } as never);
  await waitFor(() => sent.length >= 1);
  st.stop();
  expect(flag(sent[0])).toBe(true);
  expect(f.calls).toEqual([["count", "alert"]]); // the spend reaches the digest from wire-chat, not from stats
});
test("mirror: the posted final's message id reaches digest.final", async () => {
  const f = feed();
  const { api } = sendSpy();
  const ring = createRing();
  const m = createMirror(
    { outbox: testOutbox(api) },
    {
      onFinal: () => {},
      events: eventsOf(f.digest, ring),
      ring,
    },
  );
  m.handle(sess(), {
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind: "final",
    text: "done\nmore",
    parts: [{ html: "done", plain: "done" }],
  } as never);
  await waitFor(() => f.calls.length === 3); // the mid arrives when the outbox settles the send
  expect(f.calls).toEqual([
    ["count", "final"],
    ["final", "done", undefined],
    ["final", "done", 101],
  ]);
});
