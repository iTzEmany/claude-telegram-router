import { expect, test } from "bun:test";
import { visibleLength } from "../shared/text.ts";
import { createDigest, firstLine } from "./digest.ts";
import type { Session } from "./registry.ts";

const sess = (n: number, name = `chat${n}`): Session => ({
  claudePid: n,
  projectDir: `/p/${name}`,
  conn: null,
  threadId: 10 + n,
  topicName: name,
  startedAt: 0,
  lastActivity: 0,
});
const mk = () => {
  let t = 1000;
  const d = createDigest({ now: () => t++, groupChatId: -1001234 });
  return d;
};

// Baselines move only through commit(), as the router does once every part landed.
const take = (
  d: ReturnType<typeof createDigest>,
  scope: Parameters<ReturnType<typeof createDigest>["render"]>[0],
) => {
  const r = d.render(scope);
  r.commit();
  return r;
};

test("baselines move per scope", () => {
  const d = mk();
  const a = sess(1);
  const b = sess(2);
  for (const s of [a, b]) {
    d.count(s, "final");
    d.final(s, "hello", 5);
  }
  const one = take(d, { session: a });
  expect(one.parts[0]).toContain("chat1");
  expect(one.parts[0]).not.toContain("chat2");
  expect(one.parts[0]).toContain("1 risposta");
  expect(one.parts[0]).toContain('href="https://t.me/c/1234/11/5"');
  expect(take(d, { session: a }).empty).toBe(true);
  const all = take(d, "all");
  expect(all.parts[0]).toContain("chat2");
  expect(all.parts[0]).not.toContain("chat1");
  expect(take(d, "all")).toMatchObject({
    parts: ["📋 <b>Riepilogo</b>\nniente di nuovo"],
    empty: true,
  });
});

test("peek does not move the baseline; cost delta", () => {
  const d = mk();
  const a = sess(1);
  d.cost(a, 1);
  take(d, "all");
  d.cost(a, 2.5);
  expect(d.render("all").parts[0]).toContain("+2.50");
  expect(take(d, "all").parts[0]).toContain("+2.50");
  expect(take(d, "all").empty).toBe(true);
});

test("cost is the sum of positive deltas: a /clear (no delta) never makes it negative", () => {
  const d = mk();
  const a = sess(1);
  d.cost(a, 2);
  d.cost(a, 0);
  d.cost(a, -5);
  d.cost(a, 0.5);
  expect(take(d, "all").parts[0]).toContain("+2.50");
  d.cost(a, 0);
  expect(take(d, "all").empty).toBe(true);
});

test("bounds: line 100, 20 milestones, 50 sessions", () => {
  const d = mk();
  const a = sess(1);
  d.final(a, "x".repeat(300));
  for (let i = 0; i < 25; i++) d.milestone(a, `m${i}.`);
  const out = take(d, "all").parts.join("\n");
  expect(out).toContain(`${"x".repeat(99)}…`);
  expect(out).not.toContain("x".repeat(100));
  expect(out).not.toContain("m4.");
  expect(out).toContain("m5.");
  expect(out).toContain("m24.");
  const d2 = mk();
  const all = Array.from({ length: 60 }, (_, i) => sess(i + 1));
  for (const s of all) d2.count(s, "final");
  const txt = take(d2, "all").parts.join("\n");
  expect((txt.match(/<b>(?!Riepilogo)/g) ?? []).length).toBe(50);
  expect(txt).not.toContain("chat1<");
  expect(txt).toContain("chat60<");
});

test("ended sessions are evicted first", () => {
  const d = mk();
  const a = sess(1);
  d.count(a, "final");
  d.ended(a);
  for (let i = 2; i <= 51; i++) d.count(sess(i), "final");
  expect(take(d, "all").parts.join("\n")).not.toContain("chat1<");
});

test("split over 4096 visible chars on line boundaries", () => {
  const d = mk();
  const s = sess(1);
  for (let i = 0; i < 20; i++) d.milestone(s, `${i}`.padEnd(200, "y"));
  for (let i = 0; i < 20; i++) d.count(sess(i + 2), "final");
  const { parts } = take(d, "all");
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts)
    expect([...p.replace(/<[^>]*>/g, "")].length).toBeLessThanOrEqual(4096);
});

test("escaping of names and lines", () => {
  const d = mk();
  const s = sess(1, "a<b>&c");
  d.count(s, "final");
  d.final(s, "<script>&", 1);
  const p = take(d, "all").parts[0] as string;
  expect(p).toContain("a&lt;b&gt;&amp;c");
  expect(p).toContain("&lt;script&gt;&amp;");
  expect(p).not.toContain("<script>");
});

test("activitySince counts ringable events only", () => {
  let t = 100;
  const d = createDigest({ now: () => t, groupChatId: -1001234 });
  const s = sess(1);
  d.count(s, "final");
  t = 200;
  d.count(s, "form");
  d.count(s, "stuck");
  d.count(s, "reminder");
  expect(d.activitySince(150)).toBe(1);
  expect(d.activitySince(0)).toBe(2);
});

test("ended session reported once then dropped", () => {
  const d = mk();
  const s = sess(1);
  d.ended(s);
  const r = take(d, "all");
  expect(r.empty).toBe(false);
  expect(r.parts[0]).toContain("chiusa");
  expect(take(d, "all").empty).toBe(true);
});

test("never logs text", () => {
  const spy: unknown[] = [];
  const orig = [console.log, console.error, console.warn];
  console.log =
    console.error =
    console.warn =
      (...a: unknown[]) => void spy.push(a);
  try {
    const d = mk();
    const s = sess(1);
    d.count(s, "final");
    d.final(s, "SECRET-LINE");
    d.milestone(s, "SECRET-MS");
    take(d, "all");
  } finally {
    [console.log, console.error, console.warn] = orig;
  }
  expect(JSON.stringify(spy)).not.toContain("SECRET");
});

test("entries follow the pid across /resume", () => {
  const d = mk();
  const a = sess(1, "old");
  d.count(a, "final");
  const b = { ...sess(1, "new"), threadId: 99 };
  d.count(b, "final");
  d.ended(b);
  const r = take(d, { session: b });
  expect(r.parts[0]).toContain("2 risposte");
  expect(r.parts[0]).toContain("new");
  d.drop(a);
  expect(take(d, "all").empty).toBe(true);
});

test("open forms and permissions link to their messages; state emoji in the head", () => {
  let t = 1000;
  const a = sess(1, "alfa");
  const d = createDigest({
    now: () => t++,
    groupChatId: -1001234,
    openItems: () => [
      { kind: "form", messageId: 77, count: 3 },
      { kind: "permission", messageId: 78 },
    ],
    state: () => "waiting",
  });
  d.count(a, "form");
  const r = take(d, "all");
  expect(r.parts[0]).toContain('href="https://t.me/c/1234/11/77"');
  expect(r.parts[0]).toContain('href="https://t.me/c/1234/11/78"');
  expect(r.parts[0]).toContain("❓ <b>");
  expect(r.parts[0]).toContain(">❓ 3 domande aperte</a>"); // the first open question, with the count
  expect(take(d, "all").empty).toBe(true); // an open item alone is not news
});

test("parts stay within 4096 UTF-16 units; a split block repeats the chat head", () => {
  const d = mk();
  const a = sess(1, "alfa");
  d.count(a, "final");
  d.final(a, "😀".repeat(60), 2);
  for (let i = 0; i < 30; i++) d.milestone(a, "🏁".repeat(100), i + 1);
  for (let n = 2; n <= 40; n++) {
    d.count(sess(n), "final");
    d.final(sess(n), "😀".repeat(60), 3);
  }
  const r = take(d, "all");
  expect(r.parts.length).toBeGreaterThanOrEqual(2);
  for (const p of r.parts) expect(visibleLength(p)).toBeLessThanOrEqual(4096);
  expect(r.parts.filter((p) => p.includes("<b>")).length).toBeGreaterThan(1);
  const heads = r.parts.join("\n").split("alfa</a></b>").length - 1;
  expect(heads).toBeGreaterThan(1);
});

test("commit moves baselines only when asked", () => {
  const d = mk();
  const a = sess(1);
  d.count(a, "final");
  const r = d.render("all");
  expect(d.render("all").empty).toBe(false);
  r.commit();
  expect(take(d, "all").empty).toBe(true);
});

test("firstLine: leading whitespace trimmed, first line only, empty stays empty", () => {
  const cases: [string, string][] = [
    ["", ""],
    ["   \n\t", ""],
    ["hello", "hello"],
    ["  \n\n hi there \nsecond", "hi there "],
    ["one\r\ntwo", "one\r"],
    ["a\n", "a"],
  ];
  for (const [i, o] of cases) expect(firstLine(i)).toBe(o);
});
