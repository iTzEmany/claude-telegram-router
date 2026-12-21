import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { argvHasMarker, readStat, runBounded, runCapture } from "./proc.ts";

const M = "plugin:tgrouter@inline";
function proc(pid: number, stat: string | null, argv: string[] | null): string {
  const root = tmpDir("pr-");
  mkdirSync(join(root, String(pid)));
  if (stat) writeFileSync(join(root, String(pid), "stat"), stat);
  if (argv) writeFileSync(join(root, String(pid), "cmdline"), argv.join("\0"));
  return root;
}

test("readStat parses after the last ')' whatever comm holds", () => {
  const tail = `S 300 ${"0 ".repeat(16)}0 4242 0`;
  const root = proc(7, `7 (a) b) ${tail}`, null);
  expect(readStat(7, root)).toEqual({
    ppid: 300,
    starttime: 4242,
    uid: process.getuid?.(),
  });
});

test("readStat: missing or garbled stat is null", () => {
  expect(readStat(7, proc(7, null, null))).toBeNull();
  expect(readStat(7, proc(7, "7 (a) S x", null))).toBeNull();
});

test.each([
  [["claude", "--channels", M], true],
  [[`--channels=${M}`], true],
  [["--channels", `server:a, ${M}`], true],
  [["--dangerously-load-development-channels", M], true],
  [["bash", "-c", `echo ${M}`], false], // text mention in one element
  [["claude", `x${M}`], false],
  [["--other=plugin:tgrouter@inline2"], false],
] as const)("argvHasMarker %j -> %p", (argv, want) => {
  expect(argvHasMarker(7, M, proc(7, null, [...argv]))).toBe(want);
});

test("argvHasMarker: no cmdline is false", () => {
  expect(argvHasMarker(7, M, proc(7, null, null))).toBe(false);
});

test("runBounded timeout kills the grandchildren too", async () => {
  const d = tmpDir("proc-");
  const pidFile = join(d, "pid");
  const sh = join(d, "s.sh");
  writeFileSync(sh, `#!/bin/sh\nsleep 30 &\necho $! > ${pidFile}\nwait\n`);
  chmodSync(sh, 0o755);
  await expect(runBounded([sh], 300)).rejects.toThrow("timeout");
  const pid = Number(readFileSync(pidFile, "utf8"));
  await Bun.sleep(100);
  expect(() => process.kill(pid, 0)).toThrow();
});

test("runCapture returns code, stdout and stderr without rejecting", async () => {
  expect(
    await runCapture(["sh", "-c", "echo o; echo e >&2; exit 3"], 5000),
  ).toEqual({
    code: 3,
    stdout: "o\n",
    stderr: "e\n",
  });
});

test("runCapture settles at the deadline with -1 while a grandchild holds stdout", async () => {
  const t0 = Date.now();
  const r = await runCapture(["sh", "-c", "sleep 30 & wait"], 300);
  expect(r.code).toBe(-1);
  expect(Date.now() - t0).toBeLessThan(5000);
});

test("runBounded rejects on a non-zero exit", async () => {
  await expect(
    runBounded(["sh", "-c", "echo x; exit 3"], 5000),
  ).rejects.toThrow("command failed");
});

test("runCapture maxBytes: exactly max passes, one more kills at once even when SIGPIPE is ignored", async () => {
  const ok = await runCapture(["sh", "-c", "printf 12345"], 5000, "ignore", {
    maxBytes: 5,
  });
  expect(ok).toEqual({ code: 0, stdout: "12345", stderr: "" });
  const t0 = Date.now();
  const r = await runCapture(
    ["sh", "-c", "trap '' PIPE; yes; sleep 30"],
    20_000,
    "ignore",
    { maxBytes: 1000 },
  );
  expect(r.code).toBe(-2);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test("runCapture env is added to the environment", async () => {
  const r = await runCapture(
    ["sh", "-c", 'printf %s "$ZZ_T"'],
    5000,
    "ignore",
    { env: { ZZ_T: "v" } },
  );
  expect(r.stdout).toBe("v");
});
