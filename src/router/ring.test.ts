import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRing, type Kind } from "./ring.ts";

const A = { claudePid: 1 };
const MIN = 60_000;

type Rule = "none" | "presence" | "mute" | "quiet";
// R-100: [default ring, presence, /mute, quiet]; true = rings
const TABLE: Record<Kind, [boolean, boolean, boolean, boolean]> = {
  final: [true, false, false, false],
  peer_final: [false, false, false, false],
  form: [true, true, true, false],
  milestone_pr: [false, false, false, false],
  milestone: [true, true, false, false],
  milestone_blocked: [true, true, true, true],
  context_warning: [true, true, false, false],
  permission: [true, true, true, true],
  reminder: [true, true, true, true],
  stuck: [true, true, true, true],
  pc_alert: [true, true, true, true],
  cost_warning: [false, false, false, false],
  cost_cap: [true, true, true, true],
  silent: [false, false, false, false],
};
const RULES: Rule[] = ["none", "presence", "mute", "quiet"];

function ringFor(rule: Rule) {
  const t = 1_000_000;
  const r = createRing({
    now: () => t,
    isMuted: () => rule === "mute",
    quietUntil: () => (rule === "quiet" ? t + MIN : undefined),
  });
  if (rule === "presence") r.terminalPrompt(A, t - MIN);
  return r;
}

for (const [kind, cells] of Object.entries(TABLE) as [
  Kind,
  [boolean, boolean, boolean, boolean],
][])
  test.each(RULES.map((r, i) => [r, cells[i]] as const))(
    `%s: ${kind} rings -> %p`,
    (rule, want) => {
      expect(ringFor(rule).rings(kind, A)).toBe(want as boolean);
    },
  );

test("permission requests ring under every rule at once", () => {
  const r = createRing({
    isMuted: () => true,
    quietUntil: () => Date.now() + MIN,
  });
  r.terminalPrompt(A);
  expect(r.rings("permission", A)).toBe(true);
  expect(r.rings("final", A)).toBe(false);
});

test("presence window: N minutes per chat, restarted by a new prompt, ended by the phone", () => {
  const r = createRing({ presenceMinutes: 5 });
  r.terminalPrompt(A, 0);
  expect(r.rings("final", A, 4 * MIN)).toBe(false);
  expect(r.rings("final", { claudePid: 2 }, 4 * MIN)).toBe(true);
  expect(r.rings("final", A, 6 * MIN)).toBe(true);
  r.terminalPrompt(A, 6 * MIN);
  expect(r.rings("final", A, 10 * MIN)).toBe(false);
  r.phoneMessage(A);
  expect(r.rings("final", A, 10 * MIN)).toBe(true);
});

test("phoneTyping: the next terminal prompt record is the phone's, once; a failed line leaves no mark", () => {
  const r = createRing({ presenceMinutes: 5 });
  r.terminalPrompt(A, 0);
  r.phoneTyping(A, true, 1000);
  expect(r.rings("final", A, 1000)).toBe(true);
  r.terminalPrompt(A, 2000);
  expect(r.rings("final", A, 2000)).toBe(true);
  r.terminalPrompt(A, 3000);
  expect(r.rings("final", A, 3000)).toBe(false);
  r.phoneTyping(A, true, 10_000);
  r.terminalPrompt(A, 10_000 + 31_000); // mark expired: a real prompt
  expect(r.rings("final", A, 41_000)).toBe(false);
  r.phoneTyping(A, true, 100_000);
  r.phoneTyping(A, false);
  r.terminalPrompt(A, 101_000);
  expect(r.rings("final", A, 101_000)).toBe(false);
});

test("exact window boundary and drop", () => {
  const r = createRing({ presenceMinutes: 5 });
  r.terminalPrompt(A, 0);
  expect(r.rings("final", A, 5 * MIN - 1)).toBe(false);
  expect(r.rings("final", A, 5 * MIN)).toBe(true);
  r.terminalPrompt(A, 0);
  r.drop(A);
  expect(r.rings("final", A, 1)).toBe(true);
});

test("presenceMinutes 0 disables the window", () => {
  const r = createRing({ presenceMinutes: 0 });
  r.terminalPrompt(A, 0);
  expect(r.rings("final", A, 0)).toBe(true);
});

test("no hard-coded disable_notification outside ring.ts", () => {
  const bad: string[] = [];
  for (const f of readdirSync(import.meta.dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "ring.ts")
      continue;
    if (
      readFileSync(join(import.meta.dir, f), "utf8").includes(
        "disable_notification",
      )
    )
      bad.push(f);
  }
  expect(bad).toEqual([]);
});

// Every send options object in src/router must take its flag from ring.ts (notify/ringFlag/SILENT),
// except the calls that deliberately take the platform default (listed here).
test("every sendMessage/sendDocument/sendPhoto call site sets a ring flag", () => {
  const ALLOW: Record<string, number> = {}; // file -> allowed unflagged sites
  const bad: string[] = [];
  for (const f of readdirSync(import.meta.dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "ring.ts")
      continue;
    const src = readFileSync(join(import.meta.dir, f), "utf8");
    const calls = [
      ...src.matchAll(/\.(sendMessage|sendDocument|sendPhoto)\(/g),
    ];
    let open = 0;
    for (const m of calls) {
      // the call's text: up to the next call or 1500 chars, whichever is first
      const from = m.index ?? 0;
      const next =
        calls.find((c) => (c.index ?? 0) > from)?.index ?? src.length;
      const body = src.slice(from, Math.min(next, from + 1500));
      if (
        !/(notify|ringFlag|SILENT|silent(HTML)?\(|\.\.\.flag|\.\.\.ex\b)/.test(
          body,
        )
      )
        open++;
    }
    if (open > (ALLOW[f] ?? 0)) bad.push(`${f}: ${open}`);
  }
  expect(bad).toEqual([]);
});

test("rings(..., ignoreQuiet): quiet no longer silences; mute, presence and peer_final still do", () => {
  let muted = false;
  const r = createRing({
    now: () => 1_000_000,
    quietUntil: () => 2_000_000,
    isMuted: () => muted,
  });
  expect(r.rings("final", A)).toBe(false);
  expect(r.rings("final", A, undefined, true)).toBe(true);
  expect(r.rings("peer_final", A, undefined, true)).toBe(false);
  muted = true;
  expect(r.rings("final", A, undefined, true)).toBe(false);
  muted = false;
  r.terminalPrompt(A, 1_000_000);
  expect(r.rings("final", A, undefined, true)).toBe(false);
});
