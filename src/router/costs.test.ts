import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { type Costs, createCosts } from "./costs.ts";

const tmp = () => join(tmpDir("costs-"), "costs.json");
const D = (day: number, h = 12, mon = 11) =>
  new Date(2026, mon, day, h).getTime();
const pad = (n: number) => String(n).padStart(2, "0");
const key = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const make = (path = tmp(), t = D(8)) => {
  let now = t;
  const c = createCosts({ bootMs: 0, path, now: () => now, debounceMs: 20 });
  return { c, path, set: (n: number) => (now = n) };
};
const feed = (c: Costs, pid: number, vals: number[], sid?: string) =>
  vals.map((v) => c.onStats("a · 1", pid, v, sid));
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const bads = (path: string) =>
  readdirSync(dirname(path)).filter((f) => f.startsWith("costs.json.bad"));
const file = (days: unknown[], pids: unknown[] = []) =>
  JSON.stringify({ v: 1, days, pids });

test.each([
  ["growing", [0, 1, 3, 3.5], 3.5],
  ["--resume baseline adds 0", [0.012, 0.0126], 0.0006],
  ["/clear drop adds the new value (no session id)", [0, 2, 0.5, 0.75], 2.75],
  ["no change", [1, 1, 1], 0],
])("deltas: %s", (_n, vals, total) => {
  const { c } = make();
  const r = feed(c, 1, vals);
  expect(r.at(-1)?.chatTotal).toBeCloseTo(total, 9);
  expect(r.at(-1)?.dayTotal).toBeCloseTo(total, 9);
});

test("session ids: same-session drop ignored, new session adds or baselines", () => {
  const { c } = make();
  const s = (v: number, sid: string) => c.onStats("a", 1, v, sid)?.chatTotal;
  expect(s(0, "s1")).toBe(0);
  expect(s(2, "s1")).toBe(2);
  expect(s(1, "s1")).toBe(2); // out of order: ignored, last stays 2
  expect(s(3, "s1")).toBe(3); // delta against last=2, not 1
  expect(s(0.5, "s2")).toBe(3.5); // /clear
  expect(s(9, "s3")).toBe(3.5); // new session above last: baseline
  expect(s(10, "s3")).toBe(4.5);
});

test("restart with persisted last: no re-add, no loss", () => {
  const a = make();
  feed(a.c, 1, [0, 1]);
  a.c.stop();
  const b = make(a.path);
  const r = b.c.onStats("a · 1", 1, 1.5);
  expect(r?.delta).toBeCloseTo(0.5, 9);
  expect(r?.chatTotal).toBeCloseTo(1.5, 9);
  expect(b.c.onStats("a · 1", 1, 1.5)?.delta).toBe(0);
});

test("pid records older than 24 h are dropped at load", () => {
  const path = tmp();
  const rec = (pid: number, at: number) => ({
    pid,
    last: 5,
    total: 5,
    chat: "a",
    at,
  });
  writeFileSync(
    path,
    file([], [rec(1, D(8) - 25 * 3_600_000), rec(2, D(8) - 3_600_000)]),
  );
  const { c } = make(path);
  expect(c.onStats("a", 1, 7)?.delta).toBe(0); // gone: baseline
  expect(c.onStats("a", 2, 7)?.delta).toBe(2);
});

test("pid records from before the system boot are dropped at load", () => {
  const path = tmp();
  const rec = (pid: number, at: number) => ({
    pid,
    last: 5,
    total: 5,
    chat: "a",
    at,
  });
  writeFileSync(
    path,
    file([], [rec(1, D(8) - 3 * 3_600_000), rec(2, D(8) - 3_600_000)]),
  );
  const c = createCosts({
    path,
    now: () => D(8),
    bootMs: D(8) - 2 * 3_600_000,
  });
  expect(c.onStats("a", 1, 7)?.delta).toBe(0); // process gone: baseline
  expect(c.onStats("a", 2, 7)?.delta).toBe(2);
});

test("corrupt file: renamed, empty, a second corruption gets its own name", () => {
  const path = tmp();
  writeFileSync(path, "{nope");
  expect(make(path).c.report().week).toBe(0);
  expect(bads(path)).toHaveLength(1);
  writeFileSync(path, file([{ day: "x", chats: [] }]));
  make(path, D(9));
  expect(bads(path)).toHaveLength(2);
});

test("unreadable file: left untouched, nothing written", () => {
  const path = tmp();
  writeFileSync(path, file([]));
  chmodSync(path, 0o000);
  try {
    if (process.getuid?.() === 0) return; // root reads anything
    const { c } = make(path);
    feed(c, 1, [0, 1]);
    c.stop();
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe(file([]));
    expect(bads(path)).toHaveLength(0);
  } finally {
    chmodSync(path, 0o600);
  }
});

test.each(["constructor", "__proto__", "toString"])(
  "chat named %s keeps its spend",
  (name) => {
    const a = make();
    a.c.onStats(name, 1, 0);
    a.c.onStats(name, 1, 2);
    a.c.stop();
    const b = make(a.path);
    expect(b.c.report().today).toEqual([[name, 2]]);
    expect(b.c.onStats(name, 1, 3)?.chatTotal).toBe(3);
  },
);

test.each([[Number.NaN], [Number.POSITIVE_INFINITY], [-1]])(
  "bad cost %p ignored",
  (v) => {
    const { c, path } = make();
    expect(c.onStats("a", 1, v)).toBeNull();
    c.stop();
    expect(existsSync(path)).toBe(false);
  },
);

test("non-finite clock ignored", () => {
  const { c } = make();
  expect(c.onStats("a", 1, 1, undefined, Number.NaN)).toBeNull();
  const bad = createCosts({ bootMs: 0, path: tmp(), now: () => Number.NaN });
  expect(bad.onStats("a", 1, 1)).toBeNull();
});

test("day roll at local midnight, report", () => {
  const { c, set } = make(tmp(), D(8, 23));
  c.onStats("a", 1, 0);
  c.onStats("a", 1, 1);
  set(D(9, 0));
  c.onStats("a", 1, 3);
  c.onStats("b", 2, 0);
  c.onStats("b", 2, 4);
  const r = c.report();
  expect(r.today).toEqual([
    ["b", 4],
    ["a", 2],
  ]);
  expect(r.todayTotal).toBe(6);
  expect(r.yesterday).toBe(1);
  expect(r.week).toBe(7);
});

test("week window: day 6 back in, day 7 back out", () => {
  const path = tmp();
  writeFileSync(
    path,
    file([
      { day: key(D(15)), chats: [["a", 1]] },
      { day: key(D(9)), chats: [["a", 10]] }, // 6 days back
      { day: key(D(8)), chats: [["a", 100]] }, // 7 days back
    ]),
  );
  const { c } = make(path, D(15));
  expect(c.report().week).toBe(11);
});

test("prune at load and by clock advance, 30 kept and 31 dropped", () => {
  const path = tmp();
  const at = D(31);
  const back = (n: number) => key(new Date(2026, 11, 31 - n).getTime());
  writeFileSync(
    path,
    file([
      { day: back(30), chats: [["a", 1]] },
      { day: back(31), chats: [["a", 1]] },
    ]),
  );
  const { c, set } = make(path, at);
  c.onStats("a", 1, 0);
  c.stop();
  expect(read(path).days.map((d: { day: string }) => d.day)).toEqual([
    back(30),
  ]);
  set(D(1, 12, 0) + 366 * 86_400_000); // far later, no reload
  c.onStats("a", 1, 0);
  c.stop();
  expect(read(path).days).toEqual([]);
});

test("prune counts local days across the DST change (TZ=Europe/Rome)", () => {
  const prev = process.env.TZ;
  process.env.TZ = "Europe/Rome";
  try {
    const path = tmp();
    // 2026-10-25 has 25 hours; 30 local days before 2026-11-24 is 10-25.
    const at = new Date(2026, 10, 24, 0, 30).getTime();
    writeFileSync(
      path,
      file([
        { day: "2026-10-25", chats: [["a", 1]] },
        { day: "2026-10-24", chats: [["a", 1]] },
      ]),
    );
    const { c } = make(path, at);
    c.onStats("a", 1, 0);
    c.stop();
    expect(read(path).days.map((d: { day: string }) => d.day)).toEqual([
      "2026-10-25",
    ]);
  } finally {
    process.env.TZ = prev;
  }
});

test("debounce writes once; stop flushes; nothing dirty writes nothing; no re-arm after stop", async () => {
  const { c, path } = make();
  c.stop();
  expect(existsSync(path)).toBe(false);
  const m = make();
  m.c.onStats("a", 1, 0);
  m.c.onStats("a", 1, 1);
  expect(existsSync(m.path)).toBe(false);
  await Bun.sleep(60);
  expect(read(m.path).pids[0].last).toBe(1);
  expect(statSync(m.path).mode & 0o777).toBe(0o600);
  const mtime = statSync(m.path).mtimeMs;
  m.c.stop(); // clean: no write
  expect(statSync(m.path).mtimeMs).toBe(mtime);
  m.c.onStats("a", 1, 2);
  m.c.stop();
  expect(read(m.path).pids[0].last).toBe(2);
  m.c.onStats("a", 1, 3); // after stop: no timer
  await Bun.sleep(60);
  expect(read(m.path).pids[0].last).toBe(2);
  expect(read(m.path).days[0].chats).toEqual([["a", 2]]);
});

test("endChat returns the total and drops the record", () => {
  const { c } = make();
  feed(c, 1, [0, 2, 3]);
  expect(c.endChat(1)).toBe(3);
  expect(c.endChat(1)).toBe(0);
  expect(c.onStats("a · 1", 1, 5)?.delta).toBe(0); // a new baseline
});

test("day flags: test-and-set, persisted across reload, reset on a new day, old files load", async () => {
  const m = make();
  m.c.onStats("a", 1, 0);
  expect(m.c.flagDay("cap80")).toBe(true);
  expect(m.c.flagDay("cap80")).toBe(false);
  m.c.stop();
  expect(read(m.path).days[0].flags).toEqual(["cap80"]);
  const again = createCosts({ bootMs: 0, path: m.path, now: () => D(8) });
  expect(again.flagDay("cap80")).toBe(false); // survived the restart
  expect(again.flagDay("cap100")).toBe(true);
  expect(again.flagDay("cap80", D(9))).toBe(true); // a new day starts clean
  again.stop();
  const old = tmp();
  writeFileSync(old, file([{ day: key(D(8)), chats: [["a", 1]] }]));
  const c = createCosts({ bootMs: 0, path: old, now: () => D(8) });
  expect(c.report().todayTotal).toBe(1);
  expect(c.flagDay("cap80")).toBe(true);
  c.stop();
});
