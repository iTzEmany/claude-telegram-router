import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import {
  appendEnded,
  emptyState,
  loadState,
  pruneEnded,
  type RouterState,
  saveState,
} from "./state.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = tmpDir("state-");
  path = join(dir, "state.json");
  spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const corrupt = () => readdirSync(dir).filter((f) => f.includes(".corrupt-"));

test("missing file gives empty state and creates nothing", () => {
  expect(loadState(path)).toEqual(emptyState());
  expect(readdirSync(dir)).toEqual([]);
});

test.each([
  ["unparsable", "{not json"],
  ["wrong version", JSON.stringify({ v: 2, topics: [] })],
  [
    "topic without threadId",
    JSON.stringify({
      v: 1,
      topics: [{ root: "/a", base: "a", n: 1, name: "a", open: true }],
    }),
  ],
])("%s is moved aside and gives empty state", (_n, content) => {
  writeFileSync(path, content);
  expect(loadState(path)).toEqual(emptyState());
  expect(existsSync(path)).toBe(false);
  const moved = corrupt();
  expect(moved).toHaveLength(1);
  expect(moved[0]).toMatch(/^state\.json\.corrupt-\d+$/);
});

test("save/load round trip, mode 0600, no tmp left", () => {
  const s: RouterState = {
    v: 1,
    topics: [
      {
        root: "/p/a",
        base: "a",
        n: 2,
        name: "a 2",
        threadId: 7,
        open: true,
        claudePid: 42,
      },
    ],
  };
  saveState(path, s);
  expect(loadState(path)).toEqual(s);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("statsMessageId is optional: an old file parses, a set id round-trips", () => {
  const rec = {
    root: "/p",
    base: "p",
    n: 1,
    name: "p",
    threadId: 3,
    open: true,
  };
  writeFileSync(path, JSON.stringify({ v: 1, topics: [rec] }));
  expect(loadState(path).topics[0]).toEqual(rec);
  const s: RouterState = { v: 1, topics: [{ ...rec, statsMessageId: 99 }] };
  saveState(path, s);
  expect(loadState(path)).toEqual(s);
});

test("dashboardMessageId is optional: an old file parses, a set id round-trips", () => {
  writeFileSync(path, JSON.stringify({ v: 1, topics: [] }));
  expect(loadState(path)).toEqual({ v: 1, topics: [] });
  const s: RouterState = { v: 1, topics: [], dashboardMessageId: 5 };
  saveState(path, s);
  expect(loadState(path)).toEqual(s);
});

test("a wrong-typed dashboardMessageId is ignored, the topics survive", () => {
  const rec = {
    root: "/p",
    base: "p",
    n: 1,
    name: "p",
    threadId: 3,
    open: true,
  };
  writeFileSync(
    path,
    JSON.stringify({ v: 1, topics: [rec], dashboardMessageId: "x" }),
  );
  expect(loadState(path)).toEqual({ v: 1, topics: [rec] });
});

test("unreadable valid file throws and stays in place (not treated as corrupt)", () => {
  saveState(path, { v: 1, topics: [] });
  chmodSync(path, 0o000);
  expect(() => loadState(path)).toThrow();
  chmodSync(path, 0o600);
  expect(existsSync(path)).toBe(true);
  expect(corrupt()).toEqual([]);
});

const topic = (o: object) => ({
  root: "/a",
  base: "a",
  n: 1,
  name: "a",
  threadId: 1,
  open: true,
  ...o,
});
test.each([
  [
    "duplicate threadId",
    [topic({}), topic({ root: "/b", base: "b", name: "b" })],
  ],
  ["duplicate (base, n)", [topic({}), topic({ root: "/b", threadId: 2 })]],
  ["oversized root", [topic({ root: "/".repeat(4097) })]],
])("%s is corrupt", (_n, topics) => {
  writeFileSync(path, JSON.stringify({ v: 1, topics }));
  expect(loadState(path)).toEqual(emptyState());
  expect(corrupt()).toHaveLength(1);
});

const soon = Date.now() + 3_600_000;
test("quietUntil round-trips; an old file without it loads; a bad value is dropped", () => {
  const st: RouterState = { ...emptyState(), quietUntil: soon };
  saveState(path, st);
  expect(loadState(path).quietUntil).toBe(soon);
  expect(readdirSync(dir)).toEqual(["state.json"]); // atomic: no tmp left
  writeFileSync(path, JSON.stringify({ v: 1, topics: [] }));
  expect(loadState(path).quietUntil).toBeUndefined();
  writeFileSync(path, JSON.stringify({ v: 1, topics: [], quietUntil: "x" }));
  expect(loadState(path)).toEqual(emptyState());
  expect(corrupt()).toEqual([]);
});

test("a quietUntil beyond 24 h is ignored at load", () => {
  writeFileSync(
    path,
    JSON.stringify({
      v: 1,
      topics: [],
      quietUntil: Date.now() + 48 * 3_600_000,
    }),
  );
  expect(loadState(path).quietUntil).toBeUndefined();
  writeFileSync(
    path,
    JSON.stringify({ v: 1, topics: [], quietUntil: Date.now() + 3_600_000 }),
  );
  expect(loadState(path).quietUntil).toBeGreaterThan(Date.now());
});

const row = (n: number) => ({
  threadId: n,
  name: `p · ${n}`,
  startedAt: 1,
  endedAt: 2,
  how: "chiusa" as const,
  costUsd: 0.5,
});

test("ended: an old file loads unchanged; a bad list is tolerated; another day empties it", () => {
  writeFileSync(path, JSON.stringify({ v: 1, topics: [] }));
  expect(loadState(path)).toEqual(emptyState());
  writeFileSync(path, JSON.stringify({ v: 1, topics: [], ended: "x" }));
  const err = spyOn(process.stderr, "write").mockImplementation(() => true);
  expect(loadState(path).ended).toBeUndefined();
  expect(err.mock.calls.join("")).toContain("state.ended_ignored");
  const now = Date.now();
  const s = emptyState();
  appendEnded(s, row(1), now);
  saveState(path, s);
  expect(loadState(path).ended).toEqual([row(1)]);
  s.endedDay = "2000-01-01";
  saveState(path, s);
  expect(loadState(path).ended).toBeUndefined();
  expect(loadState(path).endedDay).toBeUndefined();
});

test("ended: append rolls the day, keeps 20 newest first", () => {
  const s: RouterState = emptyState();
  const day = new Date(2026, 11, 8, 12).getTime();
  for (let i = 1; i <= 22; i++) appendEnded(s, row(i), day);
  expect(s.ended).toHaveLength(20);
  expect(s.ended?.map((e) => e.threadId).slice(0, 2)).toEqual([22, 21]);
  expect(s.ended?.at(-1)?.threadId).toBe(3);
  appendEnded(s, row(99), day + 86_400_000);
  expect(s.ended).toEqual([row(99)]);
  expect(pruneEnded(s, day + 86_400_000)).toEqual([row(99)]);
  expect(pruneEnded(s, day + 2 * 86_400_000)).toEqual([]);
});

test("ended: the same chat appended twice keeps one row", () => {
  const s = emptyState();
  appendEnded(s, row(1));
  appendEnded(s, { ...row(1), how: "caduta" });
  appendEnded(s, { ...row(1), startedAt: 9 });
  expect(s.ended?.map((e) => [e.threadId, e.startedAt, e.how])).toEqual([
    [1, 9, "chiusa"],
    [1, 1, "caduta"],
  ]);
});

test("restartAsked is optional: an old file parses, a marker round-trips, a bad one is ignored", () => {
  writeFileSync(path, JSON.stringify({ v: 1, topics: [] }));
  expect(loadState(path).restartAsked).toBeUndefined();
  const s: RouterState = { v: 1, topics: [], restartAsked: { at: 123 } };
  saveState(path, s);
  expect(loadState(path)).toEqual(s);
  writeFileSync(path, JSON.stringify({ v: 1, topics: [], restartAsked: "x" }));
  expect(loadState(path)).toEqual({ v: 1, topics: [] });
  s.restartAsked = undefined;
  saveState(path, s);
  expect(JSON.parse(readFileSync(path, "utf8")).restartAsked).toBeUndefined();
});
