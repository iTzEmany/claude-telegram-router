import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createPermwatch, type PendingRequest } from "./permwatch.ts";
import type { Session } from "./registry.ts";

const fx = (n: string) =>
  readFileSync(
    new URL(`./fixtures/permwatch/${n}.txt`, import.meta.url),
    "utf8",
  );
const first = fx("dialog-first");
const second = fx("dialog-second");
const deny = fx("after-deny");
// the pane with the dialog gone and no denial on it (a tool still running, input box back)
const idle = deny.replace(/.*Interrupted.*\n/, "");
const moved = first
  .replace("❯ 1. Yes", "  1. Yes")
  .replace("   4. No", " ❯ 4. No");
const reflowed = first.replace(
  "Yes, and always allow access to /home/user/proj from this\n      project",
  "Yes, and always allow access to\n      /home/user/proj from this project",
);

const r1: PendingRequest = { seq: 1, tool: "Bash", needles: ["date > a.txt"] };
const r2: PendingRequest = { seq: 2, tool: "Bash", needles: ["uname > b.txt"] };
const plain = (seq: number): PendingRequest => ({ seq, tool: "Bash" }); // no text to match

function setup(screens: (string | undefined)[], pending: PendingRequest[]) {
  const s = { claudePid: 1 } as Session;
  const answered: number[] = [];
  const cancelled: number[] = [];
  let tick: () => unknown = () => {};
  let i = 0;
  let list = pending;
  const w = createPermwatch({
    registry: { all: () => [s] },
    pendingFor: () => list,
    onAnswered: (_s, seq) => {
      answered.push(seq);
      list = list.filter((r) => r.seq !== seq); // the router removes it from the pending list
    },
    onCancelled: (_s, seqs) => cancelled.push(...seqs),
    capture: async () => screens[Math.min(i++, screens.length - 1)],
    setInterval: (f) => {
      tick = f;
      return 1;
    },
    clearInterval: () => {},
  });
  w.start();
  return {
    w,
    s,
    answered,
    cancelled,
    ticks: async (n: number) => {
      for (let k = 0; k < n; k++) await tick();
    },
    setList: (l: PendingRequest[]) => {
      list = l;
    },
  };
}

test("Yes: the head's dialog, then the next request's dialog twice, answers the head only", async () => {
  const t = setup([first, second, second], [r1, r2]);
  await t.ticks(2);
  expect(t.answered).toEqual([]);
  await t.ticks(1);
  expect(t.answered).toEqual([1]);
  expect(t.cancelled).toEqual([]);
});

test("Yes, then a slow tool (idle pane for 10 s), then dialog 2: 1 answered, 2 kept", async () => {
  const t = setup(
    [first, idle, idle, idle, idle, second, second, second],
    [r1, r2],
  );
  await t.ticks(5);
  expect(t.answered).toEqual([]);
  expect(t.cancelled).toEqual([]);
  await t.ticks(3);
  expect(t.answered).toEqual([1]);
  expect(t.cancelled).toEqual([]);
});

test("No: «Interrupted» after the head's dialog answers it and cancels the rest", async () => {
  const t = setup(
    [first, deny, deny],
    [r1, r2, { seq: 3, tool: "Bash", needles: ["x"] }],
  );
  await t.ticks(2);
  expect(t.answered).toEqual([]);
  await t.ticks(1);
  expect(t.answered).toEqual([1]);
  expect(t.cancelled).toEqual([2, 3]);
});

test("a native AskUserQuestion dialog on screen is never read as a permission dialog (no needles)", async () => {
  const native = readFileSync(
    new URL("./fixtures/dialog/A-initial-80.txt", import.meta.url),
    "utf8",
  );
  const t = setup([native, native, first, first], [plain(1), plain(2)]);
  await t.ticks(4);
  expect(t.answered).toEqual([]);
});

test("an idle pane alone never cancels", async () => {
  const t = setup([first, idle, idle, idle, idle], [r1, r2]);
  await t.ticks(5);
  expect(t.answered).toEqual([]);
  expect(t.cancelled).toEqual([]);
});

test("a stale «Interrupted» already on screen is not a «No»", async () => {
  const stale = `${deny}\n${first}`; // an older denial scrolled above the dialog
  const t = setup([stale, deny, deny, deny], [r1, r2]);
  await t.ticks(4);
  expect(t.answered).toEqual([]);
});

test("cursor moved or text reflowed: still the same dialog, no answer (with and without needles)", async () => {
  for (const pending of [
    [r1, r2],
    [plain(1), plain(2)],
  ]) {
    const t = setup([first, moved, moved, reflowed, reflowed, first], pending);
    await t.ticks(6);
    expect(t.answered).toEqual([]);
  }
});

test("a single redraw or non-consecutive other dialogs keep the buttons", async () => {
  const t = setup([first, second, first, second, first], [r1, r2]);
  await t.ticks(5);
  expect(t.answered).toEqual([]);
});

test("Telegram answer, then the old dialog visible for one tick: request 2 is not marked", async () => {
  const t = setup([first, first, first, second, second, second], [r1, r2]);
  await t.ticks(1);
  t.setList([r2]); // answered in Telegram
  await t.ticks(5); // old dialog (not request 2's), then dialog 2
  expect(t.answered).toEqual([]);
  // the same without text to match: the first capture after a head change is ignored
  const u = setup([first, first, second, second, second], [plain(1), plain(2)]);
  await u.ticks(1);
  u.setList([plain(2)]);
  await u.ticks(4);
  expect(u.answered).toEqual([]);
});

test("answered before the first poll: another request's dialog alone proves nothing (head never seen)", async () => {
  const t = setup([second, second], [r1, r2]);
  await t.ticks(2);
  expect(t.answered).toEqual([]);
});

test("unreadable pane changes nothing; no pending: no answer; drop forgets", async () => {
  const t = setup([first, undefined, undefined, second, second], [r1, r2]);
  await t.ticks(3);
  expect(t.answered).toEqual([]);
  t.w.drop(t.s);
  await t.ticks(2); // starts over: dialog 2 is "another" but the head was never seen
  expect(t.answered).toEqual([]);
  const n = setup([first, second, second], []);
  await n.ticks(3);
  expect(n.answered).toEqual([]);
});

const e1: PendingRequest = {
  seq: 1,
  tool: "Edit",
  needles: ["old_a -> new_a"],
};
const e2: PendingRequest = { seq: 2, tool: "Edit", needles: ["new_b"] };

test("Edit-like: request 2's text inside request 1's dialog never marks the head without seeing it", async () => {
  const diff = first.replace("date > a.txt", "old_a -> new_a and new_b");
  const t = setup([diff, diff, diff, diff], [e1, e2]);
  await t.ticks(4);
  expect(t.answered).toEqual([]);
  // only request 2's needle on screen, head's dialog never seen: nothing
  const u = setup([second, second, second], [r1, r2]);
  await u.ticks(3);
  expect(u.answered).toEqual([]);
});

test("turn end while a dialog is still shown: nothing marked", async () => {
  const t = setup([first, first, first, first], [r1, r2]);
  await t.ticks(1);
  t.w.turnEnded(t.s);
  await t.ticks(3);
  expect(t.answered).toEqual([]);
});

test("turn end then two idle captures: every pending request is marked; one idle capture is not enough", async () => {
  const t = setup([first, idle, first, idle, idle], [r1, r2]);
  await t.ticks(1);
  t.w.turnEnded(t.s);
  await t.ticks(3); // idle, dialog (resets), idle
  expect(t.answered).toEqual([]);
  await t.ticks(1);
  expect(t.answered).toEqual([1, 2]);
});

test("a request created after the turn end is not resolved by it", async () => {
  const t = setup([idle, idle, idle, idle], [r1]);
  t.w.turnEnded(t.s);
  t.setList([r1, r2]);
  await t.ticks(4);
  expect(t.answered).toEqual([1]);
});

test("shows: only a permission dialog carrying one of the needles proves a re-sent request", async () => {
  const native = readFileSync(
    new URL("./fixtures/dialog/A-initial-80.txt", import.meta.url),
    "utf8",
  );
  const t = setup([first, first, first, idle, native, "$ ls\n", undefined], []);
  expect(await t.w.shows(t.s, ["date > a.txt"])).toBe(true);
  expect(await t.w.shows(t.s, ["nope", "date > a.txt"])).toBe(true); // some, not every
  expect(await t.w.shows(t.s, ["uname > b.txt"])).toBe(false); // another request's dialog
  expect(await t.w.shows(t.s, ["date > a.txt"])).toBe(false); // idle pane
  expect(await t.w.shows(t.s, ["Pick a color"])).toBe(false); // a native question is no permission dialog
  expect(await t.w.shows(t.s, ["ls"])).toBe(false); // plain shell
  expect(await t.w.shows(t.s, ["date > a.txt"])).toBe(false); // unreadable
  expect(await t.w.shows(t.s, [])).toBe(false); // nothing to prove it by
});

test("shows: a hung pane read gives up after the timeout", async () => {
  const w = createPermwatch({
    registry: { all: () => [] },
    pendingFor: () => [],
    onAnswered() {},
    capture: () => new Promise<string>(() => {}),
    readTimeoutMs: 5,
  });
  expect(await w.shows({ claudePid: 1 } as Session, ["x y z"])).toBe(false);
});
