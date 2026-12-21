import { expect, test } from "bun:test";
import { createDigest } from "./digest.ts";
import { createEvents } from "./events.ts";
import { applyQuiet, createQuiet, parseQuiet, QUIET_USAGE } from "./quiet.ts";
import type { Session } from "./registry.ts";
import { createRing } from "./ring.ts";

const H = 3_600_000;
const sess = {
  claudePid: 1,
  projectDir: "/p/a",
  topicName: "a",
  threadId: 5,
} as Session;

test("parser: durations, fino H:MM, off, invalid", () => {
  const now = new Date(2026, 0, 10, 10, 0, 0).getTime();
  expect(parseQuiet("30m", now)).toEqual({ until: now + 30 * 60_000 });
  expect(parseQuiet(" 8H ", now)).toEqual({ until: now + 8 * H });
  expect(parseQuiet("24h", now)).toEqual({ until: now + 24 * H });
  expect(parseQuiet("OFF", now)).toBe("off");
  expect(parseQuiet("fino 7:30", now)).toEqual({
    until: new Date(2026, 0, 11, 7, 30).getTime(),
  });
  expect(parseQuiet("fino 10:30", now)).toEqual({
    until: new Date(2026, 0, 10, 10, 30).getTime(),
  });
  for (const bad of [
    "",
    "30",
    "0m",
    "25h",
    "1441m",
    "-5m",
    "1.5h",
    "fino 25:00",
    "fino 7:60",
    "fino",
    "30m 8h",
    "off now",
  ])
    expect(parseQuiet(bad, now)).toBe("usage");
  expect(QUIET_USAGE).toContain("/silenzio");
});

function mk(initial?: number) {
  let t = 1_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  const state: { quietUntil?: number } = { quietUntil: initial };
  const saves: (number | undefined)[] = [];
  const posts: { html: string; ring: boolean }[] = [];
  const digest = createDigest({ now: () => t, groupChatId: -1001 });
  const q = createQuiet({
    state,
    save: () => saves.push(state.quietUntil),
    digest,
    post: async (html, ring) => void posts.push({ html, ring }),
    now: () => t,
    timer: {
      set: (fn, ms) => {
        const x = { at: t + ms, fn };
        timers.push(x);
        return x as never;
      },
      clear: (x) => void timers.splice(timers.indexOf(x as never), 1),
    },
  });
  const advance = async (ms: number) => {
    t += ms;
    for (const x of timers.filter((x) => x.at <= t)) {
      timers.splice(timers.indexOf(x), 1);
      x.fn();
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  return { q, state, saves, posts, digest, advance, timers };
}

test("restart with a future end re-arms; ends with the digest when something happened", async () => {
  const m = mk(1_000_000 + H);
  m.q.start();
  expect(m.q.isOn()).toBe(true);
  m.digest.count(sess, "final");
  m.digest.final(sess, "done");
  await m.advance(H);
  expect(m.q.isOn()).toBe(false);
  expect(m.state.quietUntil).toBeUndefined();
  expect(m.saves).toEqual([undefined]);
  expect(m.posts).toHaveLength(1);
  expect(m.posts[0]?.ring).toBe(true);
  expect(m.posts[0]?.html).toContain("1 risposta");
});

test("restart with a past end ends at once, silent «finito» without activity", async () => {
  const m = mk(1_000_000 - 1);
  m.q.start();
  await m.advance(0);
  expect(m.posts).toEqual([{ html: "🔔 <b>Silenzio finito</b>", ring: false }]);
  expect(m.state.quietUntil).toBeUndefined();
});

test("a reminder-only window (not ringable) ends silent; a PC alert counts", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  m.digest.count(sess, "reminder");
  await m.advance(H);
  expect(m.posts).toEqual([{ html: "🔔 <b>Silenzio finito</b>", ring: false }]);
  m.q.set(1_000_000 + 3 * H);
  m.q.note();
  await m.q.off();
  // the PC alert counts as activity: the digest (here the leftover reminder) rings
  expect(m.posts.at(-1)).toMatchObject({ ring: true });
  expect(m.posts.at(-1)?.html).toContain("promemoria");
});

test("set replaces the end and keeps one timer; off without quiet says so", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  m.q.set(1_000_000 + 2 * H);
  expect(m.timers).toHaveLength(1);
  expect(m.saves).toEqual([1_000_000 + H, 1_000_000 + 2 * H]);
  expect(await applyQuiet(m.q, "off")).toBeUndefined();
  expect(await applyQuiet(m.q, "off")).toBe("🔔 <b>Silenzio</b> · non attivo");
  expect(await applyQuiet(m.q, "bad")).toBe(
    `ℹ️ <b>Silenzio</b>: ${QUIET_USAGE}`,
  );
});

test("quiet silences finals, forms and milestones but never a permission request", () => {
  const m = mk(1_000_000 + H);
  const ring = createRing({ quietUntil: m.q.until, now: () => 1_000_000 });
  for (const k of ["final", "form", "milestone", "context_warning"] as const)
    expect(ring.rings(k, sess)).toBe(false);
  for (const k of [
    "permission",
    "reminder",
    "stuck",
    "pc_alert",
    "milestone_blocked",
  ] as const)
    expect(ring.rings(k, sess)).toBe(true);
});

test("the end digest never logs message text", async () => {
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((c: string) => {
    lines.push(String(c));
    return true;
  }) as never;
  try {
    const m = mk();
    m.q.set(1_000_000 + H);
    m.digest.count(sess, "final");
    m.digest.final(sess, "TOPSECRET line");
    await m.advance(H);
  } finally {
    process.stderr.write = orig;
  }
  expect(lines.join("")).not.toContain("TOPSECRET");
});

test("a window with only PC alerts ends with a ringing short line, no leftover entries", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  m.q.note();
  m.q.note();
  await m.advance(H);
  expect(m.posts).toEqual([
    { html: "🔔 <b>Silenzio finito</b> · 2 avvisi del PC", ring: true },
  ]);
});

test("no activity: never «niente di nuovo», silent finito; a tap that already answered posts nothing", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  await m.advance(H);
  expect(m.posts).toEqual([{ html: "🔔 <b>Silenzio finito</b>", ring: false }]);
  m.q.set(1_000_000 + 3 * H);
  expect(m.q.off(true)).toBe(true);
  await m.advance(0);
  expect(m.posts).toHaveLength(1);
  expect(m.q.off()).toBe(false);
});

test("a second /silenzio keeps the activity counted so far", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  await m.advance(10 * 60_000);
  m.digest.count(sess, "final");
  m.digest.final(sess, "x");
  await m.advance(1000);
  m.q.set(1_000_000 + 2 * H);
  await m.advance(2 * H);
  expect(m.posts.at(-1)?.ring).toBe(true);
});

test("end clears the saved end; a failed post leaves the baselines for the next digest", async () => {
  const m = mk();
  m.q.set(1_000_000 + H);
  m.digest.count(sess, "final");
  m.digest.final(sess, "x");
  let fail = true;
  const q2 = createQuiet({
    state: m.state,
    save: () => {},
    digest: m.digest,
    post: async () => {
      if (fail) throw new Error("net");
    },
    now: () => 1_000_000,
    timer: { set: () => 0 as never, clear: () => {} },
  });
  m.state.quietUntil = 1_000_000 + H;
  q2.off();
  await Promise.resolve();
  await Promise.resolve();
  expect(m.state.quietUntil).toBeUndefined();
  fail = false;
  expect(m.digest.render("all").empty).toBe(false);
});

test("fino H:MM never exceeds 24 h, also on a DST fall-back", () => {
  const prev = process.env.TZ;
  process.env.TZ = "Europe/Rome";
  try {
    const now = new Date("2026-10-24T08:00:00Z").getTime(); // 10:00 Rome; the next day has 25 h
    const r = parseQuiet("fino 10:00", now);
    expect(r).toEqual({ until: now + 24 * H });
  } finally {
    process.env.TZ = prev;
  }
});

test("a stored end 24h30m away survives the capped timer and ends at its time", async () => {
  const m = mk(1_000_000 + 24.5 * H);
  m.q.start();
  await m.advance(24 * H + 60_000);
  expect(m.q.isOn()).toBe(true);
  expect(m.posts).toEqual([]);
  await m.advance(0.5 * H - 60_000);
  expect(m.q.isOn()).toBe(false);
  expect(m.posts).toHaveLength(1);
});

// The end digest rings only for events that would have rung outside quiet; its content lists them all.
async function endAfter(
  kind: "final" | "peer_final",
  presence: boolean,
  muted = false,
) {
  const m = mk();
  const ring = createRing({ quietUntil: m.q.until, isMuted: () => muted });
  const ev = createEvents({ digest: m.digest, ring, quiet: m.q });
  if (presence) ring.terminalPrompt(sess);
  m.q.set(1_000_000 + H);
  ev.emit(kind, sess, { line: "done" });
  await m.advance(H);
  return m.posts;
}
test("quiet end: a peer final or a presence-silenced final lists but does not ring; a normal final rings", async () => {
  for (const [kind, presence, muted, ring] of [
    ["peer_final", false, false, false],
    ["final", true, false, false],
    ["final", false, true, false],
    ["final", false, false, true],
  ] as const) {
    const posts = await endAfter(kind, presence, muted);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.html).toContain("1 risposta");
    expect(posts[0]?.ring).toBe(ring);
  }
});

test("the confirmation shows the end time across a DST change (Europe/Rome, 2026-10-25 01:30 CEST)", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "Europe/Rome";
  try {
    const now = Date.UTC(2026, 9, 24, 23, 30); // 01:30 CEST; the clocks go back at 03:00 CEST
    const q = { set() {}, off: () => false, isOn: () => false };
    expect(await applyQuiet(q, "1h", now)).toBe(
      "🔕 <b>Silenzio</b> · fino alle 02:30",
    );
    // 8 h later is 07:30Z = 08:30 CET: an hour of wall clock more than the naive 09:30-1
    expect(await applyQuiet(q, "8h", now)).toBe(
      "🔕 <b>Silenzio</b> · fino alle 08:30",
    );
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});
