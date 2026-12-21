import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runCapture } from "../shared/proc.ts";
import { tmpDir } from "../test/setup.ts";
import { createDesktop, type RunResult } from "./desktop.ts";
import { createPacedQueue } from "./queue.ts";

let base: string;
let pics: string;
let calls: { m: string; a: unknown[] }[];
let logged: string;
const GROUP = -1001;

beforeEach(() => {
  base = tmpDir("desk-");
  pics = join(base, "Pictures");
  mkdirSync(pics);
  calls = [];
  logged = "";
  spyOn(process.stderr, "write").mockImplementation((c) => {
    logged += String(c);
    return true;
  });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function make(
  r: Partial<RunResult>,
  argvs: string[][] = [],
  extra: {
    now?: () => number;
    picturesDir?: () => string;
    read?: (file: string) => Uint8Array;
  } = {},
) {
  const rec =
    (m: string) =>
    (...a: unknown[]) => {
      calls.push({ m, a });
      return Promise.resolve({ message_id: 1 });
    };
  return createDesktop({
    api: {
      sendMessage: rec("sendMessage"),
      sendPhoto: rec("sendPhoto"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: GROUP,
    helperPath: "/h/desktop.py",
    picturesDir: () => pics,
    ...extra,
    run: async (argv) => {
      argvs.push(argv);
      return { code: 0, stdout: "", stderr: "", ...r };
    },
  });
}
const shot = (name = "s.png") => {
  const p = join(pics, name);
  writeFileSync(p, "PNG");
  return p;
};
const texts = () =>
  calls.filter((c) => c.m === "sendMessage").map((c) => String(c.a[1]));

test("success: runs the helper as an argv array, sends a silent photo in the topic, deletes exactly that file", async () => {
  const p = shot();
  const keep = shot("other.png");
  const argvs: string[][] = [];
  await make({ stdout: `${p}\n` }, argvs).screenshot(11);
  expect(argvs).toEqual([["python3", "-I", "/h/desktop.py", "screenshot"]]);
  const photo = calls.find((c) => c.m === "sendPhoto");
  expect(photo?.a[2]).toMatchObject({
    disable_notification: true,
    message_thread_id: 11,
  });
  expect(existsSync(p)).toBe(false);
  expect(existsSync(keep)).toBe(true);
  expect(logged).not.toContain(base);
});

test("General: no thread id", async () => {
  const p = shot();
  await make({ stdout: p }).screenshot(undefined);
  expect(calls[0]?.a[2]).not.toHaveProperty("message_thread_id");
});

test("a path outside the pictures dir (also through a symlink) is refused and not deleted", async () => {
  const out = join(base, "secret.png");
  writeFileSync(out, "X");
  const link = join(pics, "l.png");
  symlinkSync(out, link);
  for (const path of [
    out,
    link,
    "relative.png",
    join(pics, "..", "secret.png"),
  ]) {
    await make({ stdout: path }).screenshot(11);
  }
  expect(existsSync(out)).toBe(true);
  expect(calls.some((c) => c.m === "sendPhoto")).toBe(false);
  expect(texts()).toEqual(
    Array(4).fill("screenshot non disponibile: risposta non valida"),
  );
  expect(logged).not.toContain("secret");
});

test("an old file, a directory and a missing file are refused; the old one stays", async () => {
  const p = shot();
  const old = Date.now() / 1000 - 60;
  utimesSync(p, old, old);
  const dir = join(pics, "d.png");
  mkdirSync(dir);
  for (const path of [p, dir, join(pics, "none.png")])
    await make({ stdout: path }).screenshot(11);
  expect(existsSync(p)).toBe(true);
  expect(calls.some((c) => c.m === "sendPhoto")).toBe(false);
  expect(texts()).toHaveLength(3);
});

test("each helper failure becomes an Italian reason", async () => {
  const cases: [Partial<RunResult>, string][] = [
    [{ code: 3, stderr: "no-session-bus" }, "nessuna sessione desktop"],
    [{ code: 3, stderr: "no-portal" }, "portale non disponibile"],
    [{ code: 3, stderr: "no-gi" }, "componenti desktop mancanti"],
    [{ code: 4, stderr: "denied" }, "negato"],
    [{ code: 5, stderr: "timeout" }, "tempo scaduto"],
    [{ code: -1 }, "tempo scaduto"], // killed by our own timeout
    [{ code: 6, stderr: "bad-response" }, "risposta non valida"],
    [{ code: 2 }, "errore"],
  ];
  for (const [r] of cases) await make(r).screenshot(5);
  expect(texts()).toEqual(
    cases.map(([, why]) => `screenshot non disponibile: ${why}`),
  );
});

test("age window is -1..10 s: boundary kept, future and older refused (file stays)", async () => {
  const p = shot();
  const t = 1_700_000_000_000;
  utimesSync(p, t / 1000, t / 1000);
  for (const [now, ok] of [
    [t + 10_000, true],
    [t + 10_001, false],
    [t - 1000, true],
    [t - 1001, false],
  ] as const) {
    calls = [];
    writeFileSync(p, "PNG");
    utimesSync(p, t / 1000, t / 1000);
    await make({ stdout: p }, [], { now: () => now }).screenshot(1);
    expect([now, calls.some((c) => c.m === "sendPhoto")]).toEqual([now, ok]);
    expect(existsSync(p)).toBe(!ok);
  }
});

test("a sibling folder sharing the pictures prefix is refused", async () => {
  const evil = join(base, "Pictures-evil");
  mkdirSync(evil);
  const p = join(evil, "s.png");
  writeFileSync(p, "PNG");
  await make({ stdout: p }).screenshot(1);
  expect(calls.some((c) => c.m === "sendPhoto")).toBe(false);
  expect(existsSync(p)).toBe(true);
});

test("a symlink inside the pictures dir is refused and its target kept", async () => {
  const target = shot("real.png");
  const link = join(pics, "l2.png");
  symlinkSync(target, link);
  await make({ stdout: link }).screenshot(1);
  expect(calls.some((c) => c.m === "sendPhoto")).toBe(false);
  expect(existsSync(target)).toBe(true);
});

test("pictures dir that is $HOME is refused without running the helper", async () => {
  const argvs: string[][] = [];
  await make({}, argvs, {
    picturesDir: () => process.env.HOME as string,
  }).screenshot(1);
  expect(argvs).toEqual([]);
  expect(texts()).toEqual([
    "screenshot non disponibile: cartella Immagini non trovata",
  ]);
});

test("a failing read logs the code, never the path", async () => {
  const p = shot("noread.png");
  await make({ stdout: p }, [], {
    read: () => {
      throw Object.assign(new Error(`EACCES ${p}`), { code: "EACCES" });
    },
  }).screenshot(1);
  expect(logged).toContain("desktop_error");
  expect(logged).not.toContain(base);
  expect(logged).not.toContain("noread");
});

test("a hung helper ends at the deadline with the «tempo scaduto» message", async () => {
  const d = createDesktop({
    api: {
      sendMessage: (...a: unknown[]) => {
        calls.push({ m: "sendMessage", a });
        return Promise.resolve({ message_id: 1 });
      },
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: GROUP,
    helperPath: "/h/desktop.py",
    picturesDir: () => pics,
    run: () => runCapture(["sh", "-c", "sleep 30 & wait"], 300),
  });
  await d.screenshot(undefined);
  expect(texts()).toEqual(["screenshot non disponibile: tempo scaduto"]);
});
